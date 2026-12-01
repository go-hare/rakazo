package rakazo

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/go-hare/rakazo/daemon/internal/probe"
	"github.com/go-hare/rakazo/daemon/pkg/agent"
)

const ProtocolVersion = 2

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type TurnImage struct {
	Mime string `json:"mime"`
	Data string `json:"data"`
}

type TurnSkill struct {
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	Content     string            `json:"content"`
	Files       map[string]string `json:"files,omitempty"`
}

// CloudFrame is the union envelope received from Rakazo API over /api/machines/connect.
type CloudFrame struct {
	Type            string                     `json:"type"`
	CommandID       string                     `json:"commandId,omitempty"`
	BotID           string                     `json:"botId,omitempty"`
	ThreadID        string                     `json:"threadId,omitempty"`
	TurnID          string                     `json:"turnId,omitempty"`
	RequestID       string                     `json:"requestId,omitempty"`
	Text            string                     `json:"text,omitempty"`
	Cwd             string                     `json:"cwd,omitempty"`
	RepoURL         string                     `json:"repoUrl,omitempty"`
	Agent           string                     `json:"agent,omitempty"`
	Permission      string                     `json:"permission,omitempty"`
	Model           string                     `json:"model,omitempty"`
	Effort          string                     `json:"effort,omitempty"`
	TicketRef         string                     `json:"ticketRef,omitempty"`
	Branch            string                     `json:"branch,omitempty"`
	Path              string                     `json:"path,omitempty"`
	Action            string                     `json:"action,omitempty"`
	CommitMessage     string                     `json:"commitMessage,omitempty"`
	CleanupAfterMerge bool                       `json:"cleanupAfterMerge,omitempty"`
	System            string                     `json:"system,omitempty"`
	Volatile        string                     `json:"volatile,omitempty"`
	Images          []TurnImage                `json:"images,omitempty"`
	Skills          []TurnSkill                `json:"skills,omitempty"`
	Tools           []string                   `json:"tools,omitempty"`
	DisallowedTools []string                   `json:"disallowedTools,omitempty"`
	Settings        map[string]any             `json:"settings,omitempty"`
	Env             map[string]string          `json:"env,omitempty"`
	OpenCodeConfig  map[string]any             `json:"openCodeConfig,omitempty"`
	MCP             map[string]json.RawMessage `json:"mcp,omitempty"`
	ToolScope       []string                   `json:"toolScope,omitempty"`
	AddDirs         []string                   `json:"addDirs,omitempty"`
	Behavior        string                     `json:"behavior,omitempty"`
	Message         string                     `json:"message,omitempty"`
	OK              *bool                      `json:"ok,omitempty"`
}

func IsSupportedAgent(kind string) bool {
	return agent.IsSupportedType(kind) || agent.IsBuiltinRuntime(kind)
}

func ValidPermission(p string) bool {
	switch p {
	case "", "default", "acceptEdits", "auto", "bypassPermissions", "plan":
		return true
	default:
		return false
	}
}

func ParseCloudFrame(raw []byte) (*CloudFrame, bool) {
	var f CloudFrame
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, false
	}
	if f.CommandID != "" && !uuidPattern.MatchString(f.CommandID) {
		return nil, false
	}
	switch f.Type {
	case "lease_heartbeat":
		return &f, true
	case "probe":
		return &f, true
	case "turn":
		if f.Agent == "" {
			f.Agent = "claude"
		}
		if f.Permission == "" {
			f.Permission = "default"
		}
		if !IsSupportedAgent(f.Agent) || !ValidPermission(f.Permission) {
			return nil, false
		}
		if f.BotID == "" || f.ThreadID == "" || f.TurnID == "" || f.Cwd == "" {
			return nil, false
		}
		return &f, true
	case "cancel":
		if f.ThreadID == "" || f.TurnID == "" {
			return nil, false
		}
		return &f, true
	case "steer":
		if f.ThreadID == "" || f.TurnID == "" || strings.TrimSpace(f.Text) == "" {
			return nil, false
		}
		return &f, true
	case "answer":
		if f.ThreadID == "" || f.TurnID == "" || f.RequestID == "" {
			return nil, false
		}
		if f.Behavior != "allow" && f.Behavior != "deny" && f.Behavior != "answer" {
			return nil, false
		}
		return &f, true
	case "team_result":
		if f.ThreadID == "" || f.TurnID == "" || f.RequestID == "" || f.OK == nil {
			return nil, false
		}
		return &f, true
	case "done_ack":
		if f.TurnID == "" {
			return nil, false
		}
		return &f, true
	case "worktree_cleanup":
		if strings.TrimSpace(f.Path) == "" && strings.TrimSpace(f.Branch) == "" {
			return nil, false
		}
		return &f, true
	case "worktree_action":
		if strings.TrimSpace(f.RequestID) == "" {
			return nil, false
		}
		if f.Action != "diff" && f.Action != "merge" {
			return nil, false
		}
		if strings.TrimSpace(f.Path) == "" && strings.TrimSpace(f.Branch) == "" {
			return nil, false
		}
		return &f, true
	default:
		return nil, false
	}
}

