package rakazo

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// prepareSessionCodexHome creates or updates an isolated per-session CODEX_HOME
// under sessionDir/codex_home so each (bot, codex, thread) keeps its own
// sessions/ history and daemon-managed config.toml [mcp_servers.*] block
// without mutating the user's shared ~/.codex directory or colliding across
// bots sharing the same working directory.
func prepareSessionCodexHome(sessionDir string) (string, error) {
	codexHome := filepath.Join(sessionDir, "codex_home")
	if err := os.MkdirAll(filepath.Join(codexHome, "sessions"), 0o700); err != nil {
		return "", fmt.Errorf("create codex_home: %w", err)
	}

	sharedHome := resolveSharedCodexHome()
	if sharedHome == "" || sharedHome == codexHome {
		return codexHome, nil
	}

	// Share auth.json via symlink (falling back to copy on platforms where
	// symlinks are restricted) so token refreshes stay in sync with ~/.codex.
	authSrc := filepath.Join(sharedHome, "auth.json")
	authDst := filepath.Join(codexHome, "auth.json")
	if _, err := os.Stat(authSrc); err == nil {
		if err := linkOrCopyFile(authSrc, authDst); err != nil {
			return "", fmt.Errorf("sync codex auth.json: %w", err)
		}
	}

	// Copy config files so pkg/agent's ensureCodexMcpConfig can safely rewrite
	// [mcp_servers.*] in this session's config.toml without touching ~/.codex.
	for _, name := range []string{"config.json", "config.toml", "instructions.md"} {
		src := filepath.Join(sharedHome, name)
		dst := filepath.Join(codexHome, name)
		if _, err := os.Stat(src); err != nil {
			continue
		}
		if err := copyFileAtomic(src, dst); err != nil {
			return "", fmt.Errorf("copy codex %s: %w", name, err)
		}
	}

	// Seed optional models_cache.json only when not yet present locally.
	cacheSrc := filepath.Join(sharedHome, "models_cache.json")
	cacheDst := filepath.Join(codexHome, "models_cache.json")
	if _, err := os.Stat(cacheDst); os.IsNotExist(err) {
		if _, err := os.Stat(cacheSrc); err == nil {
			_ = copyFileAtomic(cacheSrc, cacheDst)
		}
	}

	// Strip [[skills.config]] entries without a path (written by Codex Desktop)
	// which the Codex CLI TOML parser rejects.
	if err := stripCodexDesktopSkillConfigs(filepath.Join(codexHome, "config.toml")); err != nil {
		return "", fmt.Errorf("sanitize codex config.toml: %w", err)
	}

	// Copy any relative files referenced by config.toml (model_instructions_file,
	// experimental_instructions_file, model_catalog_json) so Codex resolves them
	// inside the isolated CODEX_HOME.
	if err := syncCodexReferencedFiles(codexHome, sharedHome); err != nil {
		return "", fmt.Errorf("sync codex config references: %w", err)
	}

	return codexHome, nil
}

func resolveSharedCodexHome() string {
	if env := strings.TrimSpace(os.Getenv("CODEX_HOME")); env != "" {
		return env
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return filepath.Join(home, ".codex")
}

func linkOrCopyFile(src, dst string) error {
	if target, err := os.Readlink(dst); err == nil && target == src {
		return nil
	}
	_ = os.Remove(dst)
	if err := os.Symlink(src, dst); err == nil {
		return nil
	}
	return copyFileAtomic(src, dst)
}

func copyFileAtomic(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	info, err := in.Stat()
	if err != nil {
		return err
	}
	mode := info.Mode().Perm()
	if mode == 0 {
		mode = 0o600
	}

	tmp, err := os.CreateTemp(filepath.Dir(dst), ".codex-sync-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := io.Copy(tmp, in); err != nil {
		tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// stripCodexDesktopSkillConfigs removes [[skills.config]] blocks from a copied
// config.toml so plugin-backed entries without a `path` field do not cause
// codex CLI startup failures.
func stripCodexDesktopSkillConfigs(configPath string) error {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	lines := strings.Split(string(raw), "\n")
	out := make([]string, 0, len(lines))
	skipping := false
	modified := false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "[") {
			if trimmed == "[[skills.config]]" {
				skipping = true
				modified = true
				continue
			}
			skipping = false
		}
		if skipping {
			continue
		}
		out = append(out, line)
	}
	if !modified {
		return nil
	}
	return os.WriteFile(configPath, []byte(strings.Join(out, "\n")), 0o600)
}

var codexReferencedFileKeys = map[string]bool{
	"model_catalog_json":             true,
	"model_instructions_file":        true,
	"experimental_instructions_file": true,
}

func syncCodexReferencedFiles(codexHome, sharedHome string) error {
	raw, err := os.ReadFile(filepath.Join(codexHome, "config.toml"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}

	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "[") {
			continue
		}
		eq := strings.IndexByte(trimmed, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:eq])
		if !codexReferencedFileKeys[key] {
			continue
		}
		val, ok := parseTOMLStringValue(strings.TrimSpace(trimmed[eq+1:]))
		if !ok {
			continue
		}
		ref := strings.TrimSpace(val)
		if ref == "" || filepath.IsAbs(ref) || strings.HasPrefix(ref, "~") {
			continue
		}
		cleanRef := filepath.Clean(ref)
		if !filepath.IsLocal(cleanRef) {
			continue
		}
		src := filepath.Join(sharedHome, cleanRef)
		info, err := os.Stat(src)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		dst := filepath.Join(codexHome, cleanRef)
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return err
		}
		if err := copyFileAtomic(src, dst); err != nil {
			return err
		}
	}
	return nil
}

func parseTOMLStringValue(raw string) (string, bool) {
	if len(raw) < 2 {
		return "", false
	}
	if raw[0] == '\'' {
		end := strings.IndexByte(raw[1:], '\'')
		if end < 0 {
			return "", false
		}
		return raw[1 : 1+end], true
	}
	if raw[0] == '"' {
		escaped := false
		for i := 1; i < len(raw); i++ {
			if escaped {
				escaped = false
				continue
			}
			if raw[i] == '\\' {
				escaped = true
				continue
			}
			if raw[i] == '"' {
				s, err := strconv.Unquote(raw[:i+1])
				if err != nil {
					return "", false
				}
				return s, true
			}
		}
	}
	return "", false
}
