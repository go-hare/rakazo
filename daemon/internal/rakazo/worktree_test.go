package rakazo

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
)

func TestResolveIssueWorktreeCreatesReusesAndIsolatesConcurrently(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	ctx := context.Background()
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "demo-repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}

	mustGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	mustGit("init")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", "README.md")
	mustGit("commit", "-m", "init")

	// Non-git directory gracefully falls back without error.
	nonGit := filepath.Join(tmp, "plain-dir")
	_ = os.MkdirAll(nonGit, 0o755)
	gotPath, gotBranch, active, err := ResolveIssueWorktree(ctx, nonGit, "RAK-1")
	if err != nil || active || gotBranch != "" || gotPath != nonGit {
		t.Fatalf("expected non-git fallback, got path=%q branch=%q active=%v err=%v", gotPath, gotBranch, active, err)
	}

	// Concurrent creation of two different issue worktrees on the same repo succeeds cleanly.
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	paths := make([]string, 2)
	branches := make([]string, 2)
	refs := []string{"RAK-11", "RAK-12"}
	for i, ref := range refs {
		wg.Add(1)
		go func(idx int, ticketRef string) {
			defer wg.Done()
			p, b, ok, e := ResolveIssueWorktree(ctx, repo, ticketRef)
			if e != nil {
				errs <- e
				return
			}
			if !ok {
				t.Errorf("expected active worktree for %s", ticketRef)
				return
			}
			paths[idx] = p
			branches[idx] = b
		}(i, ref)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent worktree creation error: %v", e)
	}
	if branches[0] != "issue/rak-11" || branches[1] != "issue/rak-12" {
		t.Fatalf("unexpected branches: %v", branches)
	}
	if paths[0] == paths[1] || paths[0] == repo {
		t.Fatalf("expected distinct isolated worktrees, got %v", paths)
	}

	// Second call for RAK-11 reuses the existing worktree idempotently.
	p2, b2, ok2, err := ResolveIssueWorktree(ctx, repo, "RAK-11")
	if err != nil || !ok2 || p2 != paths[0] || b2 != "issue/rak-11" {
		t.Fatalf("expected reuse of RAK-11 worktree, got p=%q b=%q ok=%v err=%v", p2, b2, ok2, err)
	}

	// Subdirectory cwd inside repo preserves its relative path inside the worktree.
	subDir := filepath.Join(repo, "apps", "web")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "index.ts"), []byte("export {};\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", "apps/web/index.ts")
	mustGit("commit", "-m", "add subdir")

	subWt, subBranch, subOk, err := ResolveIssueWorktree(ctx, subDir, "RAK-20")
	if err != nil || !subOk || subBranch != "issue/rak-20" {
		t.Fatalf("expected subdir worktree, got p=%q b=%q ok=%v err=%v", subWt, subBranch, subOk, err)
	}
	if filepath.Base(subWt) != "web" || filepath.Base(filepath.Dir(subWt)) != "apps" {
		t.Fatalf("expected worktree to preserve apps/web suffix, got %q", subWt)
	}

	// Clean worktree initially has 0 changes.
	count, summary := SummarizeWorktreeChanges(ctx, paths[0])
	if count != 0 || summary != "" {
		t.Fatalf("expected clean worktree summary, got count=%d summary=%q", count, summary)
	}

	// Modify tracked file and add untracked file -> SummarizeWorktreeChanges reports both.
	if err := os.WriteFile(filepath.Join(paths[0], "README.md"), []byte("hello world\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(paths[0], "notes.txt"), []byte("new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	count, summary = SummarizeWorktreeChanges(ctx, paths[0])
	if count != 2 || summary == "" {
		t.Fatalf("expected 2 changed files and non-empty summary, got count=%d summary=%q", count, summary)
	}

	// Reject unmanaged paths and non-issue branches.
	if err := CleanupIssueWorktree(ctx, repo, "issue/rak-11"); err == nil {
		t.Fatalf("expected CleanupIssueWorktree to reject main repo path")
	}
	if err := CleanupIssueWorktree(ctx, paths[0], "main"); err == nil {
		t.Fatalf("expected CleanupIssueWorktree to reject non-issue branch")
	}

	// Valid cleanup removes both the worktree directory and the local issue branch.
	if err := CleanupIssueWorktree(ctx, paths[0], "issue/rak-11"); err != nil {
		t.Fatalf("expected CleanupIssueWorktree to succeed, got %v", err)
	}
	if _, err := os.Stat(paths[0]); !os.IsNotExist(err) {
		t.Fatalf("expected worktree directory %q to be removed", paths[0])
	}
	if _, err := runGit(ctx, repo, "show-ref", "--verify", "--quiet", "refs/heads/issue/rak-11"); err == nil {
		t.Fatalf("expected branch issue/rak-11 to be deleted")
	}

	// Subdirectory path inside worktree cleans up the entire worktree root too.
	if err := CleanupIssueWorktree(ctx, subWt, "issue/rak-20"); err != nil {
		t.Fatalf("expected subdir CleanupIssueWorktree to succeed, got %v", err)
	}
	if _, err := os.Stat(subWt); !os.IsNotExist(err) {
		t.Fatalf("expected subdir worktree %q to be removed", subWt)
	}

	// ParseCloudFrame accepts valid worktree_cleanup and rejects empty ones.
	if f, ok := ParseCloudFrame([]byte(`{"type":"worktree_cleanup","path":"/tmp/.rakazo-worktrees/r/rak-1","branch":"issue/rak-1","ticketRef":"RAK-1"}`)); !ok || f.Branch != "issue/rak-1" {
		t.Fatalf("expected valid worktree_cleanup frame, got %+v ok=%v", f, ok)
	}
	if _, ok := ParseCloudFrame([]byte(`{"type":"worktree_cleanup"}`)); ok {
		t.Fatalf("expected empty worktree_cleanup frame to be rejected")
	}

	// ParseCloudFrame accepts valid worktree_action (diff / merge) and rejects invalid actions.
	if f, ok := ParseCloudFrame([]byte(`{"type":"worktree_action","requestId":"req-1","action":"diff","path":"/tmp/.rakazo-worktrees/r/rak-12","branch":"issue/rak-12"}`)); !ok || f.Action != "diff" {
		t.Fatalf("expected valid worktree_action diff frame, got %+v ok=%v", f, ok)
	}
	if _, ok := ParseCloudFrame([]byte(`{"type":"worktree_action","requestId":"req-1","action":"rm","path":"/tmp/.rakazo-worktrees/r/rak-12"}`)); ok {
		t.Fatalf("expected invalid worktree_action to be rejected")
	}

	// GetWorktreeDiff + MergeIssueWorktree end-to-end on RAK-12 worktree.
	if err := os.WriteFile(filepath.Join(paths[1], "feature.txt"), []byte("new feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(paths[1], "README.md"), []byte("hello from rak-12\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	st, diff, err := GetWorktreeDiff(ctx, paths[1])
	if err != nil || st == "" || diff == "" {
		t.Fatalf("expected non-empty worktree diff & status, got st=%q diff=%q err=%v", st, diff, err)
	}
	if _, _, err := GetWorktreeDiff(ctx, repo); err == nil {
		t.Fatalf("expected GetWorktreeDiff to reject main repo path")
	}

	targetBranch, sha, cleaned, err := MergeIssueWorktree(ctx, paths[1], "issue/rak-12", "feat(RAK-12): ship feature", true)
	if err != nil || targetBranch == "" || sha == "" || !cleaned {
		t.Fatalf("expected MergeIssueWorktree to succeed, got target=%q sha=%q cleaned=%v err=%v", targetBranch, sha, cleaned, err)
	}
	mergedContent, readErr := os.ReadFile(filepath.Join(repo, "feature.txt"))
	if readErr != nil || string(mergedContent) != "new feature\n" {
		t.Fatalf("expected feature.txt merged into main repo, got %q err=%v", string(mergedContent), readErr)
	}
	if _, statErr := os.Stat(paths[1]); !os.IsNotExist(statErr) {
		t.Fatalf("expected merged worktree %q to be cleaned up", paths[1])
	}
}

func TestEnsureProjectRepoValidationAndClone(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	ctx := context.Background()

	// URL validation accepts standard remote git schemes and rejects dangerous inputs.
	for _, valid := range []string{
		"https://github.com/go-hare/rakazo.git",
		"http://git.internal/org/app.git",
		"ssh://git@github.com/go-hare/rakazo.git",
		"git://example.com/repo.git",
		"git@github.com:go-hare/rakazo.git",
	} {
		if err := ValidateProjectRepoURL(valid); err != nil {
			t.Fatalf("expected valid repo URL %q, got error: %v", valid, err)
		}
	}
	for _, invalid := range []string{
		"",
		"--upload-pack=evil",
		"file:///etc/passwd",
		"/local/path/repo",
		"https://github.com/org/repo.git --config core.sshCommand=evil",
	} {
		if err := ValidateProjectRepoURL(invalid); err == nil {
			t.Fatalf("expected invalid repo URL %q to be rejected", invalid)
		}
	}

	// ParseCloudFrame preserves repoUrl on turn frames.
	f, ok := ParseCloudFrame([]byte(`{"type":"turn","botId":"b1","threadId":"t1","turnId":"u1","cwd":"/workspace/app","repoUrl":"https://github.com/go-hare/rakazo.git","text":"hi"}`))
	if !ok || f.RepoURL != "https://github.com/go-hare/rakazo.git" {
		t.Fatalf("expected turn frame with repoUrl, got %+v ok=%v", f, ok)
	}

	// Create a local source git repo to test cloning + concurrent serialization + worktree creation.
	tmp := t.TempDir()
	srcRepo := filepath.Join(tmp, "origin-repo")
	if err := os.MkdirAll(srcRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	mustGit(srcRepo, "init")
	if err := os.WriteFile(filepath.Join(srcRepo, "README.md"), []byte("project-repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(srcRepo, "add", "README.md")
	mustGit(srcRepo, "commit", "-m", "initial")

	targetCwd := filepath.Join(tmp, "workspace", "my-project")
	fileURL := "file://" + srcRepo

	// Production EnsureProjectRepo rejects file:// URLs.
	if err := EnsureProjectRepo(ctx, targetCwd, fileURL); err == nil {
		t.Fatalf("expected EnsureProjectRepo to reject file:// URL in production mode")
	}

	// Concurrent clone attempts on the same targetCwd serialize cleanly and succeed.
	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- ensureProjectRepo(ctx, targetCwd, fileURL, true)
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent ensureProjectRepo failed: %v", err)
		}
	}

	gotBytes, err := os.ReadFile(filepath.Join(targetCwd, "README.md"))
	if err != nil || string(gotBytes) != "project-repo\n" {
		t.Fatalf("expected cloned README.md, got %q err=%v", string(gotBytes), err)
	}

	// Ticket worktree branches cleanly off the newly cloned project repo.
	wtPath, wtBranch, wtActive, err := ResolveIssueWorktree(ctx, targetCwd, "RAK-99")
	if err != nil || !wtActive || wtBranch != "issue/rak-99" {
		t.Fatalf("expected worktree off cloned project repo, got path=%q branch=%q active=%v err=%v", wtPath, wtBranch, wtActive, err)
	}
}
