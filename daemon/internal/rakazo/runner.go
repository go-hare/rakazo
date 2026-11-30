package rakazo

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/go-hare/rakazo/daemon/internal/probe"
	"github.com/go-hare/rakazo/daemon/internal/selfexec"
	"github.com/go-hare/rakazo/daemon/pkg/agent"
)

const (
	teamActionTimeout         = 45 * time.Second
	defaultBrokerIdleTTL      = 30 * time.Minute
	brokerReapInterval        = 5 * time.Minute
	turnAttachmentsMaxAge     = 24 * time.Hour
	defaultMaxConcurrentTurns = 4
)

var allowedTurnEnvKeys = map[string]bool{
	"ANTHROPIC_BASE_URL":           true,
	"ANTHROPIC_API_KEY":            true,
	"ANTHROPIC_AUTH_TOKEN":         true,
	"OPENAI_BASE_URL":              true,
	"OPENAI_API_KEY":               true,
	"GOOGLE_GENERATIVE_AI_API_KEY": true,
	"GEMINI_API_KEY":               true,
	"OPENROUTER_API_KEY":           true,
}

func mergeAllowedTurnEnv(dst map[string]string, src map[string]string) bool {
	injected := false
	for k, v := range src {
		if allowedTurnEnvKeys[k] && strings.TrimSpace(v) != "" {
			dst[k] = v
			injected = true
		}
	}
	return injected
}

func resolveMaxConcurrentTurns() int {
	raw := strings.TrimSpace(os.Getenv("RAKAZO_DAEMON_MAX_CONCURRENT_TURNS"))
	if raw == "" {
		return defaultMaxConcurrentTurns
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return defaultMaxConcurrentTurns
	}
	return n
}

func isToolResultOK(msg agent.Message) bool {
	switch strings.ToLower(strings.TrimSpace(msg.Status)) {
	case "failed", "error", "errored", "cancelled", "canceled", "denied", "timeout":
		return false
	}
	trimmed := strings.TrimSpace(msg.Output)
	if strings.HasPrefix(trimmed, "Tool error:") || strings.HasPrefix(trimmed, "Error:") {
		return false
	}
	return true
}

type sessionLockEntry struct {
	mu   sync.Mutex
	refs int
}

type managedBroker struct {
	broker   *Broker
	lastUsed time.Time
}

type EmitFunc func(frame any)

type activeTurn struct {
	botID      string
	threadID   string
	turnID     string
	agentKind  string
	sessionKey string

	cancel  context.CancelFunc
	broker  *Broker
	session *agent.Session

	mu         sync.Mutex
	settled    bool
	unsentText strings.Builder
	team       map[string]chan TeamToolResult
}

// Runner executes Rakazo turns using team's Go pkg/agent backends.
//
// Directories (cwd) are shared across bots on this machine — there is NO
// repocache, NO git worktree creation, and NO exclusive cwd lock. Multiple bots
// sharing the same cwd run concurrently and are isolated strictly by session
// (botId + agent + threadId).
type Runner struct {
	logger        *slog.Logger
	sessions      *SessionStore
	reports       *ReportQueue
	warmPool      *agent.WarmSessionPool
	brokerIdleTTL time.Duration
	turnSlots     chan struct{} // nil means unlimited concurrency

	closeOnce sync.Once
	stopCh    chan struct{}

	sinkMu sync.RWMutex
	sink   EmitFunc

	mu             sync.Mutex
	byTurn         map[string]*activeTurn       // turnID -> activeTurn
	bySessionKey   map[string]*activeTurn       // sessionKey -> currently running turn for that session
	byThread       map[string]*activeTurn       // threadID -> latest active turn (for steer fallback)
	sessionLocks   map[string]*sessionLockEntry // ref-counted per-session mutex so two turns on the same (bot,agent,thread) serialize cleanly
	sessionBrokers map[string]*managedBroker    // per-session persistent MCP broker (reaped when idle past brokerIdleTTL)
	agentVersions  map[string]string            // probed CLI version per agent id
}

func NewRunner(logger *slog.Logger, sessions *SessionStore) *Runner {
	return NewRunnerWithReports(logger, sessions, NewReportQueue(""))
}

func NewRunnerWithReports(logger *slog.Logger, sessions *SessionStore, reports *ReportQueue) *Runner {
	if logger == nil {
		logger = slog.Default()
	}
	if sessions == nil {
		sessions = NewSessionStore("")
	}
	if reports == nil {
		reports = NewReportQueue("")
	}
	var slots chan struct{}
	if limit := resolveMaxConcurrentTurns(); limit > 0 {
		slots = make(chan struct{}, limit)
	}
	r := &Runner{
		logger:         logger,
		sessions:       sessions,
		reports:        reports,
		warmPool:       agent.NewWarmSessionPoolFromEnv(logger),
		brokerIdleTTL:  defaultBrokerIdleTTL,
		turnSlots:      slots,
		stopCh:         make(chan struct{}),
		byTurn:         make(map[string]*activeTurn),
		bySessionKey:   make(map[string]*activeTurn),
		byThread:       make(map[string]*activeTurn),
		sessionLocks:   make(map[string]*sessionLockEntry),
		sessionBrokers: make(map[string]*managedBroker),
		agentVersions:  make(map[string]string),
	}
	go r.brokerReaperLoop()
	return r
}

