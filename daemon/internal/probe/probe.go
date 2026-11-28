package probe

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/go-hare/rakazo/daemon/pkg/agent"
)

// AgentEntry describes one locally discovered agent CLI.
type AgentEntry struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Command string `json:"command"`
	Model   string `json:"model,omitempty"`
	Version string `json:"version,omitempty"`
}

var (
	shellResolveTTL   = 30 * time.Minute
	shellResolveMu    sync.Mutex
	shellResolveCache map[string]string
	shellResolveKey   string
	shellResolvedAt   time.Time
)

var defaultAgentCommandNames = append([]string{
	"claude", "codex", "opencode", "codearts", "deveco", "openclaw", "hermes",
	"pi", "cursor-agent", "copilot", "kimi", "reasonix", "dsh", "kiro-cli",
	"codebuddy", "agy", "qodercli", "qoderclicn", "traecli", "grok", "qwen",
	"qwenpaw", "droid", "amp", "mcode", "muse", "devin", "dim", "zeroclaw", "zcode",
}, agent.BuiltinRuntimeCommands()...)

type providerSpec struct {
	id         string
	rakazoEnv  string
	multicaEnv string
	defaultCmd string
	modelEnv   string
	altModel   string
}

var builtinSpecs = []providerSpec{
	{"claude", "RAKAZO_CLAUDE_PATH", "MULTICA_CLAUDE_PATH", "claude", "RAKAZO_CLAUDE_MODEL", "MULTICA_CLAUDE_MODEL"},
	{"codex", "RAKAZO_CODEX_PATH", "MULTICA_CODEX_PATH", "codex", "RAKAZO_CODEX_MODEL", "MULTICA_CODEX_MODEL"},
	{"opencode", "RAKAZO_OPENCODE_PATH", "MULTICA_OPENCODE_PATH", "opencode", "RAKAZO_OPENCODE_MODEL", "MULTICA_OPENCODE_MODEL"},
	{"codearts", "RAKAZO_CODEARTS_PATH", "MULTICA_CODEARTS_PATH", "codearts", "RAKAZO_CODEARTS_MODEL", "MULTICA_CODEARTS_MODEL"},
	{"deveco", "RAKAZO_DEVECO_PATH", "MULTICA_DEVECO_PATH", "deveco", "RAKAZO_DEVECO_MODEL", "MULTICA_DEVECO_MODEL"},
	{"openclaw", "RAKAZO_OPENCLAW_PATH", "MULTICA_OPENCLAW_PATH", "openclaw", "RAKAZO_OPENCLAW_MODEL", "MULTICA_OPENCLAW_MODEL"},
	{"hermes", "RAKAZO_HERMES_PATH", "MULTICA_HERMES_PATH", "hermes", "RAKAZO_HERMES_MODEL", "MULTICA_HERMES_MODEL"},
	{"pi", "RAKAZO_PI_PATH", "MULTICA_PI_PATH", "pi", "RAKAZO_PI_MODEL", "MULTICA_PI_MODEL"},
	{"cursor", "RAKAZO_CURSOR_PATH", "MULTICA_CURSOR_PATH", "cursor-agent", "RAKAZO_CURSOR_MODEL", "MULTICA_CURSOR_MODEL"},
	{"copilot", "RAKAZO_COPILOT_PATH", "MULTICA_COPILOT_PATH", "copilot", "RAKAZO_COPILOT_MODEL", "MULTICA_COPILOT_MODEL"},
	{"kimi", "RAKAZO_KIMI_PATH", "MULTICA_KIMI_PATH", "kimi", "RAKAZO_KIMI_MODEL", "MULTICA_KIMI_MODEL"},
	{"reasonix", "RAKAZO_REASONIX_PATH", "MULTICA_REASONIX_PATH", "reasonix", "RAKAZO_REASONIX_MODEL", "MULTICA_REASONIX_MODEL"},
	{"dsh", "RAKAZO_DSH_PATH", "MULTICA_DSH_PATH", "dsh", "RAKAZO_DSH_MODEL", "MULTICA_DSH_MODEL"},
	{"kiro", "RAKAZO_KIRO_PATH", "MULTICA_KIRO_PATH", "kiro-cli", "RAKAZO_KIRO_MODEL", "MULTICA_KIRO_MODEL"},
	{"codebuddy", "RAKAZO_CODEBUDDY_PATH", "MULTICA_CODEBUDDY_PATH", "codebuddy", "RAKAZO_CODEBUDDY_MODEL", "MULTICA_CODEBUDDY_MODEL"},
	{"antigravity", "RAKAZO_ANTIGRAVITY_PATH", "MULTICA_ANTIGRAVITY_PATH", "agy", "RAKAZO_ANTIGRAVITY_MODEL", "MULTICA_ANTIGRAVITY_MODEL"},
	{"muse", "RAKAZO_MUSE_PATH", "MULTICA_MUSE_PATH", "muse", "RAKAZO_MUSE_MODEL", "MULTICA_MUSE_MODEL"},
	{"devin", "RAKAZO_DEVIN_PATH", "MULTICA_DEVIN_PATH", "devin", "RAKAZO_DEVIN_MODEL", "MULTICA_DEVIN_MODEL"},
	{"qoder", "RAKAZO_QODER_PATH", "MULTICA_QODER_PATH", "qodercli", "RAKAZO_QODER_MODEL", "MULTICA_QODER_MODEL"},
	{"qoderclicn", "RAKAZO_QODERCLICN_PATH", "MULTICA_QODERCLICN_PATH", "qoderclicn", "RAKAZO_QODERCLICN_MODEL", "MULTICA_QODERCLICN_MODEL"},
	{"traecli", "RAKAZO_TRAECLI_PATH", "MULTICA_TRAECLI_PATH", "traecli", "RAKAZO_TRAECLI_MODEL", "MULTICA_TRAECLI_MODEL"},
	{"grok", "RAKAZO_GROK_PATH", "MULTICA_GROK_PATH", "grok", "RAKAZO_GROK_MODEL", "MULTICA_GROK_MODEL"},
	{"qwen", "RAKAZO_QWEN_PATH", "MULTICA_QWEN_PATH", "qwen", "RAKAZO_QWEN_MODEL", "MULTICA_QWEN_MODEL"},
	{"amp", "RAKAZO_AMP_PATH", "MULTICA_AMP_PATH", "amp", "RAKAZO_AMP_MODEL", "MULTICA_AMP_MODEL"},
	{"droid", "RAKAZO_DROID_PATH", "MULTICA_DROID_PATH", "droid", "RAKAZO_DROID_MODEL", "MULTICA_DROID_MODEL"},
	{"qwenpaw", "RAKAZO_QWENPAW_PATH", "MULTICA_QWENPAW_PATH", "qwenpaw", "", ""},
	{"dim", "RAKAZO_DIM_PATH", "MULTICA_DIM_PATH", "dim", "RAKAZO_DIM_MODEL", "MULTICA_DIM_MODEL"},
	{"mcode", "RAKAZO_MCODE_PATH", "MULTICA_MCODE_PATH", "mcode", "", ""},
	{"zeroclaw", "RAKAZO_ZEROCLAW_PATH", "MULTICA_ZEROCLAW_PATH", "zeroclaw", "", ""},
	{"zcode", "RAKAZO_ZCODE_PATH", "MULTICA_ZCODE_PATH", "zcode", "RAKAZO_ZCODE_MODEL", "MULTICA_ZCODE_MODEL"},
}

