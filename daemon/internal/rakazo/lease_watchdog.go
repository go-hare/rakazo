package rakazo

import (
	"sync"
	"time"
)

// LeaseWatchdog triggers onExpire if no lease_heartbeat arrives within timeout.
type LeaseWatchdog struct {
	mu       sync.Mutex
	timeout  time.Duration
	onExpire func()
	timer    *time.Timer
	expired  bool
	closed   bool
}

func NewLeaseWatchdog(timeout time.Duration, onExpire func()) *LeaseWatchdog {
	w := &LeaseWatchdog{
		timeout:  timeout,
		onExpire: onExpire,
	}
	w.resetLocked()
	return w
}

func (w *LeaseWatchdog) resetLocked() {
	if w.timer != nil {
		w.timer.Stop()
	}
	w.timer = time.AfterFunc(w.timeout, func() {
		w.mu.Lock()
		if w.closed || w.expired {
			w.mu.Unlock()
			return
		}
		w.expired = true
		fn := w.onExpire
		w.mu.Unlock()
		if fn != nil {
			fn()
		}
	})
}

func (w *LeaseWatchdog) ReceiveHeartbeat() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.expired {
		return
	}
	w.resetLocked()
}

func (w *LeaseWatchdog) CanReceive() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return !w.closed && !w.expired
}

func (w *LeaseWatchdog) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
}
