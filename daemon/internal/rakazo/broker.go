package rakazo

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

type BrokerAsk struct {
	RequestID string
	Kind      string // "permission" | "question"
	Tool      string
	Summary   string
	Command   string
	Cwd       string
	Choices   []string
}

type BrokerAnswer struct {
	Behavior string `json:"behavior"` // "allow" | "deny" | "answer"
	Message  string `json:"message,omitempty"`
	Always   bool   `json:"always,omitempty"`
}

type TeamToolResult struct {
	OK      bool
	Message string
}

type pendingAsk struct {
	kind   string
	finish func(BrokerAnswer)
}

// Broker accepts local connections from the stdio MCP permission-proxy process
// and bridges ask/present/team calls to the active Rakazo turn.
type Broker struct {
	network  string
	addr     string
	tempDir  string
	listener net.Listener

	onAsk     func(BrokerAsk)
	onPresent func(itemID string, presentation map[string]any) error
	onTeam    func(tool string, input map[string]any) TeamToolResult

	mu      sync.Mutex
	closed  bool
	pending map[string]*pendingAsk
}

func OpenBroker(
	onAsk func(BrokerAsk),
	onPresent func(itemID string, presentation map[string]any) error,
	onTeam func(tool string, input map[string]any) TeamToolResult,
) (*Broker, error) {
	var (
		network string
		addr    string
		tempDir string
	)
	if runtime.GOOS == "windows" {
		network = "tcp"
		addr = "127.0.0.1:0"
	} else {
		dir, err := os.MkdirTemp("", "rakazo-perm-")
		if err != nil {
			return nil, err
		}
		tempDir = dir
		network = "unix"
		addr = filepath.Join(dir, "perm.sock")
	}
	ln, err := net.Listen(network, addr)
	if err != nil {
		if tempDir != "" {
			_ = os.RemoveAll(tempDir)
		}
		return nil, err
	}
	b := &Broker{
		network:   network,
		addr:      ln.Addr().String(),
		tempDir:   tempDir,
		listener:  ln,
		onAsk:     onAsk,
		onPresent: onPresent,
		onTeam:    onTeam,
		pending:   make(map[string]*pendingAsk),
	}
	go b.acceptLoop()
	return b, nil
}

// Address returns the dial target passed to --permission-proxy.
func (b *Broker) Address() string {
	if b == nil {
		return ""
	}
	if b.network == "tcp" {
		return "tcp://" + b.addr
	}
	return b.addr
}

func (b *Broker) Answer(requestID string, ans BrokerAnswer) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	ask, ok := b.pending[requestID]
	if !ok {
		b.mu.Unlock()
		return false
	}
	valid := false
	if ask.kind == "permission" {
		valid = ans.Behavior == "allow" || ans.Behavior == "deny"
	} else {
		valid = ans.Behavior == "deny" || (ans.Behavior == "answer" && strings.TrimSpace(ans.Message) != "")
	}
	if !valid {
		b.mu.Unlock()
		return false
	}
	delete(b.pending, requestID)
	b.mu.Unlock()
	ask.finish(ans)
	return true
}

func (b *Broker) DenyAll(message string) {
	if b == nil {
		return
	}
	b.mu.Lock()
	items := make([]*pendingAsk, 0, len(b.pending))
	for id, ask := range b.pending {
		delete(b.pending, id)
		items = append(items, ask)
	}
	b.mu.Unlock()
	for _, ask := range items {
		ask.finish(BrokerAnswer{Behavior: "deny", Message: message})
	}
}

// SetHandlers binds the callbacks for the currently active turn. A single
// Broker can stay alive across turns of the same session so WarmSessionPool
// processes keep a stable MCP config and persistent proxy connection.
func (b *Broker) SetHandlers(
	onAsk func(BrokerAsk),
	onPresent func(itemID string, presentation map[string]any) error,
	onTeam func(tool string, input map[string]any) TeamToolResult,
) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.onAsk = onAsk
	b.onPresent = onPresent
	b.onTeam = onTeam
	b.mu.Unlock()
}

// DetachTurn clears active turn callbacks and rejects any still-pending asks
// without closing the listening socket so parked warm-pool sessions can reuse it.
func (b *Broker) DetachTurn(message string) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.onAsk = nil
	b.onPresent = nil
	b.onTeam = nil
	b.mu.Unlock()
	b.DenyAll(message)
}

func (b *Broker) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	b.mu.Unlock()

	b.DenyAll("daemon stopped")
	_ = b.listener.Close()
	if b.tempDir != "" {
		_ = os.RemoveAll(b.tempDir)
	}
}

func (b *Broker) acceptLoop() {
	for {
		conn, err := b.listener.Accept()
		if err != nil {
			return
		}
		go b.handleConn(conn)
	}
}