// SetMaxConcurrentTurns configures the local concurrency semaphore (0 = unlimited).
// Intended to be called before dispatching turns.
func (r *Runner) SetMaxConcurrentTurns(limit int) {
	if limit <= 0 {
		r.turnSlots = nil
		return
	}
	r.turnSlots = make(chan struct{}, limit)
}

func (r *Runner) SetDiscoveredAgents(entries []probe.AgentEntry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	next := make(map[string]string, len(entries))
	for _, entry := range entries {
		if entry.ID != "" && entry.Version != "" {
			next[entry.ID] = entry.Version
		}
	}
	r.agentVersions = next
}

func (r *Runner) agentVersion(id string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.agentVersions[id]
}

// SetSink swaps the active WebSocket frame emitter. Setting nil detaches the
// transport during transient disconnects without cancelling running turns.
// Attaching a non-nil sink immediately flushes any buffered text on active
// turns and replays queued terminal reports.
func (r *Runner) SetSink(emit EmitFunc) {
	r.sinkMu.Lock()
	r.sink = emit
	r.sinkMu.Unlock()

	if emit == nil {
		return
	}

	r.mu.Lock()
	active := make([]*activeTurn, 0, len(r.byTurn))
	for _, t := range r.byTurn {
		active = append(active, t)
	}
	r.mu.Unlock()

	for _, t := range active {
		t.mu.Lock()
		if !t.settled && t.unsentText.Len() > 0 {
			buffered := t.unsentText.String()
			t.unsentText.Reset()
			t.mu.Unlock()
			emit(DeltaFrame{
				Type:     "delta",
				ThreadID: t.threadID,
				TurnID:   t.turnID,
				Text:     buffered,
			})
			continue
		}
		t.mu.Unlock()
	}

	if r.reports != nil {
		r.reports.Flush(emit)
	}
}

func (r *Runner) currentSink() EmitFunc {
	r.sinkMu.RLock()
	defer r.sinkMu.RUnlock()
	return r.sink
}

func (r *Runner) emitFrame(fallback EmitFunc, frame any) bool {
	if s := r.currentSink(); s != nil {
		s(frame)
		return true
	}
	if fallback != nil {
		fallback(frame)
		return true
	}
	return false
}

func (r *Runner) emitDelta(t *activeTurn, fallback EmitFunc, text, kind string) {
	frame := DeltaFrame{
		Type:     "delta",
		ThreadID: t.threadID,
		TurnID:   t.turnID,
		Text:     text,
		Kind:     kind,
	}
	if s := r.currentSink(); s != nil {
		s(frame)
		return
	}
	if fallback != nil {
		fallback(frame)
		return
	}
	if kind != "reasoning" {
		t.mu.Lock()
		t.unsentText.WriteString(text)
		t.mu.Unlock()
	}
}

// ActiveTurnIDs returns all currently running turn IDs plus any queued
// unacknowledged terminal reports so the server preserves them on reconnect.
func (r *Runner) ActiveTurnIDs() []string {
	seen := make(map[string]struct{})
	var ids []string

	r.mu.Lock()
	for id, t := range r.byTurn {
		if !t.isSettled() {
			seen[id] = struct{}{}
			ids = append(ids, id)
		}
	}
	r.mu.Unlock()

	if r.reports != nil {
		for _, id := range r.reports.PendingTurnIDs() {
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				ids = append(ids, id)
			}
		}
	}
	return ids
}

func (r *Runner) AckTurnReport(turnID string) {
	if r.reports != nil {
		r.reports.Ack(turnID)
	}
}

func (r *Runner) Close() {
	r.closeOnce.Do(func() {
		close(r.stopCh)
	})
	r.CancelAll()
	if r.warmPool != nil {
		r.warmPool.Close()
	}
	r.mu.Lock()
	brokers := make([]*Broker, 0, len(r.sessionBrokers))
	for key, entry := range r.sessionBrokers {
		delete(r.sessionBrokers, key)
		brokers = append(brokers, entry.broker)
	}
	r.mu.Unlock()
	for _, b := range brokers {
		b.Close()
	}
}

func (r *Runner) brokerReaperLoop() {
	ticker := time.NewTicker(brokerReapInterval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stopCh:
			return
		case now := <-ticker.C:
			r.reapIdleBrokers(now)
		}
	}
}

func (r *Runner) reapIdleBrokers(now time.Time) int {
	ttl := r.brokerIdleTTL
	if ttl <= 0 {
		return 0
	}
	r.mu.Lock()
	var expired []*Broker
	for key, entry := range r.sessionBrokers {
		if _, active := r.bySessionKey[key]; active {
			continue
		}
		if now.Sub(entry.lastUsed) >= ttl {
			delete(r.sessionBrokers, key)
			expired = append(expired, entry.broker)
		}
	}
	r.mu.Unlock()
	for _, b := range expired {
		b.Close()
	}
	return len(expired)
}

