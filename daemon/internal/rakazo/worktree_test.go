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
}