func (b *Broker) handleConn(conn net.Conn) {
	defer conn.Close()

	var writeMu sync.Mutex
	writeJSON := func(v any) {
		data, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		_, _ = conn.Write(append(data, '\n'))
	}

	var ownedMu sync.Mutex
	owned := make(map[string]struct{})

	defer func() {
		ownedMu.Lock()
		ids := make([]string, 0, len(owned))
		for id := range owned {
			ids = append(ids, id)
		}
		ownedMu.Unlock()
		for _, id := range ids {
			b.mu.Lock()
			ask, ok := b.pending[id]
			if ok {
				delete(b.pending, id)
			}
			b.mu.Unlock()
			if ok {
				ask.finish(BrokerAnswer{Behavior: "deny"})
			}
		}
	}()

	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var frame map[string]any
		if err := json.Unmarshal([]byte(line), &frame); err != nil {
			continue
		}
		t, _ := frame["t"].(string)
		id, _ := frame["id"].(string)
		if id == "" {
			continue
		}

		switch t {
		case "present":
			pres, _ := frame["presentation"].(map[string]any)
			b.mu.Lock()
			onPresent := b.onPresent
			b.mu.Unlock()
			if onPresent != nil && pres != nil {
				if err := onPresent(id, pres); err != nil {
					writeJSON(map[string]any{"t": "answer", "id": id, "behavior": "deny", "message": err.Error()})
				} else {
					writeJSON(map[string]any{
						"t":        "answer",
						"id":       id,
						"behavior": "answer",
						"message":  "Presentation queued. Check the chat for the rendered card or validation error.",
					})
				}
			} else {
				writeJSON(map[string]any{"t": "answer", "id": id, "behavior": "deny", "message": "Presentation is unavailable"})
			}

		case "team":
			tool, _ := frame["tool"].(string)
			input, _ := frame["input"].(map[string]any)
			if input == nil {
				input = map[string]any{}
			}
			b.mu.Lock()
			onTeam := b.onTeam
			b.mu.Unlock()
			go func(reqID, toolName string, toolInput map[string]any) {
				res := TeamToolResult{OK: false, Message: "Team actions are unavailable"}
				if onTeam != nil && toolName != "" {
					res = onTeam(toolName, toolInput)
				}
				behavior := "deny"
				if res.OK {
					behavior = "answer"
				}
				writeJSON(map[string]any{"t": "answer", "id": reqID, "behavior": behavior, "message": res.Message})
			}(id, tool, input)

		case "ask":
			ask := parseBrokerAsk(id, frame)
			b.mu.Lock()
			if b.closed {
				b.mu.Unlock()
				writeJSON(map[string]any{"t": "answer", "id": id, "behavior": "deny", "message": "daemon stopped"})
				continue
			}
			onAsk := b.onAsk
			if onAsk == nil {
				b.mu.Unlock()
				writeJSON(map[string]any{"t": "answer", "id": id, "behavior": "deny", "message": "No active turn"})
				continue
			}
			if _, exists := b.pending[id]; exists {
				b.mu.Unlock()
				continue
			}
			var once sync.Once
			// Match the server's 10-minute daemon_live_asks expiry so an expired card never
			// leaves a local CLI turn blocked waiting for a response that can no longer arrive.
			timer := time.AfterFunc(10*time.Minute, func() {
				b.mu.Lock()
				_, existed := b.pending[id]
				delete(b.pending, id)
				b.mu.Unlock()
				if !existed {
					return
				}
				ownedMu.Lock()
				delete(owned, id)
				ownedMu.Unlock()
				once.Do(func() {
					writeJSON(map[string]any{"t": "answer", "id": id, "behavior": "deny", "message": "Timed out waiting for user response"})
				})
			})
			b.pending[id] = &pendingAsk{
				kind: ask.Kind,
				finish: func(ans BrokerAnswer) {
					timer.Stop()
					ownedMu.Lock()
					delete(owned, id)
					ownedMu.Unlock()
					once.Do(func() {
						writeJSON(map[string]any{
							"t":        "answer",
							"id":       id,
							"behavior": ans.Behavior,
							"message":  ans.Message,
							"always":   ans.Always,
						})
					})
				},
			}
			b.mu.Unlock()

			ownedMu.Lock()
			owned[id] = struct{}{}
			ownedMu.Unlock()

			onAsk(ask)
		}
	}
}

func parseBrokerAsk(id string, frame map[string]any) BrokerAsk {
	kind := "permission"
	if k, _ := frame["kind"].(string); k == "question" {
		kind = "question"
	}
	tool, _ := frame["tool"].(string)
	if tool == "" {
		tool = "tool"
	}
	input, _ := frame["input"].(map[string]any)
	cmd, _ := input["command"].(string)
	cwd, _ := input["cwd"].(string)
	question, _ := input["question"].(string)

	summary := tool
	if cmd != "" {
		summary = cmd
	} else if question != "" {
		summary = question
	}
	if kind != "question" && len(summary) > 200 {
		summary = summary[:200]
	}

	var choices []string
	if rawChoices, ok := input["choices"].([]any); ok && len(rawChoices) > 0 && len(rawChoices) <= 20 {
		valid := true
		for _, item := range rawChoices {
			s, ok := item.(string)
			if !ok || s == "" || len(s) > 200 {
				valid = false
				break
			}
			choices = append(choices, s)
		}
		if !valid {
			choices = nil
		}
	}

	return BrokerAsk{
		RequestID: id,
		Kind:      kind,
		Tool:      tool,
		Summary:   summary,
		Command:   cmd,
		Cwd:       cwd,
		Choices:   choices,
	}
}

func dialBroker(addr string) (net.Conn, error) {
	if strings.HasPrefix(addr, "tcp://") {
		return net.DialTimeout("tcp", strings.TrimPrefix(addr, "tcp://"), 5*time.Second)
	}
	return net.DialTimeout("unix", addr, 5*time.Second)
}

func fmtBrokerError(err error) string {
	if err == nil {
		return ""
	}
	return fmt.Sprintf("%v", err)
}
