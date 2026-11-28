package rakazo

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const reportQueueMaxAge = 24 * time.Hour

// TurnReport is the durable on-disk representation of a completed turn waiting
// for server acknowledgement (done_ack) across transient disconnects.
type TurnReport struct {
	ThreadID   string    `json:"threadId"`
	TurnID     string    `json:"turnId"`
	OK         bool      `json:"ok"`
	Error      string    `json:"error,omitempty"`
	UnsentText string    `json:"unsentText,omitempty"`
	CreatedAt  time.Time `json:"createdAt"`
}

// ReportQueue is a file-backed outbox under ~/.rakazo/daemon/reports/.
// One file per turn keeps acknowledgements independent and avoids path traversal.
type ReportQueue struct {
	dir string
	mu  sync.Mutex
}

func NewReportQueue(dir string) *ReportQueue {
	if strings.TrimSpace(dir) == "" {
		dir = filepath.Join(StateDir(), "reports")
	}
	return &ReportQueue{dir: dir}
}

func (q *ReportQueue) filePath(turnID string) string {
	sum := sha256.Sum256([]byte(turnID))
	return filepath.Join(q.dir, hex.EncodeToString(sum[:16])+".json")
}

func (q *ReportQueue) Enqueue(report TurnReport) error {
	if q == nil || report.TurnID == "" {
		return nil
	}
	if report.CreatedAt.IsZero() {
		report.CreatedAt = time.Now().UTC()
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if err := os.MkdirAll(q.dir, 0o700); err != nil {
		return err
	}
	raw, err := json.Marshal(report)
	if err != nil {
		return err
	}
	target := q.filePath(report.TurnID)
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

func (q *ReportQueue) Ack(turnID string) {
	if q == nil || turnID == "" {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	_ = os.Remove(q.filePath(turnID))
}

func (q *ReportQueue) List() []TurnReport {
	if q == nil {
		return nil
	}
	q.mu.Lock()
	defer q.mu.Unlock()

	entries, err := os.ReadDir(q.dir)
	if err != nil {
		return nil
	}
	now := time.Now()
	var reports []TurnReport
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		full := filepath.Join(q.dir, entry.Name())
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		var rep TurnReport
		if err := json.Unmarshal(raw, &rep); err != nil || rep.TurnID == "" {
			_ = os.Remove(full)
			continue
		}
		if !rep.CreatedAt.IsZero() && now.Sub(rep.CreatedAt) > reportQueueMaxAge {
			_ = os.Remove(full)
			continue
		}
		reports = append(reports, rep)
	}
	sort.Slice(reports, func(i, j int) bool {
		return reports[i].CreatedAt.Before(reports[j].CreatedAt)
	})
	return reports
}

func (q *ReportQueue) PendingTurnIDs() []string {
	reports := q.List()
	if len(reports) == 0 {
		return nil
	}
	ids := make([]string, 0, len(reports))
	for _, rep := range reports {
		ids = append(ids, rep.TurnID)
	}
	return ids
}

// Flush replays queued terminal reports over a newly connected WebSocket sink.
// Reports stay on disk until the server acknowledges them with done_ack.
func (q *ReportQueue) Flush(send EmitFunc) int {
	if q == nil || send == nil {
		return 0
	}
	reports := q.List()
	for _, rep := range reports {
		if rep.UnsentText != "" {
			send(DeltaFrame{
				Type:     "delta",
				ThreadID: rep.ThreadID,
				TurnID:   rep.TurnID,
				Text:     rep.UnsentText,
			})
		}
		send(DoneFrame{
			Type:     "done",
			ThreadID: rep.ThreadID,
			TurnID:   rep.TurnID,
			OK:       rep.OK,
			Error:    rep.Error,
		})
	}
	return len(reports)
}
