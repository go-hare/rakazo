package rakazo

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

var (
	ticketRefSlugRe    = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]{0,9}$`)
	issueBranchNameRe  = regexp.MustCompile(`^issue/[a-z][a-z0-9]{0,15}-[1-9][0-9]{0,9}$`)
	worktreeLockGuard  sync.Mutex
	worktreeRepoLocks  = map[string]*sync.Mutex{}
)

func lockForGitRepo(key string) *sync.Mutex {
	worktreeLockGuard.Lock()
	defer worktreeLockGuard.Unlock()
	m, ok := worktreeRepoLocks[key]
	if !ok {
		m = &sync.Mutex{}
		worktreeRepoLocks[key] = m
	}
	return m
}

func runGit(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return strings.TrimSpace(stdout.String()), nil
}

// ResolveIssueWorktree ensures an isolated Git worktree and branch (`issue/<ref>`)
// exists for the given ticketRef when baseCwd is inside a Git repository with a valid HEAD.
// If baseCwd is not a Git repo or has no commits yet, it returns (baseCwd, "", false, nil)
// so non-git workspaces keep working transparently.
func ResolveIssueWorktree(ctx context.Context, baseCwd string, ticketRef string) (string, string, bool, error) {
	trimmedRef := strings.TrimSpace(ticketRef)
	if trimmedRef == "" || !ticketRefSlugRe.MatchString(trimmedRef) {
		return baseCwd, "", false, nil
	}
	if _, err := exec.LookPath("git"); err != nil {
		return baseCwd, "", false, nil
	}

	repoRoot, err := runGit(ctx, baseCwd, "rev-parse", "--show-toplevel")
	if err != nil || repoRoot == "" {
		return baseCwd, "", false, nil
	}
	// Ensure repository has at least one commit so `git worktree add` can branch from HEAD.
	if _, err := runGit(ctx, repoRoot, "rev-parse", "--verify", "HEAD"); err != nil {
		return baseCwd, "", false, nil
	}

	commonDir, err := runGit(ctx, repoRoot, "rev-parse", "--git-common-dir")
	if err != nil || commonDir == "" {
		commonDir = filepath.Join(repoRoot, ".git")
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repoRoot, commonDir)
	}
	commonDir = filepath.Clean(commonDir)

	// Compute main repo root from commonDir so nested worktrees still place siblings neatly.
	mainRoot := repoRoot
	if filepath.Base(commonDir) == ".git" {
		mainRoot = filepath.Dir(commonDir)
	}

	slug := strings.ToLower(trimmedRef)
	branch := "issue/" + slug
	worktreeRoot := filepath.Join(filepath.Dir(mainRoot), ".rakazo-worktrees", filepath.Base(mainRoot))
	worktreePath := filepath.Join(worktreeRoot, slug)

	// Compute relative subdirectory inside repo so subdirectory cwds stay preserved.
	relSubdir := ""
	realRoot, rootErr := filepath.EvalSymlinks(repoRoot)
	realBase, baseErr := filepath.EvalSymlinks(baseCwd)
	if rootErr == nil && baseErr == nil {
		if rel, relErr := filepath.Rel(realRoot, realBase); relErr == nil && rel != "." && !strings.HasPrefix(rel, "..") {
			relSubdir = rel
		}
	}

	resolveResultDir := func(wtRoot string) string {
		if relSubdir == "" {
			return wtRoot
		}
		candidate := filepath.Join(wtRoot, relSubdir)
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
		return wtRoot
	}

	repoMu := lockForGitRepo(commonDir)
	repoMu.Lock()
	defer repoMu.Unlock()

	// Reuse existing worktree if present and valid.
	if st, statErr := os.Stat(filepath.Join(worktreePath, ".git")); statErr == nil && st != nil {
		return resolveResultDir(worktreePath), branch, true, nil
	}

	if err := os.MkdirAll(worktreeRoot, 0o755); err != nil {
		return baseCwd, "", false, fmt.Errorf("mkdir worktree root: %w", err)
	}

	// Prune stale metadata before creating the worktree.
	_, _ = runGit(ctx, mainRoot, "worktree", "prune")

	// Check if branch already exists (e.g. worktree folder was cleaned but branch remains).
	if _, refErr := runGit(ctx, mainRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); refErr == nil {
		if _, addErr := runGit(ctx, mainRoot, "worktree", "add", worktreePath, branch); addErr != nil {
			return baseCwd, "", false, addErr
		}
		return resolveResultDir(worktreePath), branch, true, nil
	}

	if _, addErr := runGit(ctx, mainRoot, "worktree", "add", "-b", branch, worktreePath, "HEAD"); addErr != nil {
		return baseCwd, "", false, addErr
	}
	return resolveResultDir(worktreePath), branch, true, nil
}

func isManagedWorktreePath(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	cleaned := filepath.Clean(path)
	marker := string(os.PathSeparator) + ".rakazo-worktrees" + string(os.PathSeparator)
	idx := strings.Index(cleaned, marker)
	if idx < 0 {
		return false
	}
	// Require at least <repo>/<slug> after /.rakazo-worktrees/
	rest := strings.Trim(cleaned[idx+len(marker):], string(os.PathSeparator))
	parts := strings.Split(rest, string(os.PathSeparator))
	return len(parts) >= 2 && parts[0] != "" && parts[1] != ""
}

// SummarizeWorktreeChanges inspects git status and diff stat inside an issue worktree
// and returns (changedFileCount, conciseSummary).
func SummarizeWorktreeChanges(ctx context.Context, worktreePath string) (int, string) {
	if strings.TrimSpace(worktreePath) == "" {
		return 0, ""
	}
	if _, err := exec.LookPath("git"); err != nil {
		return 0, ""
	}
	topLevel, err := runGit(ctx, worktreePath, "rev-parse", "--show-toplevel")
	if err != nil || topLevel == "" {
		return 0, ""
	}
	porcelain, err := runGit(ctx, topLevel, "status", "--porcelain")
	if err != nil || porcelain == "" {
		return 0, ""
	}
	lines := strings.Split(porcelain, "\n")
	var nonEmpty []string
	for _, line := range lines {
		if strings.TrimSpace(line) != "" {
			nonEmpty = append(nonEmpty, line)
		}
	}
	if len(nonEmpty) == 0 {
		return 0, ""
	}

	diffStat, _ := runGit(ctx, topLevel, "diff", "--stat", "HEAD")
	summary := strings.TrimSpace(diffStat)
	if summary == "" {
		// Only untracked or staged-only changes without HEAD diff stat: list up to 6 entries.
		limit := len(nonEmpty)
		if limit > 6 {
			limit = 6
		}
		summary = strings.Join(nonEmpty[:limit], "\n")
		if len(nonEmpty) > limit {
			summary += fmt.Sprintf("\n... (+%d more)", len(nonEmpty)-limit)
		}
	}
	if len(summary) > 400 {
		summary = summary[:397] + "..."
	}
	return len(nonEmpty), summary
}

// CleanupIssueWorktree safely removes a Rakazo-managed issue worktree directory
// and deletes its local `issue/<ref>` branch. Refuses paths outside `.rakazo-worktrees`
// and non-issue branch names.
func CleanupIssueWorktree(ctx context.Context, worktreePath string, branch string) error {
	cleanedPath := strings.TrimSpace(worktreePath)
	cleanedBranch := strings.TrimSpace(branch)
	if cleanedPath == "" && cleanedBranch == "" {
		return fmt.Errorf("worktree cleanup requires path or branch")
	}
	if cleanedPath != "" && !isManagedWorktreePath(cleanedPath) {
		return fmt.Errorf("refusing to clean unmanaged worktree path %q", cleanedPath)
	}
	if cleanedBranch != "" && !issueBranchNameRe.MatchString(cleanedBranch) {
		return fmt.Errorf("refusing to delete non-issue branch %q", cleanedBranch)
	}
	if _, err := exec.LookPath("git"); err != nil {
		return fmt.Errorf("git not found in PATH")
	}

	var mainRoot, commonDir, wtTopLevel string
	if cleanedPath != "" {
		cleanedPath = filepath.Clean(cleanedPath)
		if _, statErr := os.Stat(cleanedPath); statErr == nil {
			if top, err := runGit(ctx, cleanedPath, "rev-parse", "--show-toplevel"); err == nil && top != "" {
				wtTopLevel = filepath.Clean(top)
			}
			if wtTopLevel != "" && !isManagedWorktreePath(wtTopLevel) {
				return fmt.Errorf("refusing to clean resolved unmanaged worktree %q", wtTopLevel)
			}
			probeDir := wtTopLevel
			if probeDir == "" {
				probeDir = cleanedPath
			}
			if cd, err := runGit(ctx, probeDir, "rev-parse", "--git-common-dir"); err == nil && cd != "" {
				if !filepath.IsAbs(cd) {
					cd = filepath.Join(probeDir, cd)
				}
				commonDir = filepath.Clean(cd)
				if filepath.Base(commonDir) == ".git" {
					mainRoot = filepath.Dir(commonDir)
				}
			}
		} else {
			// Directory already gone; try deriving sibling main repo from .../.rakazo-worktrees/<repo>/<slug>
			marker := string(os.PathSeparator) + ".rakazo-worktrees" + string(os.PathSeparator)
			if idx := strings.Index(cleanedPath, marker); idx >= 0 {
				parentOfWT := cleanedPath[:idx]
				rest := strings.Trim(cleanedPath[idx+len(marker):], string(os.PathSeparator))
				parts := strings.Split(rest, string(os.PathSeparator))
				if len(parts) >= 2 && parts[0] != "" {
					candidateRepo := filepath.Join(parentOfWT, parts[0])
					if st, err := os.Stat(filepath.Join(candidateRepo, ".git")); err == nil && st != nil {
						mainRoot = candidateRepo
						commonDir = filepath.Join(candidateRepo, ".git")
					}
				}
			}
		}
	}

	if mainRoot == "" {
		// If the worktree path exists on disk and is inside `.rakazo-worktrees` but git metadata is broken,
		// remove the managed directory cleanly; otherwise nothing left to do.
		if cleanedPath != "" && isManagedWorktreePath(cleanedPath) {
			if _, err := os.Stat(cleanedPath); err == nil {
				return os.RemoveAll(cleanedPath)
			}
		}
		return nil
	}

	lockKey := commonDir
	if lockKey == "" {
		lockKey = mainRoot
	}
	repoMu := lockForGitRepo(lockKey)
	repoMu.Lock()
	defer repoMu.Unlock()

	removeTarget := wtTopLevel
	if removeTarget == "" {
		removeTarget = cleanedPath
	}
	if removeTarget != "" && isManagedWorktreePath(removeTarget) {
		if _, err := runGit(ctx, mainRoot, "worktree", "remove", "--force", removeTarget); err != nil {
			// Fallback to removing managed directory directly if git metadata was already detached.
			_ = os.RemoveAll(removeTarget)
		}
	}
	_, _ = runGit(ctx, mainRoot, "worktree", "prune")

	if cleanedBranch != "" {
		if _, refErr := runGit(ctx, mainRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+cleanedBranch); refErr == nil {
			if _, delErr := runGit(ctx, mainRoot, "branch", "-D", cleanedBranch); delErr != nil {
				return delErr
			}
		}
	}
	return nil
}
