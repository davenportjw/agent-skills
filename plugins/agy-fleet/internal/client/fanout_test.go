package client_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/types"
	"agy-fleet/internal/worker"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@local", "GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@local")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %s (%v)", args, string(out), err)
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "shared.txt"), []byte("line1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "shared.txt")
	run("commit", "-m", "initial commit")
	return dir
}

// writeFakeAgy writes an executable script that mimics `agy -p --output-format stream-json`.
// Prompts containing "WRITE:<file>:<content>" write that file in cwd and commit it.
func writeFakeAgy(t *testing.T, delay string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "fake-agy")
	script := `#!/usr/bin/env bash
set -euo pipefail
prompt=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) echo "1.6.1"; exit 0 ;;
    -p|--prompt) prompt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "` + delay + `" ]]; then
  sleep ` + delay + `
fi
if [[ "$prompt" == WRITE:* ]]; then
  rest="${prompt#WRITE:}"
  fname="${rest%%:*}"
  content="${rest#*:}"
  printf "%s\n" "$content" > "$fname"
  git add "$fname"
  git -c user.name=test -c user.email=test@local commit -m "edit $fname" >/dev/null
fi
echo '{"event":"init","conversation_id":"conv-test"}'
echo '{"event":"result","result":{"conversation_id":"conv-test","status":"SUCCESS","response":"ok","duration_seconds":0.2,"num_turns":1,"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}'
`
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestFanoutBalancedSlotsOverflowAndConflictDetection(t *testing.T) {
	repoDir := initTestRepo(t)
	fakeAgy := writeFakeAgy(t, "0.15")

	w1Srv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "worker-node",
		DataDir:           t.TempDir(),
		Token:             "tok-1",
		MaxConcurrentJobs: 1,
		AgyBin:            fakeAgy,
		Tags:              []string{"linux", "node"},
	})
	if err != nil {
		t.Fatal(err)
	}
	w2Srv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "worker-py",
		DataDir:           t.TempDir(),
		Token:             "tok-2",
		MaxConcurrentJobs: 1,
		AgyBin:            fakeAgy,
		Tags:              []string{"linux", "python"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ts1 := httptest.NewServer(w1Srv.Handler())
	defer ts1.Close()
	ts2 := httptest.NewServer(w2Srv.Handler())
	defer ts2.Close()

	cl := client.New(&config.CoordinatorConfig{
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "worker-node", URL: ts1.URL, Token: "tok-1"},
			{Name: "worker-py", URL: ts2.URL, Token: "tok-2"},
		},
	})

	// 1. Fan out 4 disjoint tasks across 2 workers (1 slot each -> tests work-stealing overflow + capability routing + clean merge-tree).
	sum, err := cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "t1", Prompt: "WRITE:a.txt:hello-a", Tags: []string{"node"}},
		{ID: "t2", Prompt: "WRITE:b.txt:hello-b", Tags: []string{"python"}},
		{ID: "t3", Prompt: "WRITE:c.txt:hello-c", Tags: []string{"linux"}},
		{ID: "t4", Prompt: "WRITE:d.txt:hello-d", Tags: []string{"linux"}},
	}, client.FanoutOptions{
		BatchID:         "batch-clean",
		DefaultRepoPath: repoDir,
		DefaultSyncMode: "bundle",
		Wait:            true,
		Collect:         true,
		Cleanup:         true,
		CheckConflicts:  true,
		RefreshInterval: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Fanout failed: %v", err)
	}
	if sum.Succeeded != 4 || sum.Failed != 0 {
		t.Fatalf("expected 4 succeeded / 0 failed, got %+v", sum)
	}
	if sum.Results[0].Worker != "worker-node" {
		t.Fatalf("expected t1 (node) on worker-node, got %q", sum.Results[0].Worker)
	}
	if sum.Results[1].Worker != "worker-py" {
		t.Fatalf("expected t2 (python) on worker-py, got %q", sum.Results[1].Worker)
	}
	usedWorkers := map[string]int{}
	for _, r := range sum.Results {
		usedWorkers[r.Worker]++
		if r.Collected == nil || !r.Collected.HasCommits {
			t.Fatalf("expected collected commits for %s, got %+v", r.TaskID, r)
		}
		if !strings.HasPrefix(r.Branch, "fleet/batch-clean/") {
			t.Fatalf("unexpected branch %q", r.Branch)
		}
	}
	if usedWorkers["worker-node"] == 0 || usedWorkers["worker-py"] == 0 {
		t.Fatalf("expected work distributed across both workers, got %+v", usedWorkers)
	}
	if sum.ConflictsClean == nil || !*sum.ConflictsClean || len(sum.Conflicts) != 0 {
		t.Fatalf("expected clean merge-tree for disjoint edits, got clean=%v conflicts=%+v", sum.ConflictsClean, sum.Conflicts)
	}

	// 2. Fan out 2 conflicting tasks modifying the same line in shared.txt -> merge-tree conflict must be reported!
	conflictSum, err := cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "c1", Prompt: "WRITE:shared.txt:version-alpha"},
		{ID: "c2", Prompt: "WRITE:shared.txt:version-beta"},
	}, client.FanoutOptions{
		BatchID:         "batch-conflict",
		DefaultRepoPath: repoDir,
		DefaultSyncMode: "bundle",
		Wait:            true,
		Collect:         true,
		Cleanup:         true,
		CheckConflicts:  true,
		RefreshInterval: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Conflict fanout failed: %v", err)
	}
	if conflictSum.Succeeded != 2 || conflictSum.Failed != 0 {
		t.Fatalf("expected 2 succeeded, got %+v", conflictSum)
	}
	if conflictSum.ConflictsClean == nil || *conflictSum.ConflictsClean || len(conflictSum.Conflicts) != 1 {
		t.Fatalf("expected 1 conflict pair, got clean=%v conflicts=%+v", conflictSum.ConflictsClean, conflictSum.Conflicts)
	}
	if len(conflictSum.Conflicts[0].Files) != 1 || conflictSum.Conflicts[0].Files[0] != "shared.txt" {
		t.Fatalf("expected conflict on shared.txt, got %+v", conflictSum.Conflicts[0])
	}
}