func (r *Runner) ensureSessionBroker(key string) (*Broker, error) {
	now := time.Now()
	r.mu.Lock()
	if existing, ok := r.sessionBrokers[key]; ok {
		existing.lastUsed = now
		r.mu.Unlock()
		return existing.broker, nil
	}
	r.mu.Unlock()

	broker, err := OpenBroker(nil, nil, nil)
	if err != nil {
		return nil, err
	}

	r.mu.Lock()
	if existing, ok := r.sessionBrokers[key]; ok {
		existing.lastUsed = now
		r.mu.Unlock()
		broker.Close()
		return existing.broker, nil
	}
	r.sessionBrokers[key] = &managedBroker{broker: broker, lastUsed: now}
	r.mu.Unlock()
	return broker, nil
}

func (r *Runner) acquireSessionLock(key string) func() {
	r.mu.Lock()
	entry, ok := r.sessionLocks[key]
	if !ok {
		entry = &sessionLockEntry{}
		r.sessionLocks[key] = entry
	}
	entry.refs++
	r.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		r.mu.Lock()
		entry.refs--
		if entry.refs == 0 && r.sessionLocks[key] == entry {
			delete(r.sessionLocks, key)
		}
		r.mu.Unlock()
	}
}

// RunTurn launches one turn asynchronously for the given CloudFrame.
func (r *Runner) RunTurn(parentCtx context.Context, frame *CloudFrame, emit EmitFunc) {
	go r.runTurnSync(parentCtx, frame, emit)
}

