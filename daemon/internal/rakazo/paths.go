package rakazo

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
)

// StateDir returns the local daemon state directory (never synced to cloud).
func StateDir() string {
	if v := os.Getenv("RAKAZO_DAEMON_HOME"); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", ".rakazo", "daemon")
	}
	return filepath.Join(home, ".rakazo", "daemon")
}

func ConfigFile() string   { return filepath.Join(StateDir(), "config.json") }
func SessionsFile() string { return filepath.Join(StateDir(), "sessions.json") }
func PIDFile() string      { return filepath.Join(StateDir(), "daemon.pid") }
func LogFile() string      { return filepath.Join(StateDir(), "daemon.log") }

// SessionStateDir returns a deterministic per-session directory under the
// daemon's own state tree (outside any shared user working directory).
// Two bots sharing one cwd get separate session directories here for
// per-session system prompt files, settings files, etc.
func SessionStateDir(key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(StateDir(), "sessions", hex.EncodeToString(sum[:16]))
}
