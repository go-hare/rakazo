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
	ticketRefSlugRe   = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]{0,9}$`)
	worktreeLockGuard sync.Mutex
	worktreeRepoLocks = map[string]*sync.Mutex{}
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
