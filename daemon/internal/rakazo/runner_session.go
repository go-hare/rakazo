package rakazo

import (
	"context"
	"time"

	"github.com/google/uuid"
)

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
