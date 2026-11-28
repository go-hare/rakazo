package rakazo

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/go-hare/rakazo/daemon/internal/probe"
)

const (
	reconnectDelay        = 2 * time.Second
	leaseHeartbeatTimeout = 20 * time.Second
)

// Connect maintains a persistent outbound WebSocket connection to Rakazo API.
func Connect(ctx context.Context, cfg DaemonConfig, runner *Runner, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	for {
		if ctx.Err() != nil {
			return nil
		}
		if err := connectOnce(ctx, cfg, runner, logger); err != nil && ctx.Err() == nil {
			logger.Warn("connection closed", "error", err)
		}
		if ctx.Err() != nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(reconnectDelay):
		}
	}
}

func connectOnce(ctx context.Context, cfg DaemonConfig, runner *Runner, logger *slog.Logger) error {
	wsURL, err := socketURL(cfg.Server)
	if err != nil {
		return err
	}

	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+cfg.Token)

	dialer := websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
	}
	conn, resp, err := dialer.DialContext(ctx, wsURL, headers)
	if err != nil {
		if resp != nil {
			return fmt.Errorf("dial %s (HTTP %d): %w", wsURL, resp.StatusCode, err)
		}
		return fmt.Errorf("dial %s: %w", wsURL, err)
	}

	connCtx, cancelConn := context.WithCancel(ctx)
	defer func() {
		runner.SetSink(nil)
		cancelConn()
		_ = conn.Close()
	}()

	var writeMu sync.Mutex
	send := func(frame any) {
		data, err := json.Marshal(frame)
		if err != nil {
			return
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
		if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
			logger.Debug("ws write failed", "error", err)
		}
	}

	watchdog := NewLeaseWatchdog(leaseHeartbeatTimeout, func() {
		logger.Warn("lease heartbeat timed out, reconnecting")
		cancelConn()
		_ = conn.Close()
	})
	defer watchdog.Close()

	go func() {
		<-connCtx.Done()
		_ = conn.Close()
	}()

	discovered := probe.DiscoverWithVersions(connCtx)
	activeTurnIDs := runner.ActiveTurnIDs()
	send(HelloFrame{
		Type:            "hello",
		Name:            cfg.Name,
		ProtocolVersion: ProtocolVersion,
		Agents:          discovered,
		ActiveTurnIDs:   activeTurnIDs,
	})
	// Attach the live sink right after hello so any buffered deltas on active
	// turns and any offline-completed terminal reports flush immediately.
	runner.SetSink(send)
	logger.Info("connected to rakazo", "server", cfg.Server, "machine", cfg.Name, "agents", len(discovered), "active_turns", len(activeTurnIDs))

	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		if connCtx.Err() != nil {
			return nil
		}

		frame, ok := ParseCloudFrame(raw)
		if !ok {
			continue
		}
		if frame.Type == "lease_heartbeat" {
			watchdog.ReceiveHeartbeat()
			continue
		}
		if !watchdog.CanReceive() {
			continue
		}

		switch frame.Type {
		case "done_ack":
			runner.AckTurnReport(frame.TurnID)
		case "cancel":
			accepted := runner.CancelTurn(frame.ThreadID, frame.TurnID)
			ackIfNeeded(send, frame.CommandID, accepted)
		case "answer":
			accepted := runner.AnswerTurn(frame.ThreadID, frame.TurnID, frame.RequestID, frame.Behavior, frame.Message)
			ackIfNeeded(send, frame.CommandID, accepted)
		case "steer":
			runner.SteerTurn(frame.ThreadID, frame.TurnID, frame.Text)
		case "team_result":
			runner.CompleteTeam(frame.ThreadID, frame.TurnID, frame.RequestID, frame.OK != nil && *frame.OK, frame.Text)
		case "turn":
			ackIfNeeded(send, frame.CommandID, true)
			// Bind turn lifetime to daemon outer ctx (not connCtx) so transient
			// WebSocket drops do not abort long-running local agent turns.
			runner.RunTurn(ctx, frame, nil)
		}
	}
}

func ackIfNeeded(send EmitFunc, commandID string, accepted bool) {
	if commandID == "" {
		return
	}
	t := "command_rejected"
	if accepted {
		t = "command_ack"
	}
	send(CommandAckFrame{Type: t, CommandID: commandID})
}

func socketURL(server string) (string, error) {
	u, err := url.Parse(server)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported server scheme %q", u.Scheme)
	}
	u.Path = "/api/machines/connect"
	return u.String(), nil
}