// Discover discovers all installed built-in agent CLIs on this host using
// env overrides, PATH lookup, login-shell PATH resolution (for GUI-launched
// daemons), and default desktop app bundle locations.
func Discover() map[string]AgentEntry {
	agents := make(map[string]AgentEntry)

	probeOne := func(id, env1, env2, defaultCmd, modelEnv1, modelEnv2 string) (AgentEntry, bool) {
		override := firstEnv(env1, env2)
		cmd := defaultCmd
		if override != "" {
			cmd = override
		}
		model := firstEnv(modelEnv1, modelEnv2)

		if p, err := exec.LookPath(cmd); err == nil {
			return AgentEntry{ID: id, Path: p, Command: cmd, Model: model}, true
		}
		if strings.ContainsAny(cmd, "/\\") {
			return AgentEntry{}, false
		}
		if p, ok := cachedShellResolvedAgents()[cmd]; ok {
			return AgentEntry{ID: id, Path: p, Command: cmd, Model: model}, true
		}
		if override == "" {
			if p, ok := desktopBundleFallback(id); ok {
				return AgentEntry{ID: id, Path: p, Command: cmd, Model: model}, true
			}
		}
		return AgentEntry{}, false
	}

	for _, s := range builtinSpecs {
		if entry, ok := probeOne(s.id, s.rakazoEnv, s.multicaEnv, s.defaultCmd, s.modelEnv, s.altModel); ok {
			agents[s.id] = entry
		}
	}

	for _, desc := range agent.BuiltinRuntimes {
		rakazoPrefix := strings.Replace(desc.EnvPrefix, "MULTICA_", "RAKAZO_", 1)
		if entry, ok := probeOne(
			desc.ID,
			rakazoPrefix+"_PATH",
			desc.EnvPrefix+"_PATH",
			desc.DefaultCommand,
			rakazoPrefix+"_MODEL",
			desc.EnvPrefix+"_MODEL",
		); ok {
			agents[desc.ID] = entry
		}
	}

	if firstEnv("RAKAZO_MUSEAPP_ENDPOINT", "MULTICA_MUSEAPP_ENDPOINT") != "" {
		agents["museapp"] = AgentEntry{
			ID:      "museapp",
			Command: "museapp",
			Model:   firstEnv("RAKAZO_MUSEAPP_MODEL", "MULTICA_MUSEAPP_MODEL"),
		}
	}

	return agents
}