func (r *Runner) runTurnSync(parentCtx context.Context, frame *CloudFrame, emit EmitFunc) {
	sKey := SessionKey(frame.BotID, frame.Agent, frame.ThreadID)
	unlockSession := r.acquireSessionLock(sKey)
	defer unlockSession()

	if parentCtx.Err() != nil {
		return
	}

	turnCtx, cancel := context.WithCancel(parentCtx)
	turn := &activeTurn{
		botID:      frame.BotID,
		threadID:   frame.ThreadID,
		turnID:     frame.TurnID,
		agentKind:  frame.Agent,
		sessionKey: sKey,
		cancel:     cancel,
		team:       make(map[string]chan TeamToolResult),
	}

	r.registerTurn(turn)
	defer func() {
		cancel()
		r.finishTurn(turn)
	}()

	// Enforce local max concurrent turns after registering so queued turns can still be cancelled cleanly.
	if slots := r.turnSlots; slots != nil {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		case <-turnCtx.Done():
			r.settleAndEmitDone(turn, emit, false, "Turn cancelled while waiting for execution slot")
			return
		}
	}

	// Verify shared working directory exists (never create worktrees or clone repos).
	if info, err := os.Stat(frame.Cwd); err != nil || !info.IsDir() {
		r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Working directory is unavailable: %s", frame.Cwd))
		return
	}

	// Reuse a per-session persistent MCP broker so WarmSessionPool processes
	// keep an identical MCP config across turns (warm_hit=true) while each turn
	// binds its own ask/present/team callbacks and detaches cleanly on exit.
	broker, err := r.ensureSessionBroker(sKey)
	if err != nil {
		r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to open MCP broker: %v", err))
		return
	}
	broker.SetHandlers(
		func(ask BrokerAsk) {
			if turn.isSettled() {
				return
			}
			r.emitFrame(emit, AskFrame{
				Type:      "ask",
				ThreadID:  turn.threadID,
				TurnID:    turn.turnID,
				RequestID: ask.RequestID,
				Kind:      ask.Kind,
				Tool:      ask.Tool,
				Summary:   ask.Summary,
				Choices:   ask.Choices,
				Command:   ask.Command,
				Cwd:       ask.Cwd,
			})
		},
		func(itemID string, presentation map[string]any) error {
			if turn.isSettled() {
				return fmt.Errorf("No active turn")
			}
			if !r.emitFrame(emit, PresentationFrame{
				Type:         "presentation",
				ThreadID:     turn.threadID,
				TurnID:       turn.turnID,
				ItemID:       itemID,
				Presentation: presentation,
			}) {
				return fmt.Errorf("Connection offline")
			}
			return nil
		},
		func(tool string, input map[string]any) TeamToolResult {
			return r.requestTeam(turn, emit, tool, input)
		},
	)
	turn.broker = broker
	defer broker.DetachTurn("turn ended")

	// Resolve local CLI executable via team's prober (PATH + login shell + Desktop bundles).
	execPath, _ := probe.ResolveExecutable(frame.Agent)

	// Prepare per-session isolated state files under daemon's own state tree
	// (NEVER writing CLAUDE.md / settings into the shared user cwd).
	sessionDir := SessionStateDir(sKey)
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to prepare session state dir: %v", err))
		return
	}

	addDirs := append([]string(nil), frame.AddDirs...)
	effectiveSystem := frame.System
	skillsDir, mountedSkills, skillErr := stageTurnSkills(sessionDir, frame.Skills)
	if skillErr != nil {
		r.logger.Warn("failed to stage turn skills", "turn_id", frame.TurnID, "error", skillErr)
	} else if len(mountedSkills) > 0 {
		addDirs = append(addDirs, skillsDir)
		effectiveSystem = composeSystemWithSkills(effectiveSystem, mountedSkills)
	}

	var appendSystemFile string
	if effectiveSystem != "" {
		sysPath := filepath.Join(sessionDir, "system.md")
		if err := os.WriteFile(sysPath, []byte(effectiveSystem), 0o600); err != nil {
			r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to write session system prompt: %v", err))
			return
		}
		appendSystemFile = sysPath
	}

	var claudeSettingsPath string
	if len(frame.Settings) > 0 {
		raw, err := json.Marshal(frame.Settings)
		if err != nil {
			r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to serialize settings: %v", err))
			return
		}
		settingsPath := filepath.Join(sessionDir, "settings.json")
		if err := os.WriteFile(settingsPath, raw, 0o600); err != nil {
			r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to write settings file: %v", err))
			return
		}
		claudeSettingsPath = settingsPath
	}

	mcpConfig, allowedMCPTools, err := buildTurnMCPConfig(frame.MCP, frame.ToolScope, broker.Address())
	if err != nil {
		r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to build MCP config: %v", err))
		return
	}

	env := map[string]string{
		"RAKAZO_BOT_ID":    frame.BotID,
		"RAKAZO_THREAD_ID": frame.ThreadID,
	}
	effectiveCwd := frame.Cwd
	activeWorktreeBranch := ""
	if frame.TicketRef != "" {
		env["RAKAZO_TICKET_REF"] = frame.TicketRef
		wtPath, wtBranch, wtActive, wtErr := ResolveIssueWorktree(turnCtx, frame.Cwd, frame.TicketRef)
		if wtErr != nil {
			r.logger.Warn("failed to prepare issue git worktree; falling back to base cwd",
				"ticket_ref", frame.TicketRef, "cwd", frame.Cwd, "error", wtErr)
		} else if wtActive {
			effectiveCwd = wtPath
			activeWorktreeBranch = wtBranch
			env["RAKAZO_WORKTREE_BRANCH"] = wtBranch
			r.emitFrame(emit, WorktreeFrame{
				Type:     "worktree",
				ThreadID: frame.ThreadID,
				TurnID:   frame.TurnID,
				Branch:   wtBranch,
				Path:     wtPath,
			})
			r.logger.Info("using isolated issue git worktree",
				"ticket_ref", frame.TicketRef, "branch", wtBranch, "path", wtPath)
		}
	}
	if engineHome := strings.TrimSpace(os.Getenv("RAKAZO_DAEMON_ENGINE_HOME")); engineHome != "" {
		env["HOME"] = engineHome
	}
	if frame.Agent == "codex" {
		codexHome, err := prepareSessionCodexHome(sessionDir)
		if err != nil {
			r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to prepare Codex session home: %v", err))
			return
		}
		env["CODEX_HOME"] = codexHome
	}

	hasTurnModelOverride := mergeAllowedTurnEnv(env, frame.Env)
	if len(frame.OpenCodeConfig) > 0 && frame.Agent == "opencode" {
		raw, err := json.Marshal(frame.OpenCodeConfig)
		if err != nil {
			r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to serialize OpenCode config: %v", err))
			return
		}
		ocPath := filepath.Join(sessionDir, fmt.Sprintf("opencode-provider-%s.json", sanitizeSkillSlug(frame.TurnID)))
		if err := os.WriteFile(ocPath, raw, 0o600); err != nil {
			r.settleAndEmitDone(turn, emit, false, fmt.Sprintf("Failed to write OpenCode config: %v", err))
			return
		}
		defer func() { _ = os.Remove(ocPath) }()
		env["OPENCODE_CONFIG"] = ocPath
		hasTurnModelOverride = true
	}

	warmPool := r.warmPool
	if hasTurnModelOverride {
		// Per-turn ephemeral model proxy tokens must not stick in pooled child processes.
		warmPool = nil
	}

	backend, err := agent.ResolveBackend(frame.Agent, agent.Config{
		ExecutablePath: execPath,
		CLIVersion:     r.agentVersion(frame.Agent),
		Env:            env,
		Logger:         r.logger,
		TaskID:         frame.TurnID,
		BuiltinRuntime: true,
		WarmPool:       warmPool,
	})
	if err != nil {
		r.settleAndEmitDone(turn, emit, false, err.Error())
		return
	}

	savedSessionID := r.sessions.Lookup(frame.BotID, frame.Agent, frame.ThreadID)
	basePrompt := composePrompt(frame.Text, frame.Volatile)

	if len(frame.Images) > 0 {
		imgDir, imgPaths, err := stageTurnImages(sessionDir, frame.TurnID, frame.Images)
		if err != nil {
			r.logger.Warn("failed to stage turn images", "turn_id", frame.TurnID, "error", err)
		} else if len(imgPaths) > 0 {
			addDirs = append(addDirs, imgDir)
			basePrompt = composePromptWithImages(basePrompt, imgPaths)
		}
		pruneOldTurnAttachments(filepath.Join(sessionDir, "attachments"), time.Now().Add(-turnAttachmentsMaxAge))
	}

	systemHash := agent.HashWarmBrief(effectiveSystem)
	systemAppliedPath := filepath.Join(sessionDir, "system_applied.key")
	appliedRawBytes, _ := os.ReadFile(systemAppliedPath)
	appliedRaw := strings.TrimSpace(string(appliedRawBytes))
	prompt := buildTurnPrompt(basePrompt, frame.Agent, effectiveSystem, systemHash, savedSessionID, appliedRaw)

	opts := agent.ExecOptions{
		Cwd:                    effectiveCwd,
		Model:                  frame.Model,
		ThinkingLevel:          frame.Effort,
		SystemPrompt:           effectiveSystem,
		AppendSystemPromptFile: appendSystemFile,
		ClaudeSettingsPath:     claudeSettingsPath,
		ResumeSessionID:        savedSessionID,
		ResumeExpected:         savedSessionID != "",
		McpConfig:              mcpConfig,
		WarmPoolBriefHash:      systemHash,
		EnableTaskSupplement:   true,
		PermissionMode:         frame.Permission,
		Tools:                  frame.Tools,
		AllowedTools:           allowedMCPTools,
		DisallowedTools:        frame.DisallowedTools,
		AddDirs:                addDirs,
		OnUsage: func(usage map[string]agent.TokenUsage) {
			if turn.isSettled() {
				return
			}
			var inTok, outTok int64
			for _, u := range usage {
				inTok += u.InputTokens + u.CacheReadTokens + u.CacheWriteTokens
				outTok += u.OutputTokens
			}
			if inTok > 0 || outTok > 0 {
				r.emitFrame(emit, UsageFrame{
					Type:     "usage",
					ThreadID: turn.threadID,
					TurnID:   turn.turnID,
					Input:    inTok,
					Output:   outTok,
				})
			}
		},
	}

	// Hook Claude Code's permission prompt tool into our local MCP proxy unless bypassing permissions.
	if frame.Agent == "claude" && frame.Permission != "bypassPermissions" {
		opts.PermissionPromptTool = "mcp__rakazo__approve"
	}

	// Wire supplement hook relay command for Cursor / Antigravity mid-run steering.
	if selfPath, err := selfexec.Resolve(); err == nil && selfPath != "" {
		switch frame.Agent {
		case "cursor":
			opts.SupplementHookCommand = []string{selfPath, agent.CursorHookHelperArg}
		case "antigravity":
			opts.SupplementHookCommand = []string{selfPath, agent.AntigravityHookHelperArg}
		}
	}

	runOnce := func(execOpts agent.ExecOptions) (agent.Result, bool, bool, bool, error) {
		sess, err := backend.Execute(turnCtx, prompt, execOpts)
		if err != nil {
			return agent.Result{}, false, false, false, err
		}
		turn.mu.Lock()
		turn.session = sess
		turn.mu.Unlock()

		streamed := false
		usedTool := false
		for msg := range sess.Messages {
			if turn.isSettled() {
				continue
			}
			switch msg.Type {
			case agent.MessageStatus:
				if msg.SessionID != "" {
					_ = r.sessions.Remember(frame.BotID, frame.Agent, frame.ThreadID, msg.SessionID)
				}
			case agent.MessageText:
				if msg.Content != "" {
					streamed = true
					r.emitDelta(turn, emit, msg.Content, "")
				}
			case agent.MessageThinking:
				if msg.Content != "" {
					r.emitDelta(turn, emit, msg.Content, "reasoning")
				}
			case agent.MessageToolUse:
				usedTool = true
				itemID := msg.CallID
				if itemID == "" {
					itemID = uuid.NewString()
				}
				title := msg.Tool
				if title == "" {
					title = "tool"
				}
				r.emitFrame(emit, ToolFrame{
					Type:     "tool",
					ThreadID: turn.threadID,
					TurnID:   turn.turnID,
					ItemID:   itemID,
					Title:    title,
					Phase:    "started",
				})
			case agent.MessageToolResult:
				usedTool = true
				itemID := msg.CallID
				if itemID == "" {
					itemID = uuid.NewString()
				}
				title := msg.Tool
				if title == "" {
					title = "tool"
				}
				ok := isToolResultOK(msg)
				r.emitFrame(emit, ToolFrame{
					Type:     "tool",
					ThreadID: turn.threadID,
					TurnID:   turn.turnID,
					ItemID:   itemID,
					Title:    title,
					Phase:    "completed",
					OK:       &ok,
				})
			}
		}
		res, ok := <-sess.Result
		return res, ok, streamed, usedTool, nil
	}

	res, ok, streamedText, sawToolUse, err := runOnce(opts)
	if err != nil {
		r.settleAndEmitDone(turn, emit, false, err.Error())
		return
	}
	if !ok {
		r.settleAndEmitDone(turn, emit, false, "Agent exited without result")
		return
	}

	// Claude Code can silently return an empty 0-byte result (or reject resume) when
	// resuming a session previously interrupted mid-tool-use or with orphaned subagents.
	// Automatically forget the poisoned CLI session and retry once cleanly.
	emptyResumedTurn := opts.ResumeSessionID != "" &&
		res.Status == "completed" &&
		!streamedText &&
		strings.TrimSpace(res.Output) == "" &&
		!sawToolUse
	rejectedResumedTurn := opts.ResumeSessionID != "" && res.ResumeRejected && !res.ResumeRejectedTransient
	if (emptyResumedTurn || rejectedResumedTurn) && turnCtx.Err() == nil && !turn.isSettled() {
		r.logger.Warn("resumed session returned empty or was rejected; retrying fresh session",
			"agent", frame.Agent,
			"thread_id", frame.ThreadID,
			"turn_id", frame.TurnID,
			"old_session_id", opts.ResumeSessionID,
			"empty_resume", emptyResumedTurn,
			"resume_rejected", rejectedResumedTurn,
		)
		_ = r.sessions.Forget(frame.BotID, frame.Agent, frame.ThreadID)
		_ = os.Remove(systemAppliedPath)
		opts.ResumeSessionID = ""
		opts.ResumeExpected = false
		savedSessionID = ""
		prompt = buildTurnPrompt(basePrompt, frame.Agent, effectiveSystem, systemHash, "", "")
		res, ok, streamedText, sawToolUse, err = runOnce(opts)
		if err != nil {
			r.settleAndEmitDone(turn, emit, false, err.Error())
			return
		}
		if !ok {
			r.settleAndEmitDone(turn, emit, false, "Agent exited without result")
			return
		}
	}

	if (res.ResumeRejected && !res.ResumeRejectedTransient) || (res.Status != "completed" && sawToolUse) {
		_ = r.sessions.Forget(frame.BotID, frame.Agent, frame.ThreadID)
		_ = os.Remove(systemAppliedPath)
	} else if res.SessionID != "" && res.Status == "completed" {
		_ = r.sessions.Remember(frame.BotID, frame.Agent, frame.ThreadID, res.SessionID)
	}

	if res.Status == "completed" {
		effectiveSessionID := res.SessionID
		if effectiveSessionID == "" {
			effectiveSessionID = savedSessionID
		}
		if effectiveSessionID != "" {
			if strings.TrimSpace(effectiveSystem) != "" && systemHash != "" {
				_ = os.WriteFile(systemAppliedPath, []byte(effectiveSessionID+"\n"+systemHash), 0o600)
			} else {
				_ = os.Remove(systemAppliedPath)
			}
		}
	}

	if len(res.Usage) > 0 {
		var inTok, outTok int64
		for _, u := range res.Usage {
			inTok += u.InputTokens + u.CacheReadTokens + u.CacheWriteTokens
			outTok += u.OutputTokens
		}
		if inTok > 0 || outTok > 0 {
			r.emitFrame(emit, UsageFrame{
				Type:     "usage",
				ThreadID: turn.threadID,
				TurnID:   turn.turnID,
				Input:    inTok,
				Output:   outTok,
			})
		}
	}

	// Some backends emit their final answer only in Result.Output rather than incremental MessageText.
	if !streamedText && res.Output != "" {
		r.emitDelta(turn, emit, res.Output, "")
	}

	// Report post-turn worktree diff summary so the Board UI reflects changed files.
	if activeWorktreeBranch != "" {
		sumCtx, cancelSum := context.WithTimeout(context.Background(), 5*time.Second)
		changedFiles, diffSummary := SummarizeWorktreeChanges(sumCtx, effectiveCwd)
		cancelSum()
		r.emitFrame(emit, WorktreeFrame{
			Type:         "worktree",
			ThreadID:     frame.ThreadID,
			TurnID:       frame.TurnID,
			Branch:       activeWorktreeBranch,
			Path:         effectiveCwd,
			ChangedFiles: changedFiles,
			Summary:      diffSummary,
		})
	}

	success := res.Status == "completed"
	errMsg := res.Error
	if !success && errMsg == "" {
		errMsg = fmt.Sprintf("Agent finished with status %q", res.Status)
	}
	r.settleAndEmitDone(turn, emit, success, errMsg)
}

