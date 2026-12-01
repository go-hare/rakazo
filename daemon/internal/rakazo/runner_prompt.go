package rakazo

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/go-hare/rakazo/daemon/internal/selfexec"
)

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
