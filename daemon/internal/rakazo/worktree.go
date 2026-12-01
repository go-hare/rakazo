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
	scpGitURLRe        = regexp.MustCompile(`^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/~-]+$`)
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

const maxWorktreeDiffBytes = 64 * 1024

// GetWorktreeDiff returns the short status and unified diff (bounded to 64KB)
// for a Rakazo-managed issue worktree.
func GetWorktreeDiff(ctx context.Context, worktreePath string) (string, string, error) {
	cleanedPath := filepath.Clean(strings.TrimSpace(worktreePath))
	if !isManagedWorktreePath(cleanedPath) {
		return "", "", fmt.Errorf("refusing to inspect unmanaged worktree path %q", cleanedPath)
	}
	if _, err := exec.LookPath("git"); err != nil {
		return "", "", fmt.Errorf("git not found in PATH")
	}
	topLevel, err := runGit(ctx, cleanedPath, "rev-parse", "--show-toplevel")
	if err != nil || topLevel == "" {
		return "", "", fmt.Errorf("worktree directory is unavailable: %w", err)
	}
	if !isManagedWorktreePath(topLevel) {
		return "", "", fmt.Errorf("refusing to inspect resolved unmanaged worktree %q", topLevel)
	}
	statusOut, err := runGit(ctx, topLevel, "status", "--short")
	if err != nil {
		return "", "", err
	}
	diffOut, _ := runGit(ctx, topLevel, "diff", "HEAD")
	if len(diffOut) > maxWorktreeDiffBytes {
		diffOut = diffOut[:maxWorktreeDiffBytes] + "\n... (diff truncated at 64KB)"
	}
	return statusOut, diffOut, nil
}