func (r *Runner) CancelTurn(threadID, turnID string) bool {
	r.mu.Lock()
	t := r.byTurn[turnID]
	if t == nil || (threadID != "" && t.threadID != threadID) || t.isSettled() {
		r.mu.Unlock()
		return false
	}
	r.mu.Unlock()
	t.cancel()
	return true
}

func (r *Runner) CancelAll() {
	r.mu.Lock()
	turns := make([]*activeTurn, 0, len(r.byTurn))
	for _, t := range r.byTurn {
		turns = append(turns, t)
	}
	r.mu.Unlock()
	for _, t := range turns {
		t.cancel()
	}
}

func (r *Runner) AnswerTurn(threadID, turnID, requestID, behavior, message string) bool {
	r.mu.Lock()
	t := r.byTurn[turnID]
	r.mu.Unlock()
	if t == nil || t.threadID != threadID || t.isSettled() || t.broker == nil {
		return false
	}
	return t.broker.Answer(requestID, BrokerAnswer{Behavior: behavior, Message: message})
}

func (r *Runner) SteerTurn(threadID, turnID, text string) bool {
	r.mu.Lock()
	t := r.byTurn[turnID]
	if t == nil {
		t = r.byThread[threadID]
	}
	r.mu.Unlock()
	if t == nil || t.isSettled() {
		return false
	}
	t.mu.Lock()
	sess := t.session
	t.mu.Unlock()
	if sess == nil || sess.Supplement == nil {
		return false
	}
	if sess.SupplementReady != nil && !sess.SupplementReady() {
		return false
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := sess.Supplement(ctx, text); err != nil {
			r.logger.Warn("steer supplement failed", "thread_id", threadID, "turn_id", turnID, "error", err)
		}
	}()
	return true
}