// DiscoverWithVersions discovers installed CLIs and probes their versions concurrently.
func DiscoverWithVersions(ctx context.Context) []AgentEntry {
	found := Discover()
	entries := make([]AgentEntry, 0, len(found))
	var (
		mu sync.Mutex
		wg sync.WaitGroup
	)
	for _, entry := range found {
		wg.Add(1)
		go func(e AgentEntry) {
			defer wg.Done()
			if e.Path != "" {
				vCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				defer cancel()
				if ver, err := agent.DetectVersion(vCtx, agent.Command{Path: e.Path}); err == nil {
					e.Version = strings.TrimSpace(ver)
				}
			}
			mu.Lock()
			entries = append(entries, e)
			mu.Unlock()
		}(entry)
	}
	wg.Wait()
	sort.Slice(entries, func(i, j int) bool { return entries[i].ID < entries[j].ID })
	return entries
}

// ResolveExecutable resolves the executable path for a specific agent ID.
func ResolveExecutable(agentID string) (string, bool) {
	found := Discover()
	if entry, ok := found[agentID]; ok {
		return entry.Path, true
	}
	return "", false
}

func firstEnv(keys ...string) string {
	for _, k := range keys {
		if k == "" {
			continue
		}
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func desktopBundleFallback(id string) (string, bool) {
	home, _ := os.UserHomeDir()
	var candidates []string
	switch id {
	case "codex":
		if runtime.GOOS == "darwin" {
			candidates = []string{
				"/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
				"/Applications/ChatGPT.app/Contents/Resources/codex",
				"/Applications/Codex.app/Contents/Resources/codex",
			}
			if home != "" {
				candidates = append(candidates,
					filepath.Join(home, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
					filepath.Join(home, "Applications/ChatGPT.app/Contents/Resources/codex"),
					filepath.Join(home, "Applications/Codex.app/Contents/Resources/codex"),
				)
			}
		}
	case "codearts":
		if home != "" {
			candidates = []string{
				filepath.Join(home, ".codeartsdoer", "installers", "codearts.cmd"),
				filepath.Join(home, ".codeartsdoer", "installers", "codearts"),
			}
		}
	case "zcode":
		switch runtime.GOOS {
		case "linux":
			candidates = []string{"/opt/ZCode/zcode"}
		case "darwin":
			const bundle = "ZCode.app/Contents/Resources/glm/zcode.cjs"
			candidates = []string{filepath.Join("/Applications", bundle)}
			if home != "" {
				candidates = append(candidates, filepath.Join(home, "Applications", bundle))
			}
		}
	case "dsh":
		if runtime.GOOS == "darwin" {
			const bundle = "DSH Desktop.app/Contents/Resources/app.asar.unpacked/node_modules/@deepseek-ai/dsh/lib/bin.js"
			candidates = []string{filepath.Join("/Applications", bundle)}
			if home != "" {
				candidates = append(candidates, filepath.Join(home, "Applications", bundle))
			}
		}
	}
	for _, c := range candidates {
		if executableCandidate(c) {
			return c, true
		}
	}
	return "", false
}

func executableCandidate(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		_, err := exec.LookPath(path)
		return err == nil
	}
	return info.Mode().Perm()&0o111 != 0
}

func cachedShellResolvedAgents() map[string]string {
	shellResolveMu.Lock()
	defer shellResolveMu.Unlock()
	key := strings.Join([]string{os.Getenv("PATH"), os.Getenv("SHELL"), os.Getenv("HOME")}, "\x00")
	if shellResolveCache != nil && shellResolveKey == key && time.Since(shellResolvedAt) < shellResolveTTL {
		return shellResolveCache
	}
	resolved := resolveAgentsViaLoginShell(defaultAgentCommandNames)
	if resolved == nil {
		resolved = map[string]string{}
	}
	shellResolveCache = resolved
	shellResolveKey = key
	shellResolvedAt = time.Now()
	return shellResolveCache
}

var supportedLoginShells = map[string]struct{}{
	"bash": {},
	"zsh":  {},
	"sh":   {},
	"dash": {},
	"ksh":  {},
}

func resolveAgentsViaLoginShell(names []string) map[string]string {
	out := map[string]string{}
	if len(names) == 0 || runtime.GOOS == "windows" {
		return out
	}
	shell := strings.TrimSpace(os.Getenv("SHELL"))
	if shell == "" {
		return out
	}
	if _, ok := supportedLoginShells[filepath.Base(shell)]; !ok {
		return out
	}
	safe := make([]string, 0, len(names))
	for _, n := range names {
		if isSafeCommandName(n) {
			safe = append(safe, n)
		}
	}
	if len(safe) == 0 {
		return out
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var b strings.Builder
	b.WriteString("for n in")
	for _, n := range safe {
		b.WriteByte(' ')
		b.WriteString(n)
	}
	b.WriteString("; do\n")
	b.WriteString("  unalias \"$n\" 2>/dev/null\n")
	b.WriteString("  unset -f \"$n\" 2>/dev/null\n")
	b.WriteString("  p=$(command -v \"$n\" 2>/dev/null) || continue\n")
	b.WriteString("  case \"$p\" in /*) ;; *) continue ;; esac\n")
	b.WriteString("  d=$(dirname \"$p\") && f=$(basename \"$p\") && c=$(cd \"$d\" 2>/dev/null && pwd -P) || continue\n")
	b.WriteString("  printf '%s\\t%s/%s\\n' \"$n\" \"$c\" \"$f\"\n")
	b.WriteString("done\n")

	cmd := exec.CommandContext(ctx, shell, "-ilc", b.String())
	cmd.WaitDelay = 2 * time.Second
	raw, err := cmd.Output()
	if err != nil {
		return out
	}
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		parts := strings.SplitN(line, "\t", 2)
		if len(parts) != 2 {
			continue
		}
		name, p := parts[0], strings.TrimSpace(parts[1])
		if !filepath.IsAbs(p) {
			continue
		}
		if _, err := exec.LookPath(p); err != nil {
			continue
		}
		out[name] = p
	}
	return out
}

func isSafeCommandName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}
