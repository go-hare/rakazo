package rakazo

import (
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// DaemonConfig holds the machine's cloud connection credentials.
type DaemonConfig struct {
	Server string `json:"server"`
	Token  string `json:"token"`
	Name   string `json:"name"`
}

func ReadConfig() (*DaemonConfig, error) {
	data, err := os.ReadFile(ConfigFile())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var cfg DaemonConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, err
	}
	if cfg.Server == "" || cfg.Token == "" || cfg.Name == "" {
		return nil, nil
	}
	return &cfg, nil
}

func WriteConfig(cfg DaemonConfig) error {
	if err := os.MkdirAll(StateDir(), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := ConfigFile() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, ConfigFile())
}

// ReadStdinConfig parses a single JSON DaemonConfig from stdin (used by
// Desktop --foreground --config-stdin).
func ReadStdinConfig(r io.Reader) (*DaemonConfig, error) {
	raw, err := io.ReadAll(io.LimitReader(r, 64*1024))
	if err != nil {
		return nil, err
	}
	var cfg DaemonConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, errors.New("invalid stdin config JSON")
	}
	cfg.Server = strings.TrimSpace(cfg.Server)
	cfg.Token = strings.TrimSpace(cfg.Token)
	cfg.Name = strings.TrimSpace(cfg.Name)
	if cfg.Server == "" || cfg.Token == "" || cfg.Name == "" {
		return nil, errors.New("stdin config missing server/token/name")
	}
	u, err := url.Parse(cfg.Server)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return nil, errors.New("stdin config server URL invalid")
	}
	cfg.Server = u.Scheme + "://" + u.Host
	return &cfg, nil
}

func ensureParentDir(path string) error {
	return os.MkdirAll(filepath.Dir(path), 0o700)
}
