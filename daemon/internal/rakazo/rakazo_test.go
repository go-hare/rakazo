package rakazo

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-hare/rakazo/daemon/pkg/agent"
)

func TestSessionIsolationSharedDirectoryTwoBots(t *testing.T) {
	store := NewSessionStore(filepath.Join(t.TempDir(), "sessions.json"))

	// Two bots sharing the same machine, same cwd, same agent CLI, and even the same group threadId.
	if err := store.Remember("bot-a", "claude", "thread-shared", "sess-aaa"); err != nil {
		t.Fatalf("remember bot-a: %v", err)
	}
	if err := store.Remember("bot-b", "claude", "thread-shared", "sess-bbb"); err != nil {
		t.Fatalf("remember bot-b: %v", err)
	}

	if got := store.Lookup("bot-a", "claude", "thread-shared"); got != "sess-aaa" {
		t.Fatalf("bot-a session = %q, want sess-aaa", got)
	}
	if got := store.Lookup("bot-b", "claude", "thread-shared"); got != "sess-bbb" {
		t.Fatalf("bot-b session = %q, want sess-bbb", got)
	}

	// Reload from disk to verify persistence and isolation.
	reloaded := NewSessionStore(store.path)
	if got := reloaded.Lookup("bot-a", "claude", "thread-shared"); got != "sess-aaa" {
		t.Fatalf("reloaded bot-a session = %q, want sess-aaa", got)
	}
	if got := reloaded.Lookup("bot-b", "claude", "thread-shared"); got != "sess-bbb" {
		t.Fatalf("reloaded bot-b session = %q, want sess-bbb", got)
	}

	// Session state directories must also be distinct for two bots in the same thread.
	dirA := SessionStateDir(SessionKey("bot-a", "claude", "thread-shared"))
	dirB := SessionStateDir(SessionKey("bot-b", "claude", "thread-shared"))
	if dirA == dirB {
		t.Fatalf("expected distinct session state dirs, got identical %q", dirA)
	}

	// Forgetting bot-a must not disturb bot-b.
	if err := reloaded.Forget("bot-a", "claude", "thread-shared"); err != nil {
		t.Fatalf("forget bot-a: %v", err)
	}
	if got := reloaded.Lookup("bot-a", "claude", "thread-shared"); got != "" {
		t.Fatalf("bot-a should be empty after forget, got %q", got)
	}
	if got := reloaded.Lookup("bot-b", "claude", "thread-shared"); got != "sess-bbb" {
		t.Fatalf("bot-b should survive forget of bot-a, got %q", got)
	}
}

func TestParseCloudFrameSupportsAllTeamAgentBackends(t *testing.T) {
	for _, agentKind := range []string{"claude", "codex", "grok", "cursor", "opencode", "hermes", "qwen", "pi", "omp", "kiro", "antigravity"} {
		raw := `{"type":"turn","botId":"b1","threadId":"t1","turnId":"u1","text":"hi","cwd":"/tmp","agent":"` + agentKind + `"}`
		frame, ok := ParseCloudFrame([]byte(raw))
		if !ok {
			t.Fatalf("expected agent %q to be accepted by ParseCloudFrame", agentKind)
		}
		if frame.Agent != agentKind {
			t.Fatalf("agent = %q, want %q", frame.Agent, agentKind)
		}
		if frame.Permission != "default" {
			t.Fatalf("default permission = %q, want default", frame.Permission)
		}
	}

	if _, ok := ParseCloudFrame([]byte(`{"type":"turn","botId":"b1","threadId":"t1","turnId":"u1","text":"hi","cwd":"/tmp","agent":"nonexistent-cli"}`)); ok {
		t.Fatalf("expected unknown agent to be rejected")
	}

	// Every supported type and built-in runtime must construct cleanly via ResolveBackend.
	for _, kind := range agent.SupportedTypes {
		if _, err := agent.ResolveBackend(kind, agent.Config{}); err != nil {
			t.Fatalf("ResolveBackend(%q) failed: %v", kind, err)
		}
	}
	for _, desc := range agent.BuiltinRuntimes {
		if _, err := agent.ResolveBackend(desc.ID, agent.Config{}); err != nil {
			t.Fatalf("ResolveBackend(%q) failed: %v", desc.ID, err)
		}
	}
}

