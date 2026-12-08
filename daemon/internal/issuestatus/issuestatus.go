// Package issuestatus defines the canonical issue status keys and lifecycle
// categories shared by the daemon's runtime prompt and GC logic.
package issuestatus

const (
	Backlog    = "backlog"
	Todo       = "todo"
	InProgress = "in_progress"
	InReview   = "in_review"
	Done       = "done"
	Blocked    = "blocked"
	Cancelled  = "cancelled"
)

const (
	CategoryUnstarted = "unstarted"
	CategoryStarted   = "started"
	CategoryDone      = "done"
	CategoryClosed    = "closed"
)

var canonicalOrder = []string{
	Backlog,
	Todo,
	InProgress,
	InReview,
	Blocked,
	Done,
	Cancelled,
}

var canonicalRank = func() map[string]int {
	m := make(map[string]int, len(canonicalOrder))
	for i, key := range canonicalOrder {
		m[key] = i
	}
	return m
}()

var categoryOrder = []string{
	CategoryUnstarted,
	CategoryStarted,
	CategoryDone,
	CategoryClosed,
}

var categoryRank = func() map[string]int {
	m := make(map[string]int, len(categoryOrder))
	for i, key := range categoryOrder {
		m[key] = i
	}
	return m
}()

func Canonical() []string {
	out := make([]string, len(canonicalOrder))
	copy(out, canonicalOrder)
	return out
}

func IsBuiltIn(key string) bool {
	_, ok := canonicalRank[key]
	return ok
}

func Categories() []string {
	out := make([]string, len(categoryOrder))
	copy(out, categoryOrder)
	return out
}

func IsCategory(value string) bool {
	_, ok := categoryRank[value]
	return ok
}

func CategoryForBehavior(behavior string) (string, bool) {
	switch behavior {
	case Backlog, Todo:
		return CategoryUnstarted, true
	case InProgress, InReview, Blocked:
		return CategoryStarted, true
	case Done:
		return CategoryDone, true
	case Cancelled:
		return CategoryClosed, true
	default:
		return "", false
	}
}

func BehaviorsForCategory(category string) []string {
	switch category {
	case CategoryUnstarted:
		return []string{Backlog, Todo}
	case CategoryStarted:
		return []string{InProgress, InReview, Blocked}
	case CategoryDone:
		return []string{Done}
	case CategoryClosed:
		return []string{Cancelled}
	default:
		return nil
	}
}

func ParseCategory(value string) (string, bool) {
	if IsCategory(value) {
		return value, true
	}
	switch value {
	case "completed":
		return CategoryDone, true
	case "canceled":
		return CategoryClosed, true
	default:
		return CategoryForBehavior(value)
	}
}