// DaemonFrame types sent from local daemon to cloud.

type HelloFrame struct {
	Type            string             `json:"type"`
	Name            string             `json:"name"`
	Cwd             string             `json:"cwd,omitempty"`
	ProtocolVersion int                `json:"protocolVersion"`
	Agents          []probe.AgentEntry `json:"agents,omitempty"`
	ActiveTurnIDs   []string           `json:"activeTurnIds,omitempty"`
}

type AgentsFrame struct {
	Type   string             `json:"type"`
	Agents []probe.AgentEntry `json:"agents"`
}

type CommandAckFrame struct {
	Type      string `json:"type"` // "command_ack" | "command_rejected"
	CommandID string `json:"commandId"`
}

type DeltaFrame struct {
	Type     string `json:"type"`
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	Text     string `json:"text"`
	Kind     string `json:"kind,omitempty"` // "" | "reasoning"
}

type ToolFrame struct {
	Type     string `json:"type"`
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	ItemID   string `json:"itemId"`
	Title    string `json:"title"`
	Phase    string `json:"phase"` // "started" | "completed"
	OK       *bool  `json:"ok,omitempty"`
}

type ImageFrame struct {
	Type     string `json:"type"`
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	Mime     string `json:"mime"`
	Data     string `json:"data"`
}

type UsageFrame struct {
	Type     string `json:"type"`
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	Input    int64  `json:"input"`
	Output   int64  `json:"output"`
}

type WorktreeFrame struct {
	Type         string `json:"type"`
	ThreadID     string `json:"threadId"`
	TurnID       string `json:"turnId"`
	Branch       string `json:"branch"`
	Path         string `json:"path,omitempty"`
	ChangedFiles int    `json:"changedFiles"`
	Summary      string `json:"summary,omitempty"`
}

type WorktreeActionResultFrame struct {
	Type         string `json:"type"`
	RequestID    string `json:"requestId"`
	Action       string `json:"action"`
	OK           bool   `json:"ok"`
	Error        string `json:"error,omitempty"`
	Status       string `json:"status,omitempty"`
	Diff         string `json:"diff,omitempty"`
	TargetBranch string `json:"targetBranch,omitempty"`
	CommitSHA    string `json:"commitSha,omitempty"`
	CleanedUp    bool   `json:"cleanedUp,omitempty"`
}

type AskFrame struct {
	Type      string   `json:"type"`
	ThreadID  string   `json:"threadId"`
	TurnID    string   `json:"turnId"`
	RequestID string   `json:"requestId"`
	Kind      string   `json:"kind"` // "permission" | "question"
	Tool      string   `json:"tool"`
	Summary   string   `json:"summary"`
	Choices   []string `json:"choices,omitempty"`
	Command   string   `json:"command,omitempty"`
	Cwd       string   `json:"cwd,omitempty"`
}

type PresentationFrame struct {
	Type         string         `json:"type"`
	ThreadID     string         `json:"threadId"`
	TurnID       string         `json:"turnId"`
	ItemID       string         `json:"itemId"`
	Presentation map[string]any `json:"presentation"`
}

type TeamFrame struct {
	Type      string         `json:"type"`
	ThreadID  string         `json:"threadId"`
	TurnID    string         `json:"turnId"`
	RequestID string         `json:"requestId"`
	Tool      string         `json:"tool"`
	Input     map[string]any `json:"input"`
}

type DoneFrame struct {
	Type     string `json:"type"`
	ThreadID string `json:"threadId"`
	TurnID   string `json:"turnId"`
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
}