func TestFanoutFailoverRetryAndFastFailUnmatchableSelector(t *testing.T) {
	repoDir := initTestRepo(t)
	fakeAgy := writeFakeAgy(t, "")

	// Worker 1 is healthy on /health and /refs, but returns 503 on POST /jobs to force failover.
	var flakyCalls atomic.Int32
	flakyTS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/health":
			_ = json.NewEncoder(w).Encode(types.HealthResponse{
				Status:            "ok",
				Name:              "flaky-worker",
				OS:                "linux",
				Arch:              "amd64",
				CPUs:              16, // higher CPUs so scheduler picks it first!
				AgyAvailable:      true,
				MaxConcurrentJobs: 2,
				Tags:              []string{"linux"},
			})
		case strings.HasSuffix(r.URL.Path, "/refs"):
			_ = json.NewEncoder(w).Encode(types.RepoRefsResponse{RepoKey: "local/repo", Exists: false})
		case strings.HasSuffix(r.URL.Path, "/sync"):
			_ = json.NewEncoder(w).Encode(types.SyncResponse{Synced: true, Mode: "bundle"})
		case r.URL.Path == "/jobs" && r.Method == http.MethodPost:
			flakyCalls.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(types.ErrorResponse{Error: "transient overload", Code: "overloaded"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer flakyTS.Close()

	goodSrv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "healthy-worker",
		DataDir:           t.TempDir(),
		Token:             "good-tok",
		MaxConcurrentJobs: 2,
		AgyBin:            fakeAgy,
		Tags:              []string{"linux"},
	})
	if err != nil {
		t.Fatal(err)
	}
	goodTS := httptest.NewServer(goodSrv.Handler())
	defer goodTS.Close()

	cl := client.New(&config.CoordinatorConfig{
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "flaky-worker", URL: flakyTS.URL, Token: "flaky-tok"},
			{Name: "healthy-worker", URL: goodTS.URL, Token: "good-tok"},
		},
	})

	var mu sync.Mutex
	var events []string
	sum, err := cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "recover", Prompt: "WRITE:ok.txt:recovered", Tags: []string{"linux"}},
		{ID: "impossible", Prompt: "needs missing toolchain", Tags: []string{"nonexistent-asic-xyz"}, MinMemoryMB: 999_999_999},
	}, client.FanoutOptions{
		BatchID:         "batch-failover",
		DefaultRepoPath: repoDir,
		DefaultSyncMode: "bundle",
		MaxRetries:      1,
		Wait:            true,
		Collect:         true,
		Cleanup:         true,
		RefreshInterval: 50 * time.Millisecond,
		OnProgress: func(ev client.FanoutProgressEvent) {
			mu.Lock()
			events = append(events, ev.Kind+":"+ev.TaskID)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("Fanout returned unexpected error: %v", err)
	}
	if flakyCalls.Load() != 1 {
		t.Fatalf("expected flaky-worker to be attempted once, got %d", flakyCalls.Load())
	}
	if sum.Succeeded != 1 || sum.Failed != 1 {
		t.Fatalf("expected 1 succeeded / 1 failed, got %+v", sum)
	}
	if sum.Results[0].Status != types.JobStatusDone || sum.Results[0].Worker != "healthy-worker" || sum.Results[0].Attempts != 2 {
		t.Fatalf("expected task 'recover' to fail over to healthy-worker on attempt 2, got %+v", sum.Results[0])
	}
	if sum.Results[1].Status != types.JobStatusFailed || !strings.Contains(sum.Results[1].Error, "no reachable trusted worker matches") {
		t.Fatalf("expected task 'impossible' to fail fast on selector mismatch, got %+v", sum.Results[1])
	}
}