func (r *Runner) CompleteTeam(threadID, turnID, requestID string, ok bool, text string) bool {
	r.mu.Lock()
	t := r.byTurn[turnID]
	if t == nil {
		t = r.byThread[threadID]
	}
	r.mu.Unlock()
	if t == nil {
		return false
	}
	t.mu.Lock()
	ch, exists := t.team[requestID]
	if exists {
		delete(t.team, requestID)
	}
	t.mu.Unlock()
	if !exists {
		return false
	}
	ch <- TeamToolResult{OK: ok, Message: text}
	close(ch)
	return true
}

func (r *Runner) requestTeam(t *activeTurn, emit EmitFunc, tool string, input map[string]any) TeamToolResult {
	if t.isSettled() {
		return TeamToolResult{OK: false, Message: "No active turn"}
	}
	reqID := uuid.NewString()
	ch := make(chan TeamToolResult, 1)

	t.mu.Lock()
	if t.settled {
		t.mu.Unlock()
		return TeamToolResult{OK: false, Message: "No active turn"}
	}
	t.team[reqID] = ch
	t.mu.Unlock()

	if !r.emitFrame(emit, TeamFrame{
		Type:      "team",
		ThreadID:  t.threadID,
		TurnID:    t.turnID,
		RequestID: reqID,
		Tool:      tool,
		Input:     input,
	}) {
		t.mu.Lock()
		delete(t.team, reqID)
		t.mu.Unlock()
		return TeamToolResult{OK: false, Message: "Connection offline"}
	}

	timer := time.NewTimer(teamActionTimeout)
	defer timer.Stop()
	select {
	case res, ok := <-ch:
		if !ok {
			return TeamToolResult{OK: false, Message: "Turn ended"}
		}
		return res
	case <-timer.C:
		t.mu.Lock()
		delete(t.team, reqID)
		t.mu.Unlock()
		return TeamToolResult{OK: false, Message: "Team action timed out"}
	}
}