func TestBrokerAndPermissionProxyRoundTrip(t *testing.T) {
	var (
		mu       sync.Mutex
		gotAsk   *BrokerAsk
		gotPres  map[string]any
		gotTeam  string
		broker   *Broker
		askReady = make(chan struct{}, 1)
	)

	var err error
	broker, err = OpenBroker(
		func(ask BrokerAsk) {
			mu.Lock()
			gotAsk = &ask
			mu.Unlock()
			askReady <- struct{}{}
			// Answer permission immediately on a goroutine.
			go func() {
				if ask.Kind == "permission" {
					broker.Answer(ask.RequestID, BrokerAnswer{Behavior: "allow"})
				} else {
					broker.Answer(ask.RequestID, BrokerAnswer{Behavior: "answer", Message: "blue"})
				}
			}()
		},
		func(_ string, pres map[string]any) error {
			mu.Lock()
			gotPres = pres
			mu.Unlock()
			return nil
		},
		func(tool string, _ map[string]any) TeamToolResult {
			mu.Lock()
			gotTeam = tool
			mu.Unlock()
			return TeamToolResult{OK: true, Message: `[{"id":"bot-2","name":"Reviewer"}]`}
		},
	)
	if err != nil {
		t.Fatalf("OpenBroker: %v", err)
	}
	defer broker.Close()

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	proxyDone := make(chan error, 1)
	go func() {
		proxyDone <- RunPermissionProxy(broker.Address(), inR, outW)
		_ = outW.Close()
	}()

	reader := bufio.NewReader(outR)
	call := func(req map[string]any) map[string]any {
		t.Helper()
		raw, _ := json.Marshal(req)
		if _, err := inW.Write(append(raw, '\n')); err != nil {
			t.Fatalf("write rpc: %v", err)
		}
		line, err := reader.ReadBytes('\n')
		if err != nil {
			t.Fatalf("read rpc: %v", err)
		}
		var resp map[string]any
		if err := json.Unmarshal(line, &resp); err != nil {
			t.Fatalf("unmarshal rpc: %v", err)
		}
		return resp
	}

	// 1. initialize
	initResp := call(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"})
	if initResp["result"] == nil {
		t.Fatalf("initialize failed: %#v", initResp)
	}

	// 2. approve
	approveResp := call(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "approve",
			"arguments": map[string]any{"tool_name": "Bash", "input": map[string]any{"command": "ls -la"}},
		},
	})
	<-askReady
	resObj := approveResp["result"].(map[string]any)
	content := resObj["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(content, `"behavior":"allow"`) {
		t.Fatalf("expected allow decision, got %s", content)
	}

	// 3. present
	_ = call(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "present",
			"arguments": map[string]any{"presentation": map[string]any{"kind": "page", "title": "Summary", "source": "<div/>"}},
		},
	})
	mu.Lock()
	if gotPres == nil || gotPres["title"] != "Summary" {
		t.Fatalf("unexpected presentation: %#v", gotPres)
	}
	mu.Unlock()

	// 4. list_fleet
	fleetResp := call(map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params":  map[string]any{"name": "list_fleet", "arguments": map[string]any{}},
	})
	mu.Lock()
	if gotTeam != "list_fleet" {
		t.Fatalf("gotTeam = %q, want list_fleet", gotTeam)
	}
	if gotAsk == nil {
		t.Fatalf("expected ask callback to have been invoked")
	}
	mu.Unlock()
	fleetText := fleetResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(fleetText, "Reviewer") {
		t.Fatalf("unexpected fleet response: %s", fleetText)
	}

	_ = inW.Close()
	select {
	case err := <-proxyDone:
		if err != nil {
			t.Fatalf("proxy exited with error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("proxy did not exit after stdin close")
	}
}

func TestLeaseWatchdogExpiresAndResets(t *testing.T) {
	expired := make(chan struct{}, 1)
	w := NewLeaseWatchdog(60*time.Millisecond, func() {
		expired <- struct{}{}
	})
	defer w.Close()

	time.Sleep(35 * time.Millisecond)
	w.ReceiveHeartbeat()
	if !w.CanReceive() {
		t.Fatalf("watchdog should still accept frames after heartbeat")
	}

	select {
	case <-expired:
	case <-time.After(300 * time.Millisecond):
		t.Fatalf("watchdog failed to expire")
	}
	if w.CanReceive() {
		t.Fatalf("watchdog should block frames after expiry")
	}
}

func TestReportQueuePersistenceReplayAndAck(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "reports")
	q := NewReportQueue(dir)

	if err := q.Enqueue(TurnReport{
		ThreadID:   "thread-1",
		TurnID:     "turn-1",
		OK:         true,
		UnsentText: "final answer generated while offline",
	}); err != nil {
		t.Fatalf("enqueue: %v", err)
	}

	// Simulate restart / reload from disk.
	q2 := NewReportQueue(dir)
	ids := q2.PendingTurnIDs()
	if len(ids) != 1 || ids[0] != "turn-1" {
		t.Fatalf("PendingTurnIDs = %v, want [turn-1]", ids)
	}

	var emitted []any
	count := q2.Flush(func(frame any) { emitted = append(emitted, frame) })
	if count != 1 {
		t.Fatalf("Flush count = %d, want 1", count)
	}
	if len(emitted) != 2 {
		t.Fatalf("expected delta + done frames, got %d: %#v", len(emitted), emitted)
	}
	delta, ok := emitted[0].(DeltaFrame)
	if !ok || delta.Text != "final answer generated while offline" {
		t.Fatalf("unexpected delta frame: %#v", emitted[0])
	}
	done, ok := emitted[1].(DoneFrame)
	if !ok || !done.OK || done.TurnID != "turn-1" {
		t.Fatalf("unexpected done frame: %#v", emitted[1])
	}

	// Still persisted until done_ack arrives.
	if len(q2.PendingTurnIDs()) != 1 {
		t.Fatalf("report should remain until Ack")
	}
	q2.Ack("turn-1")
	if len(q2.PendingTurnIDs()) != 0 {
		t.Fatalf("report should be removed after Ack")
	}
}

