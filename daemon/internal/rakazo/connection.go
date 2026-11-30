package rakazo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/go-hare/rakazo/daemon/internal/probe"
)

const (
	initialReconnectDelay  = 2 * time.Second
	maxReconnectDelay      = 30 * time.Second
	healthyConnResetAfter  = 10 * time.Second
	leaseHeartbeatTimeout  = 20 * time.Second
)

var (
	// ErrAuthRevoked is returned when the cloud rejects the daemon's token (HTTP 401/403).
	ErrAuthRevoked = errors.New("machine token rejected or revoked by server; run `rakazo-daemon login` again")

	// Overridable in tests.
	agentReprobeInterval = 5 * time.Minute
	discoverAgentsFunc   = probe.DiscoverWithVersions
)

func nextReconnectBackoff(current time.Duration) time.Duration {
	if current <= 0 {
		return initialReconnectDelay
	}
	next := current * 2
	if next > maxReconnectDelay {
		next = maxReconnectDelay
	}
	return next
}

func jitteredDelay(base time.Duration) time.Duration {
	if base <= 0 {
		return 0
	}
	// +/- 20% jitter so multiple reconnecting machines don't stampede the server.
	spread := int64(base / 5)
	if spread <= 0 {
		return base
	}
	return base - time.Duration(spread) + time.Duration(rand.Int63n(spread*2+1))
}

func agentsDigest(entries []probe.AgentEntry) string {
	raw, _ := json.Marshal(entries)
	return string(raw)
}

// Connect maintains a persistent outbound WebSocket connection to Rakazo API.
func Connect(ctx context.Context, cfg DaemonConfig, runner *Runner, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	delay := initialReconnectDelay
	for {
		if ctx.Err() != nil {
			return nil
		}
		startedAt := time.Now()
		err := connectOnce(ctx, cfg, runner, logger)
		if err != nil && ctx.Err() == nil {
			if errors.Is(err, ErrAuthRevoked) {
				logger.Error("daemon authentication revoked; stopping reconnect loop", "error", err)
				return err
			}
			logger.Warn("connection closed", "error", err, "retry_in", delay.String())
		}
		if ctx.Err() != nil {
			return nil
		}
		if time.Since(startedAt) >= healthyConnResetAfter {
			delay = initialReconnectDelay
		}
		wait := jitteredDelay(delay)
		delay = nextReconnectBackoff(delay)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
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
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				return fmt.Errorf("%w (HTTP %d)", ErrAuthRevoked, resp.StatusCode)
			}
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

	discovered := discoverAgentsFunc(connCtx)
	runner.SetDiscoveredAgents(discovered)
	var agentDigestMu sync.Mutex
	lastAgentDigest := agentsDigest(discovered)

	reprobeAndSend := func(force bool) {
		fresh := discoverAgentsFunc(connCtx)
		if connCtx.Err() != nil {
			return
		}
		runner.SetDiscoveredAgents(fresh)
		digest := agentsDigest(fresh)
		agentDigestMu.Lock()
		changed := force || digest != lastAgentDigest
		if changed {
			lastAgentDigest = digest
		}
		agentDigestMu.Unlock()
		if changed {
			send(AgentsFrame{Type: "agents", Agents: fresh})
			logger.Info("updated discovered local agents", "agents", len(fresh))
		}
	}

	activeTurnIDs := runner.ActiveTurnIDs()
	helloCwd := strings.TrimSpace(os.Getenv("RAKAZO_CWD"))
	if helloCwd == "" {
		helloCwd, _ = os.Getwd()
	}
	send(HelloFrame{
		Type:            "hello",
		Name:            cfg.Name,
		Cwd:             helloCwd,
		ProtocolVersion: ProtocolVersion,
		Agents:          discovered,
		ActiveTurnIDs:   activeTurnIDs,
	})
	// Attach the live sink right after hello so any buffered deltas on active
	// turns and any offline-completed terminal reports flush immediately.
	runner.SetSink(send)
	logger.Info("connected to rakazo", "server", cfg.Server, "machine", cfg.Name, "agents", len(discovered), "active_turns", len(activeTurnIDs))

	if agentReprobeInterval > 0 {
		go func() {
			ticker := time.NewTicker(agentReprobeInterval)
			defer ticker.Stop()
			for {
				select {
				case <-connCtx.Done():
					return
				case <-ticker.C:
					reprobeAndSend(false)
				}
			}
		}()
	}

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
		case "probe":
			ackIfNeeded(send, frame.CommandID, true)
			go reprobeAndSend(true)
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
		case "worktree_cleanup":
			ackIfNeeded(send, frame.CommandID, true)
			go func(path, branch, ticketRef string) {
				cleanCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
				defer cancel()
				if err := CleanupIssueWorktree(cleanCtx, path, branch); err != nil {
					logger.Warn("issue worktree cleanup failed", "ticket_ref", ticketRef, "branch", branch, "path", path, "error", err)
				} else {
					logger.Info("cleaned up issue worktree", "ticket_ref", ticketRef, "branch", branch, "path", path)
				}
			}(frame.Path, frame.Branch, frame.TicketRef)
		case "worktree_action":
			ackIfNeeded(send, frame.CommandID, true)
			go func(reqID, action, path, branch, commitMsg string, cleanup bool) {
				actCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
				defer cancel()
				resp := WorktreeActionResultFrame{
					Type:      "worktree_action_result",
					RequestID: reqID,
					Action:    action,
				}
				switch action {
				case "diff":
					st, diff, err := GetWorktreeDiff(actCtx, path)
					if err != nil {
						resp.OK = false
						resp.Error = err.Error()
					} else {
						resp.OK = true
						resp.Status = st
						resp.Diff = diff
					}
				case "merge":
					target, sha, cleaned, err := MergeIssueWorktree(actCtx, path, branch, commitMsg, cleanup)
					if err != nil {
						resp.OK = false
						resp.Error = err.Error()
					} else {
						resp.OK = true
						resp.TargetBranch = target
						resp.CommitSHA = sha
						resp.CleanedUp = cleaned
					}
				default:
					resp.OK = false
					resp.Error = "unsupported worktree action"
				}
				send(resp)
			}(frame.RequestID, frame.Action, frame.Path, frame.Branch, frame.CommitMessage, frame.CleanupAfterMerge)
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