func (r *Runner) registerTurn(t *activeTurn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.byTurn[t.turnID] = t
	r.bySessionKey[t.sessionKey] = t
	r.byThread[t.threadID] = t
}

func (r *Runner) finishTurn(t *activeTurn) {
	t.mu.Lock()
	t.settled = true
	for id, ch := range t.team {
		delete(t.team, id)
		ch <- TeamToolResult{OK: false, Message: "Turn ended"}
		close(ch)
	}
	t.mu.Unlock()

	if t.broker != nil {
		t.broker.DenyAll("Turn ended")
	}

	r.mu.Lock()
	delete(r.byTurn, t.turnID)
	if r.bySessionKey[t.sessionKey] == t {
		delete(r.bySessionKey, t.sessionKey)
	}
	if r.byThread[t.threadID] == t {
		delete(r.byThread, t.threadID)
	}
	if entry, ok := r.sessionBrokers[t.sessionKey]; ok {
		entry.lastUsed = time.Now()
	}
	r.mu.Unlock()

	r.reapIdleBrokers(time.Now())
}

func (r *Runner) settleAndEmitDone(t *activeTurn, emit EmitFunc, ok bool, errMsg string) {
	t.mu.Lock()
	if t.settled {
		t.mu.Unlock()
		return
	}
	t.settled = true
	unsent := t.unsentText.String()
	t.unsentText.Reset()
	t.mu.Unlock()

	if t.broker != nil {
		t.broker.DenyAll("Turn ended")
	}

	// Persist terminal outcome to disk before emitting so transient disconnects
	// replay cleanly after reconnect until the server sends done_ack.
	if r.reports != nil {
		_ = r.reports.Enqueue(TurnReport{
			ThreadID:   t.threadID,
			TurnID:     t.turnID,
			OK:         ok,
			Error:      errMsg,
			UnsentText: unsent,
		})
	}

	if unsent != "" {
		r.emitFrame(emit, DeltaFrame{
			Type:     "delta",
			ThreadID: t.threadID,
			TurnID:   t.turnID,
			Text:     unsent,
		})
	}
	r.emitFrame(emit, DoneFrame{
		Type:     "done",
		ThreadID: t.threadID,
		TurnID:   t.turnID,
		OK:       ok,
		Error:    errMsg,
	})
}

func (t *activeTurn) isSettled() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.settled
}

func composePrompt(text, volatile string) string {
	text = strings.TrimSpace(text)
	volatile = strings.TrimSpace(volatile)
	if volatile == "" {
		return text
	}
	if text == "" {
		return volatile
	}
	return text + "\n\n" + volatile
}

func buildTurnPrompt(basePrompt, agentKind, system, systemHash, savedSessionID, appliedRaw string) string {
	if strings.TrimSpace(system) == "" {
		return basePrompt
	}
	expectedApplied := ""
	if savedSessionID != "" && systemHash != "" {
		expectedApplied = savedSessionID + "\n" + systemHash
	}
	if needsPromptSystemSync(agentKind, savedSessionID, appliedRaw, expectedApplied) {
		return composePromptWithSystemInstructions(basePrompt, system, savedSessionID != "")
	}
	return basePrompt
}