// MergeIssueWorktree commits any dirty changes in the isolated issue worktree
// (when commitMessage is non-empty or defaults to a safe commit message),
// merges `issue/<ref>` into the main repository's current branch, and optionally
// cleans up the worktree and branch afterwards.
func MergeIssueWorktree(
	ctx context.Context,
	worktreePath string,
	branch string,
	commitMessage string,
	cleanupAfterMerge bool,
) (targetBranch string, commitSHA string, cleanedUp bool, err error) {
	cleanedPath := filepath.Clean(strings.TrimSpace(worktreePath))
	cleanedBranch := strings.TrimSpace(branch)
	if !isManagedWorktreePath(cleanedPath) {
		return "", "", false, fmt.Errorf("refusing to merge unmanaged worktree path %q", cleanedPath)
	}
	if !issueBranchNameRe.MatchString(cleanedBranch) {
		return "", "", false, fmt.Errorf("refusing to merge non-issue branch %q", cleanedBranch)
	}
	if _, err := exec.LookPath("git"); err != nil {
		return "", "", false, fmt.Errorf("git not found in PATH")
	}

	wtTopLevel, err := runGit(ctx, cleanedPath, "rev-parse", "--show-toplevel")
	if err != nil || wtTopLevel == "" || !isManagedWorktreePath(wtTopLevel) {
		return "", "", false, fmt.Errorf("worktree directory is unavailable or unmanaged")
	}
	commonDir, err := runGit(ctx, wtTopLevel, "rev-parse", "--git-common-dir")
	if err != nil || commonDir == "" {
		return "", "", false, fmt.Errorf("failed to resolve main git repository: %w", err)
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(wtTopLevel, commonDir)
	}
	commonDir = filepath.Clean(commonDir)
	if filepath.Base(commonDir) != ".git" {
		return "", "", false, fmt.Errorf("cannot locate main repository root from %q", commonDir)
	}
	mainRoot := filepath.Dir(commonDir)

	repoMu := lockForGitRepo(commonDir)
	repoMu.Lock()
	defer repoMu.Unlock()

	// Ensure main repository is on a named branch and has a clean working tree.
	targetBranch, err = runGit(ctx, mainRoot, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil || targetBranch == "" || targetBranch == "HEAD" {
		return "", "", false, fmt.Errorf("主仓库当前处于 detached HEAD 状态，无法自动合并")
	}
	if targetBranch == cleanedBranch {
		return "", "", false, fmt.Errorf("主仓库当前就在 %s 分支上", cleanedBranch)
	}
	mainStatus, err := runGit(ctx, mainRoot, "status", "--porcelain")
	if err != nil {
		return "", "", false, err
	}
	if strings.TrimSpace(mainStatus) != "" {
		return "", "", false, fmt.Errorf("主分支 %s 工作区存在未提交改动，请先提交或暂存后再合并", targetBranch)
	}

	// Stage and commit any pending work inside the issue worktree before merging.
	wtStatus, err := runGit(ctx, wtTopLevel, "status", "--porcelain")
	if err != nil {
		return "", "", false, err
	}
	if strings.TrimSpace(wtStatus) != "" {
		if _, err := runGit(ctx, wtTopLevel, "add", "-A"); err != nil {
			return "", "", false, err
		}
		msg := strings.TrimSpace(commitMessage)
		if msg == "" {
			msg = fmt.Sprintf("chore(%s): apply issue worktree changes", strings.TrimPrefix(cleanedBranch, "issue/"))
		}
		// Provide fallback author identity via -c flags only if not configured globally.
		if _, err := runGit(ctx, wtTopLevel,
			"-c", "user.name=Rakazo Bot",
			"-c", "user.email=bot@rakazo.local",
			"commit", "-m", msg,
		); err != nil {
			return "", "", false, fmt.Errorf("提交工单 Worktree 变更失败: %w", err)
		}
	}

	// Merge issue branch into main repository's current branch; abort cleanly on conflict.
	if _, mergeErr := runGit(ctx, mainRoot,
		"-c", "user.name=Rakazo Bot",
		"-c", "user.email=bot@rakazo.local",
		"merge", "--no-edit", cleanedBranch,
	); mergeErr != nil {
		_, _ = runGit(ctx, mainRoot, "merge", "--abort")
		return "", "", false, fmt.Errorf("合并 %s 到 %s 时发生冲突（已自动回滚保持主分支干净）: %w", cleanedBranch, targetBranch, mergeErr)
	}

	commitSHA, _ = runGit(ctx, mainRoot, "rev-parse", "--short", "HEAD")

	if cleanupAfterMerge {
		if _, rmErr := runGit(ctx, mainRoot, "worktree", "remove", "--force", wtTopLevel); rmErr != nil {
			_ = os.RemoveAll(wtTopLevel)
		}
		_, _ = runGit(ctx, mainRoot, "worktree", "prune")
		_, _ = runGit(ctx, mainRoot, "branch", "-D", cleanedBranch)
		cleanedUp = true
	}

	return targetBranch, commitSHA, cleanedUp, nil
}

// ValidateProjectRepoURL checks that repoURL uses an allowed remote Git URL scheme
// (https, http, ssh, git, or SCP-style user@host:path) and contains no whitespace or
// leading dash that could be misinterpreted as a git option.
func ValidateProjectRepoURL(repoURL string) error {
	trimmed := strings.TrimSpace(repoURL)
	if trimmed == "" {
		return fmt.Errorf("repository URL is empty")
	}
	if strings.HasPrefix(trimmed, "-") {
		return fmt.Errorf("invalid repository URL: leading dash not allowed")
	}
	if strings.ContainsAny(trimmed, " \t\r\n") {
		return fmt.Errorf("invalid repository URL: whitespace not allowed")
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "http://") ||
		strings.HasPrefix(lower, "ssh://") ||
		strings.HasPrefix(lower, "git://") {
		return nil
	}
	if scpGitURLRe.MatchString(trimmed) {
		return nil
	}
	return fmt.Errorf("unsupported repository URL scheme (expected https://, http://, ssh://, git://, or user@host:path)")
}

// EnsureProjectRepo ensures cwd exists as a checked-out project repository when repoURL is provided.
// If cwd already exists and is non-empty, it returns nil without modifying existing files.
// Concurrent turns targeting the same cwd serialize cleanly on a per-path mutex.
func EnsureProjectRepo(ctx context.Context, cwd string, repoURL string) error {
	return ensureProjectRepo(ctx, cwd, repoURL, false)
}

func ensureProjectRepo(ctx context.Context, cwd string, repoURL string, allowLocalFile bool) error {
	trimmedURL := strings.TrimSpace(repoURL)
	if trimmedURL == "" {
		return nil
	}
	trimmedCwd := strings.TrimSpace(cwd)
	if trimmedCwd == "" || !filepath.IsAbs(trimmedCwd) {
		return fmt.Errorf("project working directory must be an absolute path: %q", cwd)
	}
	cleanCwd := filepath.Clean(trimmedCwd)
	if cleanCwd == string(os.PathSeparator) {
		return fmt.Errorf("refusing to clone into filesystem root")
	}
	if !allowLocalFile || !strings.HasPrefix(strings.ToLower(trimmedURL), "file://") {
		if err := ValidateProjectRepoURL(trimmedURL); err != nil {
			return err
		}
	}

	mu := lockForGitRepo("clone:" + cleanCwd)
	mu.Lock()
	defer mu.Unlock()

	if info, err := os.Stat(cleanCwd); err == nil {
		if !info.IsDir() {
			return fmt.Errorf("project path exists and is not a directory: %s", cleanCwd)
		}
		entries, readErr := os.ReadDir(cleanCwd)
		if readErr != nil {
			return fmt.Errorf("read project directory %s: %w", cleanCwd, readErr)
		}
		if len(entries) > 0 {
			// Directory already populated; keep existing checkout untouched.
			return nil
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("stat project directory %s: %w", cleanCwd, err)
	}

	if _, err := exec.LookPath("git"); err != nil {
		return fmt.Errorf("git not found in PATH")
	}
	parentDir := filepath.Dir(cleanCwd)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return fmt.Errorf("mkdir project parent %s: %w", parentDir, err)
	}

	cmd := exec.CommandContext(ctx, "git", "clone", "--", trimmedURL, cleanCwd)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("git clone %s into %s failed: %s", trimmedURL, cleanCwd, msg)
	}
	return nil
}
