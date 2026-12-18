package gitops_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"agy-fleet/internal/gitops"
)

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	if dir != "" {
		cmd.Dir = dir
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %s (%v)", args, dir, string(out), err)
	}
	return strings.TrimSpace(string(out))
}

func TestOriginSyncPreservesConcurrentFleetBranches(t *testing.T) {
	ctx := context.Background()

	// Create a bare origin served over dumb HTTP.
	originRoot := t.TempDir()
	originBare := filepath.Join(originRoot, "repo.git")
	runGit(t, "", "init", "--bare", originBare)

	// Local coordinator checkout pushes commit 1.
	localRepo := t.TempDir()
	runGit(t, localRepo, "init", "-b", "main")
	runGit(t, localRepo, "config", "user.name", "Tester")
	runGit(t, localRepo, "config", "user.email", "tester@example.com")
	if err := os.WriteFile(filepath.Join(localRepo, "a.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, localRepo, "add", ".")
	runGit(t, localRepo, "commit", "-m", "c1")
	runGit(t, localRepo, "remote", "add", "origin", originBare)
	runGit(t, localRepo, "push", "origin", "main")
	runGit(t, originBare, "update-server-info")
	sha1 := runGit(t, localRepo, "rev-parse", "HEAD")

	ts := httptest.NewServer(http.FileServer(http.Dir(originRoot)))
	defer ts.Close()
	originURL := ts.URL + "/repo.git"

	workerData := t.TempDir()
	bareDir, err := gitops.BareRepoPath(workerData, "org/repo")
	if err != nil {
		t.Fatal(err)
	}

	// Sync 1 -> create Job A worktree and make a commit.
	if err := gitops.SyncOrigin(ctx, bareDir, originURL, sha1); err != nil {
		t.Fatalf("SyncOrigin 1 failed: %v", err)
	}
	wtA, _ := gitops.WorktreePath(workerData, "job-a")
	if err := gitops.CreateWorktree(ctx, bareDir, wtA, "fleet/job-a", sha1, ""); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtA, "job-a.txt"), []byte("from A\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := gitops.FinalizeWorktree(ctx, wtA, "job-a", sha1, true); err != nil {
		t.Fatal(err)
	}

	// Push commit 2 to origin and run SyncOrigin again (simulating Job B arriving).
	if err := os.WriteFile(filepath.Join(localRepo, "b.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, localRepo, "add", ".")
	runGit(t, localRepo, "commit", "-m", "c2")
	runGit(t, localRepo, "push", "origin", "main")
	runGit(t, originBare, "update-server-info")
	sha2 := runGit(t, localRepo, "rev-parse", "HEAD")

	// Start Job B worktree BEFORE Job C syncs.
	if err := gitops.SyncOrigin(ctx, bareDir, originURL, sha2); err != nil {
		t.Fatalf("SyncOrigin 2 failed: %v", err)
	}
	wtB, _ := gitops.WorktreePath(workerData, "job-b")
	if err := gitops.CreateWorktree(ctx, bareDir, wtB, "fleet/job-b", sha2, ""); err != nil {
		t.Fatal(err)
	}
	// Trigger a third SyncOrigin while Job B is still running!
	if err := gitops.SyncOrigin(ctx, bareDir, originURL, sha2); err != nil {
		t.Fatalf("SyncOrigin 3 failed: %v", err)
	}

	// Job B commits after Job C synced.
	if err := os.WriteFile(filepath.Join(wtB, "job-b.txt"), []byte("from B\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	finB, err := gitops.FinalizeWorktree(ctx, wtB, "job-b", sha2, true)
	if err != nil {
		t.Fatal(err)
	}
	if finB.CommitsAhead != 1 {
		t.Fatalf("expected Job B commits_ahead=1, got %d", finB.CommitsAhead)
	}

	// Both Job A (finished before sync 2/3) and Job B (running during sync 3) must bundle & import cleanly!
	for _, tc := range []struct {
		branch string
		base   string
		file   string
	}{
		{"fleet/job-a", sha1, "job-a.txt"},
		{"fleet/job-b", sha2, "job-b.txt"},
	} {
		bp, hasCommits, err := gitops.CreateResultBundle(ctx, bareDir, tc.branch, tc.base)
		if err != nil || !hasCommits {
			t.Fatalf("CreateResultBundle(%s) failed: has=%v err=%v", tc.branch, hasCommits, err)
		}
		defer os.Remove(bp)

		// Protect existing non-fleet branch `main` unless force=true.
		if _, err := gitops.ImportResultBundle(ctx, localRepo, bp, "main", tc.base, false); !errors.Is(err, gitops.ErrBranchExists) {
			t.Fatalf("expected ErrBranchExists overwriting main without force, got %v", err)
		}

		col, err := gitops.ImportResultBundle(ctx, localRepo, bp, tc.branch, tc.base, false)
		if err != nil || !col.HasCommits {
			t.Fatalf("ImportResultBundle(%s) failed: %+v err=%v", tc.branch, col, err)
		}
		// Verify parent lineage (NOT an orphan root commit!): merge-base must equal tc.base.
		mb := runGit(t, localRepo, "merge-base", tc.base, tc.branch)
		if mb != tc.base {
			t.Fatalf("branch %s has broken lineage: merge-base=%s want %s", tc.branch, mb, tc.base)
		}
		got := runGit(t, localRepo, "show", tc.branch+":"+tc.file)
		if got == "" {
			t.Fatalf("missing file %s on %s", tc.file, tc.branch)
		}
	}
}