// needsPromptSystemSync reports whether Bot instructions must be synced into
// the turn prompt for this backend/session state.
//
//   - claude: fresh sessions load --append-system-prompt-file natively, but
//     resumed sessions freeze their initial system prompt and ignore subsequent
//     --append-system-prompt-file changes, so we sync once whenever instructions
//     are added or modified mid-thread.
//   - codex / opencode / pi / hermes / muse / droid: their pkg/agent adapters
//     do not pass ExecOptions.SystemPrompt on the CLI (relying on workspace
//     AGENTS.md which Rakazo avoids writing into shared cwd), so we sync once
//     per (sessionID, systemHash).
func needsPromptSystemSync(agentKind, savedSessionID, appliedRaw, expectedApplied string) bool {
	switch strings.ToLower(strings.TrimSpace(agentKind)) {
	case "claude":
		if savedSessionID == "" {
			return false
		}
		return appliedRaw != expectedApplied
	case "codex", "opencode", "pi", "hermes", "muse", "droid":
		if savedSessionID == "" {
			return true
		}
		return appliedRaw != expectedApplied
	default:
		return false
	}
}

func composePromptWithSystemInstructions(prompt, system string, resumed bool) string {
	system = strings.TrimSpace(system)
	if system == "" {
		return prompt
	}
	header := "[Bot Instructions — follow these instructions for this conversation:]"
	if resumed {
		header = "[Updated Bot Instructions — apply these instructions starting now and for all subsequent replies in this conversation:]"
	}
	var b strings.Builder
	b.WriteString(header)
	b.WriteByte('\n')
	b.WriteString(system)
	if trimmed := strings.TrimSpace(prompt); trimmed != "" {
		b.WriteString("\n\n")
		b.WriteString(trimmed)
	}
	return b.String()
}

func composePromptWithImages(prompt string, imagePaths []string) string {
	if len(imagePaths) == 0 {
		return prompt
	}
	var b strings.Builder
	if trimmed := strings.TrimSpace(prompt); trimmed != "" {
		b.WriteString(trimmed)
		b.WriteString("\n\n")
	}
	b.WriteString("[Attached images saved locally — inspect them with your file/image reading tool:]\n")
	for _, p := range imagePaths {
		b.WriteString("- ")
		b.WriteString(p)
		b.WriteByte('\n')
	}
	return strings.TrimRight(b.String(), "\n")
}

func stageTurnImages(sessionDir, turnID string, images []TurnImage) (string, []string, error) {
	if len(images) == 0 {
		return "", nil, nil
	}
	safeTurn := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, strings.TrimSpace(turnID))
	if safeTurn == "" {
		safeTurn = uuid.NewString()
	}
	dir := filepath.Join(sessionDir, "attachments", safeTurn)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", nil, err
	}
	paths := make([]string, 0, len(images))
	for i, img := range images {
		rawData := strings.TrimSpace(img.Data)
		if rawData == "" {
			continue
		}
		if idx := strings.Index(rawData, ";base64,"); strings.HasPrefix(rawData, "data:") && idx >= 0 {
			rawData = rawData[idx+len(";base64,"):]
		}
		decoded, err := base64.StdEncoding.DecodeString(rawData)
		if err != nil {
			decoded, err = base64.RawStdEncoding.DecodeString(rawData)
			if err != nil {
				continue
			}
		}
		if len(decoded) == 0 {
			continue
		}
		ext := imageExtForMime(img.Mime)
		filePath := filepath.Join(dir, fmt.Sprintf("image-%d%s", i+1, ext))
		if err := os.WriteFile(filePath, decoded, 0o600); err != nil {
			return "", nil, err
		}
		paths = append(paths, filePath)
	}
	if len(paths) == 0 {
		_ = os.RemoveAll(dir)
		return "", nil, nil
	}
	return dir, paths, nil
}

func imageExtForMime(mime string) string {
	switch strings.ToLower(strings.TrimSpace(strings.Split(mime, ";")[0])) {
	case "image/png":
		return ".png"
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "image/svg+xml":
		return ".svg"
	default:
		return ".bin"
	}
}

func pruneOldTurnAttachments(attachmentsRoot string, cutoff time.Time) {
	entries, err := os.ReadDir(attachmentsRoot)
	if err != nil {
		return
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(filepath.Join(attachmentsRoot, entry.Name()))
		}
	}
}

func buildTurnMCPConfig(
	cloudMCP map[string]json.RawMessage,
	toolScope []string,
	brokerAddr string,
) (json.RawMessage, []string, error) {
	servers := make(map[string]any)

	var scopeSet map[string]bool
	if len(toolScope) > 0 {
		scopeSet = make(map[string]bool, len(toolScope))
		for _, name := range toolScope {
			scopeSet[name] = true
		}
	}

	for name, raw := range cloudMCP {
		if scopeSet != nil && !scopeSet[name] {
			continue
		}
		var parsed any
		if err := json.Unmarshal(raw, &parsed); err != nil {
			continue
		}
		servers[name] = parsed
	}

	if brokerAddr != "" {
		if selfPath, err := selfexec.Resolve(); err == nil && selfPath != "" {
			servers["rakazo"] = map[string]any{
				"command": selfPath,
				"args":    []string{"--permission-proxy", brokerAddr},
			}
		}
	}

	if len(servers) == 0 {
		return nil, nil, nil
	}
	allowed := make([]string, 0, len(servers))
	for name := range servers {
		allowed = append(allowed, "mcp__"+name)
	}
	sort.Strings(allowed)

	raw, err := json.Marshal(map[string]any{"mcpServers": servers})
	if err != nil {
		return nil, nil, err
	}
	return raw, allowed, nil
}