func TestPrepareSessionCodexHomeIsolatesConfigAndSharesAuth(t *testing.T) {
	sharedHome := t.TempDir()
	t.Setenv("CODEX_HOME", sharedHome)

	if err := os.WriteFile(filepath.Join(sharedHome, "auth.json"), []byte(`{"token":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedHome, "local-model-instructions.md"), []byte("be concise"), 0o600); err != nil {
		t.Fatal(err)
	}
	origConfig := "model = \"gpt-5.4\"\nmodel_instructions_file = \"./local-model-instructions.md\"\n\n[[skills.config]]\nname = \"desktop-plugin\"\nenabled = true\n\n[mcp_servers.user]\ncommand = \"echo\"\n"
	if err := os.WriteFile(filepath.Join(sharedHome, "config.toml"), []byte(origConfig), 0o600); err != nil {
		t.Fatal(err)
	}

	sessionDir := t.TempDir()
	codexHome, err := prepareSessionCodexHome(sessionDir)
	if err != nil {
		t.Fatalf("prepareSessionCodexHome: %v", err)
	}

	if _, err := os.Stat(filepath.Join(codexHome, "sessions")); err != nil {
		t.Fatalf("expected isolated sessions dir: %v", err)
	}
	authBytes, err := os.ReadFile(filepath.Join(codexHome, "auth.json"))
	if err != nil || !strings.Contains(string(authBytes), "secret") {
		t.Fatalf("expected shared auth.json readable, got %q err=%v", string(authBytes), err)
	}
	instrBytes, err := os.ReadFile(filepath.Join(codexHome, "local-model-instructions.md"))
	if err != nil || string(instrBytes) != "be concise" {
		t.Fatalf("expected referenced instructions file copied, got %q err=%v", string(instrBytes), err)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		t.Fatalf("read copied config.toml: %v", err)
	}
	if strings.Contains(string(cfgBytes), "[[skills.config]]") {
		t.Fatalf("expected [[skills.config]] stripped, got:\n%s", string(cfgBytes))
	}
	if !strings.Contains(string(cfgBytes), `model = "gpt-5.4"`) {
		t.Fatalf("expected model setting preserved, got:\n%s", string(cfgBytes))
	}
}

func TestSessionBrokerReusesAddressAndRebindsHandlersAcrossTurns(t *testing.T) {
	runner := NewRunner(nil, NewSessionStore(filepath.Join(t.TempDir(), "sessions.json")))
	defer runner.Close()

	sKey := SessionKey("bot-1", "claude", "thread-1")
	b1, err := runner.ensureSessionBroker(sKey)
	if err != nil {
		t.Fatalf("ensureSessionBroker 1: %v", err)
	}
	b2, err := runner.ensureSessionBroker(sKey)
	if err != nil {
		t.Fatalf("ensureSessionBroker 2: %v", err)
	}
	if b1 != b2 || b1.Address() != b2.Address() {
		t.Fatalf("expected same broker instance and address across turns")
	}

	mcp1, allowed1, err := buildTurnMCPConfig(
		map[string]json.RawMessage{"github": json.RawMessage(`{"command":"npx"}`)},
		nil,
		b1.Address(),
	)
	if err != nil {
		t.Fatalf("buildTurnMCPConfig 1: %v", err)
	}
	mcp2, allowed2, err := buildTurnMCPConfig(
		map[string]json.RawMessage{"github": json.RawMessage(`{"command":"npx"}`)},
		nil,
		b2.Address(),
	)
	if err != nil {
		t.Fatalf("buildTurnMCPConfig 2: %v", err)
	}
	if string(mcp1) != string(mcp2) {
		t.Fatalf("expected byte-identical MCP config for warm pool reuse:\n1=%s\n2=%s", mcp1, mcp2)
	}
	if strings.Join(allowed1, ",") != "mcp__github,mcp__rakazo" || strings.Join(allowed2, ",") != "mcp__github,mcp__rakazo" {
		t.Fatalf("expected deterministic mcp__rakazo + scoped server allowedTools, got %v / %v", allowed1, allowed2)
	}

	// Start a single persistent permission-proxy process (just like a parked warm Claude session).
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	proxyDone := make(chan error, 1)
	go func() {
		proxyDone <- RunPermissionProxy(b1.Address(), inR, outW)
	}()

	reader := bufio.NewReader(outR)
	call := func(req map[string]any) map[string]any {
		raw, _ := json.Marshal(req)
		if _, err := inW.Write(append(raw, '\n')); err != nil {
			t.Fatalf("write proxy req: %v", err)
		}
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read proxy resp: %v", err)
		}
		var resp map[string]any
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("unmarshal proxy resp %q: %v", line, err)
		}
		return resp
	}

	// 1. While detached, approve is denied immediately (no hang).
	detachedResp := call(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "approve",
			"arguments": map[string]any{"tool_name": "Bash", "input": map[string]any{"command": "ls"}},
		},
	})
	detachedText := detachedResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(detachedText, `"behavior":"deny"`) {
		t.Fatalf("expected deny while detached, got %s", detachedText)
	}

	// 2. Bind Turn 1 handlers -> approve succeeds via Turn 1 callback.
	turn1Saw := false
	b1.SetHandlers(
		func(ask BrokerAsk) {
			turn1Saw = true
			go b1.Answer(ask.RequestID, BrokerAnswer{Behavior: "allow"})
		},
		nil,
		nil,
	)
	t1Resp := call(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "approve",
			"arguments": map[string]any{"tool_name": "Write", "input": map[string]any{"file_path": "a.txt"}},
		},
	})
	t1Text := t1Resp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !turn1Saw || !strings.Contains(t1Text, `"behavior":"allow"`) {
		t.Fatalf("expected turn 1 allow, saw=%v text=%s", turn1Saw, t1Text)
	}
	b1.DetachTurn("turn 1 ended")

	// 3. Bind Turn 2 handlers on the SAME persistent connection -> routes to Turn 2.
	turn2Saw := false
	b1.SetHandlers(
		func(ask BrokerAsk) {
			turn2Saw = true
			go b1.Answer(ask.RequestID, BrokerAnswer{Behavior: "allow"})
		},
		nil,
		nil,
	)
	t2Resp := call(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "approve",
			"arguments": map[string]any{"tool_name": "Write", "input": map[string]any{"file_path": "b.txt"}},
		},
	})
	t2Text := t2Resp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !turn2Saw || !strings.Contains(t2Text, `"behavior":"allow"`) {
		t.Fatalf("expected turn 2 allow over reused socket, saw=%v text=%s", turn2Saw, t2Text)
	}

	_ = inW.Close()
	select {
	case err := <-proxyDone:
		if err != nil {
			t.Fatalf("proxy exited with error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("proxy did not exit after stdin close")
	}
}

func TestStageTurnImagesAndComposePrompt(t *testing.T) {
	sessionDir := t.TempDir()
	// Minimal PNG payload + data-URL JPEG payload + invalid entry to skip gracefully.
	imgDir, paths, err := stageTurnImages(sessionDir, "turn/with..chars", []TurnImage{
		{Mime: "image/png", Data: "iVBORw0KGgo="},
		{Mime: "image/jpeg", Data: "data:image/jpeg;base64,/9j/4AAQ"},
		{Mime: "image/webp", Data: "!!!not-base64!!!"},
	})
	if err != nil {
		t.Fatalf("stageTurnImages: %v", err)
	}
	if !strings.HasPrefix(imgDir, filepath.Join(sessionDir, "attachments")) {
		t.Fatalf("expected attachments staged inside sessionDir, got %q", imgDir)
	}
	if len(paths) != 2 {
		t.Fatalf("expected 2 valid staged images, got %d: %v", len(paths), paths)
	}
	if filepath.Ext(paths[0]) != ".png" || filepath.Ext(paths[1]) != ".jpg" {
		t.Fatalf("unexpected extensions: %v", paths)
	}
	for _, p := range paths {
		if info, err := os.Stat(p); err != nil || info.Size() == 0 {
			t.Fatalf("expected non-empty file at %q: err=%v", p, err)
		}
	}

	prompt := composePromptWithImages("Describe these screenshots.", paths)
	if !strings.Contains(prompt, "Describe these screenshots.") {
		t.Fatalf("missing original prompt text: %q", prompt)
	}
	for _, p := range paths {
		if !strings.Contains(prompt, p) {
			t.Fatalf("expected prompt to reference %q, got:\n%s", p, prompt)
		}
	}
}

func TestIdleBrokerReapingAndRefCountedSessionLocks(t *testing.T) {
	runner := NewRunner(nil, NewSessionStore(filepath.Join(t.TempDir(), "sessions.json")))
	defer runner.Close()
	runner.brokerIdleTTL = 50 * time.Millisecond

	activeKey := SessionKey("bot-active", "claude", "thread-1")
	idleKey := SessionKey("bot-idle", "claude", "thread-2")

	bActive, err := runner.ensureSessionBroker(activeKey)
	if err != nil {
		t.Fatalf("ensure active broker: %v", err)
	}
	bIdle, err := runner.ensureSessionBroker(idleKey)
	if err != nil {
		t.Fatalf("ensure idle broker: %v", err)
	}
	idleTempDir := bIdle.tempDir

	// Mark activeKey as currently running a turn so reaper must NOT close it.
	runner.mu.Lock()
	runner.bySessionKey[activeKey] = &activeTurn{sessionKey: activeKey}
	runner.mu.Unlock()

	reaped := runner.reapIdleBrokers(time.Now().Add(time.Second))
	if reaped != 1 {
		t.Fatalf("expected 1 idle broker reaped, got %d", reaped)
	}
	if idleTempDir != "" {
		if _, err := os.Stat(idleTempDir); !os.IsNotExist(err) {
			t.Fatalf("expected idle broker tempDir %q removed after reap", idleTempDir)
		}
	}
	runner.mu.Lock()
	_, activeStillPresent := runner.sessionBrokers[activeKey]
	_, idleStillPresent := runner.sessionBrokers[idleKey]
	delete(runner.bySessionKey, activeKey)
	runner.mu.Unlock()
	if !activeStillPresent || idleStillPresent {
		t.Fatalf("unexpected broker map state: active=%v idle=%v", activeStillPresent, idleStillPresent)
	}
	if bActive.closed {
		t.Fatalf("active broker should remain open")
	}

	// Verify ref-counted session lock cleans up after release.
	unlock := runner.acquireSessionLock(idleKey)
	unlock()
	runner.mu.Lock()
	remainingLocks := len(runner.sessionLocks)
	runner.mu.Unlock()
	if remainingLocks != 0 {
		t.Fatalf("expected sessionLocks to be empty after unlock, got %d", remainingLocks)
	}
}

func TestPromptSystemSync(t *testing.T) {
	if needsPromptSystemSync("claude", "", "", "") {
		t.Fatalf("fresh claude session should rely on --append-system-prompt-file")
	}
	if !needsPromptSystemSync("claude", "sess-1", "", "sess-1\nhash-a") {
		t.Fatalf("resumed claude session without applied system marker should sync")
	}
	if needsPromptSystemSync("claude", "sess-1", "sess-1\nhash-a", "sess-1\nhash-a") {
		t.Fatalf("resumed claude session with matching applied marker should not re-sync")
	}
	if !needsPromptSystemSync("claude", "sess-1", "sess-1\nhash-a", "sess-1\nhash-b") {
		t.Fatalf("resumed claude session with updated instructions should sync once")
	}
	if !needsPromptSystemSync("codex", "", "", "") {
		t.Fatalf("fresh codex session should sync instructions into prompt")
	}
	if needsPromptSystemSync("codex", "sess-2", "sess-2\nhash-a", "sess-2\nhash-a") {
		t.Fatalf("resumed codex session with matching applied marker should not re-sync")
	}
	if needsPromptSystemSync("openclaw", "", "", "") {
		t.Fatalf("backend that natively prepends SystemPrompt should not double-sync")
	}

	got := composePromptWithSystemInstructions("Hello", "Always append [BOT_SYS_OK].", true)
	if !strings.Contains(got, "[Updated Bot Instructions") || !strings.Contains(got, "Always append [BOT_SYS_OK].") || !strings.HasSuffix(got, "Hello") {
		t.Fatalf("unexpected resumed prompt composition: %q", got)
	}

	// On fresh-session retry (savedSessionID == ""), non-file CLIs (codex) must re-inject
	// Bot instructions while claude drops any resumed prefix and uses --append-system-prompt-file.
	codexResumed := buildTurnPrompt("Hello", "codex", "Follow rule X", "hash-a", "sess-2", "sess-2\nhash-a")
	if codexResumed != "Hello" {
		t.Fatalf("expected resumed codex with matching marker to keep base prompt, got %q", codexResumed)
	}
	codexRetry := buildTurnPrompt("Hello", "codex", "Follow rule X", "hash-a", "", "")
	if !strings.Contains(codexRetry, "[Bot Instructions") || !strings.Contains(codexRetry, "Follow rule X") {
		t.Fatalf("expected fresh codex retry to re-inject Bot instructions, got %q", codexRetry)
	}
	claudeRetry := buildTurnPrompt("Hello", "claude", "Follow rule X", "hash-a", "", "")
	if claudeRetry != "Hello" {
		t.Fatalf("expected fresh claude retry to omit inline prefix (uses --append-system-prompt-file), got %q", claudeRetry)
	}
}

func TestProtocolAcceptsPlanPermissionAndProbe(t *testing.T) {
	if !ValidPermission("plan") {
		t.Fatalf("expected ValidPermission(\"plan\") to be true")
	}
	frame, ok := ParseCloudFrame([]byte(`{"type":"turn","botId":"b1","threadId":"th1","turnId":"t1","cwd":"/tmp","agent":"claude","permission":"plan","text":"plan it"}`))
	if !ok || frame.Permission != "plan" {
		t.Fatalf("expected plan turn frame to parse, got ok=%v frame=%+v", ok, frame)
	}
	probeFrame, ok := ParseCloudFrame([]byte(`{"type":"probe"}`))
	if !ok || probeFrame.Type != "probe" {
		t.Fatalf("expected probe frame to parse, got ok=%v", ok)
	}
}

func TestToolResultOKClassification(t *testing.T) {
	cases := []struct {
		msg  agent.Message
		want bool
	}{
		{agent.Message{Type: agent.MessageToolResult, Output: "ok"}, true},
		{agent.Message{Type: agent.MessageToolResult, Status: "completed", Output: "done"}, true},
		{agent.Message{Type: agent.MessageToolResult, Status: "failed", Output: "exit 1"}, false},
		{agent.Message{Type: agent.MessageToolResult, Status: "error", Output: "boom"}, false},
		{agent.Message{Type: agent.MessageToolResult, Status: "denied"}, false},
		{agent.Message{Type: agent.MessageToolResult, Output: "Tool error: exit 1"}, false},
		{agent.Message{Type: agent.MessageToolResult, Output: "Error: permission denied"}, false},
	}
	for _, tc := range cases {
		if got := isToolResultOK(tc.msg); got != tc.want {
			t.Errorf("isToolResultOK(%+v) = %v, want %v", tc.msg, got, tc.want)
		}
	}
}

func TestReconnectBackoffAndAuthRevoked(t *testing.T) {
	if got := nextReconnectBackoff(2 * time.Second); got != 4*time.Second {
		t.Fatalf("expected 4s, got %v", got)
	}
	if got := nextReconnectBackoff(20 * time.Second); got != maxReconnectDelay {
		t.Fatalf("expected cap %v, got %v", maxReconnectDelay, got)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := Connect(ctx, DaemonConfig{Server: srv.URL, Token: "revoked-token", Name: "TestMac"}, NewRunner(nil, nil), nil)
	if !errors.Is(err, ErrAuthRevoked) {
		t.Fatalf("expected ErrAuthRevoked on HTTP 401, got %v", err)
	}
}

func TestRotatingLogWriter(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "daemon.log")
	w, err := OpenRotatingLog(logPath, 64, 2)
	if err != nil {
		t.Fatalf("OpenRotatingLog: %v", err)
	}
	defer w.Close()

	chunk := strings.Repeat("x", 40) + "\n"
	for i := 0; i < 6; i++ {
		if _, err := w.Write([]byte(chunk)); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
	}
	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Fatalf("expected rotated backup .1: %v", err)
	}
	if _, err := os.Stat(logPath + ".2"); err != nil {
		t.Fatalf("expected rotated backup .2: %v", err)
	}
	if _, err := os.Stat(logPath + ".3"); !os.IsNotExist(err) {
		t.Fatalf("expected .3 to be capped/absent, got err=%v", err)
	}
}

func TestLogoutRevokesTokenAndRemovesConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("RAKAZO_DAEMON_HOME", home)

	var gotMethod, gotPath, gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	if err := WriteConfig(DaemonConfig{Server: srv.URL, Token: "abc123", Name: "DevMac"}); err != nil {
		t.Fatalf("WriteConfig: %v", err)
	}
	if err := Logout(context.Background()); err != nil {
		t.Fatalf("Logout: %v", err)
	}
	if gotMethod != http.MethodDelete || gotPath != "/api/machines/self" || gotAuth != "Bearer abc123" {
		t.Fatalf("unexpected revoke request: %s %s auth=%q", gotMethod, gotPath, gotAuth)
	}
	cfg, err := ReadConfig()
	if err != nil || cfg != nil {
		t.Fatalf("expected config removed after logout, got cfg=%+v err=%v", cfg, err)
	}
}

func TestStageTurnSkillsIsolationAndCleanup(t *testing.T) {
	sessionDir := t.TempDir()
	skillsDir, staged, err := stageTurnSkills(sessionDir, []TurnSkill{
		{
			Name:        "Code Review",
			Description: "Strict PR review checklist",
			Content:     "# Code Review\nCheck edge cases.",
			Files: map[string]string{
				"refs/checklist.md": "- verify tests",
				"../escape.txt":     "must be ignored",
			},
		},
	})
	if err != nil {
		t.Fatalf("stageTurnSkills: %v", err)
	}
	if len(staged) != 1 || skillsDir != filepath.Join(sessionDir, "skills") {
		t.Fatalf("unexpected staged skills: %+v dir=%q", staged, skillsDir)
	}
	raw, err := os.ReadFile(staged[0].SkillPath)
	if err != nil || !strings.Contains(string(raw), "Check edge cases.") {
		t.Fatalf("expected SKILL.md content, got %q err=%v", string(raw), err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(staged[0].SkillPath), "refs", "checklist.md")); err != nil {
		t.Fatalf("expected nested skill ref file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(skillsDir, "escape.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected traversal path ignored, err=%v", err)
	}
	sys := composeSystemWithSkills("You are Coder.", staged)
	if !strings.Contains(sys, "Mounted Skills") || !strings.Contains(sys, staged[0].SkillPath) {
		t.Fatalf("expected mounted skills index in system prompt, got %q", sys)
	}

	// Unmounting all skills clears the skills directory cleanly on the next turn.
	_, staged2, err := stageTurnSkills(sessionDir, nil)
	if err != nil || len(staged2) != 0 {
		t.Fatalf("expected empty skills on unmount, got %+v err=%v", staged2, err)
	}
	if _, err := os.Stat(skillsDir); !os.IsNotExist(err) {
		t.Fatalf("expected skills dir removed when unmounted, err=%v", err)
	}
}

func TestReadEnvConfigAndTurnEnvAllowlist(t *testing.T) {
	t.Setenv("RAKAZO_SERVER_URL", "http://host.docker.internal:3100/")
	t.Setenv("RAKAZO_MACHINE_TOKEN", "tok-123")
	t.Setenv("RAKAZO_MACHINE_NAME", "Cloud-Sandbox-1")

	cfg, err := ReadEnvConfig()
	if err != nil || cfg == nil {
		t.Fatalf("ReadEnvConfig failed: cfg=%+v err=%v", cfg, err)
	}
	if cfg.Server != "http://host.docker.internal:3100" || cfg.Token != "tok-123" || cfg.Name != "Cloud-Sandbox-1" {
		t.Fatalf("unexpected env config: %+v", cfg)
	}

	dst := map[string]string{}
	injected := mergeAllowedTurnEnv(dst, map[string]string{
		"ANTHROPIC_BASE_URL": "http://host.docker.internal:3100/api/daemon-model-proxy/t1/anthropic",
		"ANTHROPIC_API_KEY":  "t1",
		"LD_PRELOAD":         "/evil.so",
		"PATH":               "/tmp",
	})
	if !injected {
		t.Fatalf("expected allowlisted env to be injected")
	}
	if dst["ANTHROPIC_API_KEY"] != "t1" {
		t.Fatalf("expected ANTHROPIC_API_KEY injected, got %+v", dst)
	}
	if _, bad := dst["LD_PRELOAD"]; bad {
		t.Fatalf("LD_PRELOAD must not be injected")
	}
	if _, bad := dst["PATH"]; bad {
		t.Fatalf("PATH must not be injected")
	}
}
