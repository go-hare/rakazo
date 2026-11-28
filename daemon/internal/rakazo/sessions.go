package rakazo

import (
	"encoding/json"
	"errors"
	"os"
	"sync"
)

// SessionKey isolates sessions per (botId, agent, threadId).
//
// Directories (cwd) are shared across bots on the same machine, so two bots
// pinned to the same directory (even participating in the same group threadId)
// MUST have distinct session keys and never share a resume pointer.
func SessionKey(botID, agentKind, threadID string) string {
	if botID == "" {
		return agentKind + ":" + threadID
	}
	return botID + ":" + agentKind + ":" + threadID
}

// LegacySessionKey matches the old Bun daemon key format for smooth migration.
func LegacySessionKey(agentKind, threadID string) string {
	return agentKind + ":" + threadID
}

// SessionStore persists local agent CLI session IDs on disk.
type SessionStore struct {
	path string
	mu   sync.Mutex
	data map[string]string
}

func NewSessionStore(path string) *SessionStore {
	if path == "" {
		path = SessionsFile()
	}
	s := &SessionStore{
		path: path,
		data: make(map[string]string),
	}
	s.loadLocked()
	return s
}

func (s *SessionStore) loadLocked() {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return
		}
		return
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		return
	}
	for k, v := range m {
		if v != "" {
			s.data[k] = v
		}
	}
}

func (s *SessionStore) saveLocked() error {
	if err := ensureParentDir(s.path); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// Lookup returns the saved session ID for (botID, agentKind, threadID).
// Falls back to legacy agentKind:threadID only if botID-scoped entry doesn't exist
// and botID is empty (never cross-contaminates two bots on the same thread).
func (s *SessionStore) Lookup(botID, agentKind, threadID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id := s.data[SessionKey(botID, agentKind, threadID)]; id != "" {
		return id
	}
	if botID == "" {
		return s.data[LegacySessionKey(agentKind, threadID)]
	}
	return ""
}

func (s *SessionStore) Remember(botID, agentKind, threadID, sessionID string) error {
	if sessionID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := SessionKey(botID, agentKind, threadID)
	if s.data[key] == sessionID {
		return nil
	}
	s.data[key] = sessionID
	return s.saveLocked()
}

func (s *SessionStore) Forget(botID, agentKind, threadID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := SessionKey(botID, agentKind, threadID)
	if _, ok := s.data[key]; !ok {
		return nil
	}
	delete(s.data, key)
	return s.saveLocked()
}