func TestFanoutAsyncModeSpreadsSlotsAndReportsOverflow(t *testing.T) {
	repoDir := initTestRepo(t)
	fakeAgy := writeFakeAgy(t, "0.25")

	w1Srv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "async-w1",
		DataDir:           t.TempDir(),
		Token:             "tok-a1",
		MaxConcurrentJobs: 1,
		AgyBin:            fakeAgy,
		Tags:              []string{"linux"},
	})
	if err != nil {
		t.Fatal(err)
	}
	w2Srv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "async-w2",
		DataDir:           t.TempDir(),
		Token:             "tok-a2",
		MaxConcurrentJobs: 1,
		AgyBin:            fakeAgy,
		Tags:              []string{"linux"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ts1 := httptest.NewServer(w1Srv.Handler())
	defer ts1.Close()
	ts2 := httptest.NewServer(w2Srv.Handler())
	defer ts2.Close()

	cl := client.New(&config.CoordinatorConfig{
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "async-w1", URL: ts1.URL, Token: "tok-a1"},
			{Name: "async-w2", URL: ts2.URL, Token: "tok-a2"},
		},
	})

	// 3 tasks against 2 total slots in async mode: first 2 must spread across w1 + w2 (zero thundering herd), 3rd must report overflow cleanly.
	sum, err := cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "a1", Prompt: "WRITE:a1.txt:1"},
		{ID: "a2", Prompt: "WRITE:a2.txt:2"},
		{ID: "a3", Prompt: "WRITE:a3.txt:3"},
	}, client.FanoutOptions{
		BatchID:         "batch-async",
		DefaultRepoPath: repoDir,
		DefaultSyncMode: "bundle",
		Wait:            false,
	})
	if err != nil {
		t.Fatalf("async Fanout failed: %v", err)
	}
	if sum.Failed != 1 || sum.Running+sum.Succeeded != 2 {
		t.Fatalf("expected 2 dispatched and 1 overflow failed, got %+v", sum)
	}
	if sum.Results[0].Worker == sum.Results[1].Worker {
		t.Fatalf("expected tasks a1 and a2 to spread across distinct workers, both went to %q", sum.Results[0].Worker)
	}
	if sum.Results[0].WaitCommand == "" || sum.Results[1].WaitCommand == "" {
		t.Fatalf("expected wait_command on async dispatched tasks, got %+v", sum.Results[:2])
	}
	if !strings.Contains(sum.Results[2].Error, "no free worker slot") {
		t.Fatalf("expected overflow error on 3rd task, got %+v", sum.Results[2])
	}
}

func TestFanoutRejectsCaseCollidingIDsAndDuplicateTargetBranches(t *testing.T) {
	repoDir := initTestRepo(t)
	cl := client.New(&config.CoordinatorConfig{DiscoverAllPeers: config.BoolPtr(false)})

	// Case-colliding task IDs (T1 vs t1) must be rejected before dispatching to protect macOS/APFS git refs.
	_, err := cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "T1", Prompt: "upper"},
		{ID: "t1", Prompt: "lower"},
	}, client.FanoutOptions{DefaultRepoPath: repoDir})
	if err == nil || !strings.Contains(err.Error(), "duplicate fanout task id") {
		t.Fatalf("expected case-insensitive duplicate task id error, got %v", err)
	}

	// Duplicate explicit target branches (even with different case) must be rejected before dispatching.
	_, err = cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "a", Prompt: "first", Branch: "fleet/Same"},
		{ID: "b", Prompt: "second", Branch: "fleet/same"},
	}, client.FanoutOptions{DefaultRepoPath: repoDir})
	if err == nil || !strings.Contains(err.Error(), "collides with task") {
		t.Fatalf("expected duplicate target branch collision error, got %v", err)
	}

	// Nested git ref prefix collisions (e.g. fleet/dfd and fleet/dfd/q) must be rejected before dispatching.
	_, err = cl.Fanout(context.Background(), []types.FanoutTask{
		{ID: "parent", Prompt: "first", Branch: "fleet/dfd"},
		{ID: "child", Prompt: "second", Branch: "fleet/dfd/q"},
	}, client.FanoutOptions{DefaultRepoPath: repoDir})
	if err == nil || !strings.Contains(err.Error(), "nested git ref prefix") {
		t.Fatalf("expected nested git ref prefix collision error, got %v", err)
	}
}
