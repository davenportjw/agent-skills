package worker_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/types"
	"agy-fleet/internal/worker"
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

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init", "-b", "main")
	runGit(t, dir, "config", "user.name", "Tester")
	runGit(t, dir, "config", "user.email", "tester@example.com")
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# Test Repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-m", "initial commit")
	return dir
}

func writeFakeAgy(t *testing.T, script string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "fake-agy")
	if err := os.WriteFile(p, []byte("#!/usr/bin/env bash\nset -euo pipefail\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestWorkerAuthMiddleware(t *testing.T) {
	cfg := &config.WorkerConfig{
		Name:              "auth-test",
		DataDir:           t.TempDir(),
		Token:             "secret-token-123",
		AllowedUsers:      []string{"alice@example.com"},
		MaxConcurrentJobs: 1,
		AgyBin:            "true",
	}
	srv, err := worker.NewServer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	// 0. Unauthenticated /health returns only minimal liveness metadata (hides hardware/repos/auth capabilities).
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	req.RemoteAddr = "100.64.0.2:12345"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /health without auth, got %d", rec.Code)
	}
	var healthResp types.HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &healthResp); err != nil {
		t.Fatal(err)
	}
	if !healthResp.AuthRequired || healthResp.OS != "" || healthResp.CPUs != 0 || healthResp.Metal || len(healthResp.Toolchains) != 0 || len(healthResp.CachedRepos) != 0 {
		t.Fatalf("unauthenticated /health leaked extra metadata: %+v", healthResp)
	}
	if strings.Contains(rec.Body.String(), "started_at") || strings.Contains(rec.Body.String(), `"os"`) || strings.Contains(rec.Body.String(), `"toolchains"`) {
		t.Fatalf("unauthenticated /health included zero-valued fields: %s", rec.Body.String())
	}
	req = httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Authorization", "Bearer secret-token-123")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var authHealth types.HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &authHealth); err != nil || authHealth.OS == "" || len(authHealth.Toolchains) == 0 {
		t.Fatalf("authenticated /health missing capability probes: %+v (%v)", authHealth, err)
	}

	// 1. Missing auth on /jobs -> 401
	req = httptest.NewRequest(http.MethodGet, "/jobs", nil)
	req.RemoteAddr = "100.64.0.2:12345"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth on /jobs, got %d", rec.Code)
	}

	// 2. Spoofed Tailscale-User-Login from non-loopback -> 401
	req = httptest.NewRequest(http.MethodGet, "/jobs", nil)
	req.RemoteAddr = "100.64.0.2:12345"
	req.Header.Set("Tailscale-User-Login", "alice@example.com")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for non-loopback Tailscale-User-Login, got %d", rec.Code)
	}

	// 3. Valid Tailscale-User-Login from loopback -> 200
	req = httptest.NewRequest(http.MethodGet, "/jobs", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Tailscale-User-Login", "alice@example.com")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for loopback Tailscale-User-Login, got %d", rec.Code)
	}

	// 4. Valid Bearer token from Tailscale IP -> 200
	req = httptest.NewRequest(http.MethodGet, "/jobs", nil)
	req.RemoteAddr = "100.64.0.2:12345"
	req.Header.Set("Authorization", "Bearer secret-token-123")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid bearer token, got %d", rec.Code)
	}

	// 5. Validation HTTP status codes (400, no temp path leak).
	req = httptest.NewRequest(http.MethodDelete, "/jobs/..bad", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Authorization", "Bearer secret-token-123")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid job_id on DELETE, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/repos/a/b/sync", strings.NewReader(`{"remote_url":"file:///etc/passwd","base_sha":"0123456789abcdef0123456789abcdef01234567"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer secret-token-123")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsupported remote_url, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/repos/a/b/sync?base_sha=0123456789abcdef0123456789abcdef01234567", strings.NewReader("not-a-git-bundle"))
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer secret-token-123")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for corrupt bundle, got %d (%s)", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "agy-fleet-upload-") {
		t.Fatalf("corrupt bundle error leaked temp path: %s", rec.Body.String())
	}
}

func TestEndToEndBundleDispatchCollectContinueCleanup(t *testing.T) {
	fakeAgy := writeFakeAgy(t, `
conv=""
for ((i=1; i<=$#; i++)); do
  arg="${!i}"
  if [[ "$arg" == "--version" ]]; then
    echo "agy 1.5.30-test"
    exit 0
  fi
  if [[ "$arg" == "--conversation" ]]; then
    j=$((i+1))
    conv="${!j}"
  fi
done
if [[ -z "$conv" ]]; then
  # Turn 1: verify dirty patch was applied, write turn1.txt
  grep -q "dirty-change" README.md
  echo "hello from worker turn 1" > turn1.txt
  echo '{"event":"init","conversation_id":"conv-test-1"}'
  echo '{"event":"step_update","step_update":{"conversation_id":"conv-test-1","step_index":1,"state":"DONE","step_type":"tool","tool_name":"write_file"}}'
  echo '{"event":"result","result":{"conversation_id":"conv-test-1","status":"SUCCESS","response":"Turn 1 complete","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}'
else
  # Turn 2: verify conversation ID was forwarded and turn1.txt still exists in worktree
  test "$conv" = "conv-test-1"
  test -f turn1.txt
  echo "hello from worker turn 2" > turn2.txt
  echo '{"event":"init","conversation_id":"conv-test-1"}'
  echo '{"event":"result","result":{"conversation_id":"conv-test-1","status":"SUCCESS","response":"Turn 2 complete","usage":{"input_tokens":150,"output_tokens":30,"total_tokens":180}}}'
fi
`)

	wCfg := &config.WorkerConfig{
		Name:              "test-worker",
		DataDir:           t.TempDir(),
		Token:             "tok-e2e",
		MaxConcurrentJobs: 2,
		AgyBin:            fakeAgy,
		Tags:              []string{"linux", "gpu"},
	}
	srv, err := worker.NewServer(wCfg)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	cCfg := &config.CoordinatorConfig{
		Token:            "tok-e2e",
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "test-worker", URL: ts.URL},
		},
	}
	cl := client.New(cCfg)
	ctx := context.Background()

	// 1. Discover worker via /health.
	wInfo, err := cl.SelectWorker(ctx, "auto", []string{"gpu"}, "", "")
	if err != nil {
		t.Fatalf("SelectWorker failed: %v", err)
	}
	if wInfo.Name != "test-worker" || !wInfo.Health.AgyAvailable {
		t.Fatalf("unexpected worker info: %+v", wInfo)
	}

	// 2. Local repo with uncommitted dirty edit.
	repoDir := initTestRepo(t)
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# Test Repo\ndirty-change\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	repoInfo, err := gitops.InspectLocalRepo(ctx, repoDir)
	if err != nil {
		t.Fatal(err)
	}
	if !repoInfo.IsDirty {
		t.Fatal("expected repo to be dirty")
	}

	// 3. First sync uses bundle mode; second sync at same SHA is cached (0 bytes).
	mode1, err := cl.SyncRepo(ctx, wInfo, repoInfo, "auto")
	if err != nil || mode1 != "bundle" {
		t.Fatalf("first SyncRepo = (%q, %v), want (bundle, nil)", mode1, err)
	}
	mode2, err := cl.SyncRepo(ctx, wInfo, repoInfo, "auto")
	if err != nil || mode2 != "cached" {
		t.Fatalf("second SyncRepo = (%q, %v), want (cached, nil)", mode2, err)
	}

	dirtyPatch, err := gitops.CreateDirtyPatch(ctx, repoInfo.RootDir)
	if err != nil || !strings.Contains(dirtyPatch, "dirty-change") {
		t.Fatalf("CreateDirtyPatch failed: %v", err)
	}

	// 4. Dispatch Turn 1 and wait via SSE.
	job, err := cl.CreateJob(ctx, wInfo, types.CreateJobRequest{
		RepoKey:    repoInfo.RepoKey,
		BaseSHA:    repoInfo.HeadSHA,
		DirtyPatch: dirtyPatch,
		Prompt:     "Create turn1.txt",
	})
	if err != nil {
		t.Fatalf("CreateJob failed: %v", err)
	}

	var eventCount int
	doneRec, err := cl.WaitForJob(ctx, wInfo, job.JobID, func(_ []byte) { eventCount++ })
	if err != nil {
		t.Fatalf("WaitForJob failed: %v", err)
	}
	if doneRec.Status != types.JobStatusDone || doneRec.ConversationID != "conv-test-1" {
		t.Fatalf("unexpected doneRec: %+v", doneRec)
	}
	// Turn 1 has 2 commits ahead: 1 dirty snapshot commit + 1 agent commit.
	if !doneRec.AutoCommitted || doneRec.CommitsAhead != 2 || doneRec.Usage.TotalTokens != 120 {
		t.Fatalf("unexpected git/usage metadata: %+v", doneRec)
	}
	if eventCount == 0 {
		t.Fatal("expected SSE events to be streamed")
	}

	// 5. Collect Turn 1 branch into local repo.
	col1, err := cl.CollectJob(ctx, wInfo, job.JobID, repoDir, "", false)
	if err != nil || !col1.HasCommits {
		t.Fatalf("CollectJob turn 1 failed: %+v, err=%v", col1, err)
	}
	if !strings.Contains(col1.CommitLog, "[agy-fleet] local uncommitted snapshot") {
		t.Fatalf("expected dirty snapshot separated into its own commit, got:\n%s", col1.CommitLog)
	}
	turn1Content := runGit(t, repoDir, "show", col1.Branch+":turn1.txt")
	if turn1Content != "hello from worker turn 1" {
		t.Fatalf("unexpected turn1.txt content: %q", turn1Content)
	}

	// 6. Continue Turn 2 in same conversation & worktree; verify turn 1's events are NOT replayed.
	_, err = cl.ContinueJob(ctx, wInfo, job.JobID, types.ContinueJobRequest{Prompt: "Create turn2.txt"})
	if err != nil {
		t.Fatalf("ContinueJob failed: %v", err)
	}
	var turn2Events []string
	done2, err := cl.WaitForJob(ctx, wInfo, job.JobID, func(raw []byte) {
		turn2Events = append(turn2Events, string(raw))
	})
	if err != nil || done2.Status != types.JobStatusDone || done2.TurnCount != 2 || done2.CommitsAhead != 3 {
		t.Fatalf("unexpected turn 2 result: %+v, err=%v", done2, err)
	}
	for _, ev := range turn2Events {
		if strings.Contains(ev, "Turn 1 complete") {
			t.Fatalf("turn 2 WaitForJob replayed stale turn 1 event: %s", ev)
		}
	}

	// 7. Collect Turn 2 branch and verify turn2.txt arrived.
	col2, err := cl.CollectJob(ctx, wInfo, job.JobID, repoDir, "", false)
	if err != nil || !col2.HasCommits {
		t.Fatalf("CollectJob turn 2 failed: %+v, err=%v", col2, err)
	}
	turn2Content := runGit(t, repoDir, "show", col2.Branch+":turn2.txt")
	if turn2Content != "hello from worker turn 2" {
		t.Fatalf("unexpected turn2.txt content: %q", turn2Content)
	}

	// 8. Cleanup remote worktree & job metadata.
	if err := cl.DeleteJob(ctx, wInfo, job.JobID); err != nil {
		t.Fatalf("DeleteJob failed: %v", err)
	}
	if _, err := os.Stat(done2.WorktreePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected worktree %s to be deleted", done2.WorktreePath)
	}
}

func TestConcurrencyCapCancelAndSetupPolicy(t *testing.T) {
	slowAgy := writeFakeAgy(t, `
if [[ "${1:-}" == "--version" ]]; then echo "agy test"; exit 0; fi
echo '{"event":"init","conversation_id":"conv-slow"}'
sleep 30
`)

	wCfg := &config.WorkerConfig{
		Name:              "cap-worker",
		DataDir:           t.TempDir(),
		Token:             "tok-cap",
		MaxConcurrentJobs: 1,
		AllowSetupScripts: false,
		AgyBin:            slowAgy,
	}
	srv, err := worker.NewServer(wCfg)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	cl := client.New(&config.CoordinatorConfig{
		Token:   "tok-cap",
		Workers: []config.StaticWorkerEntry{{Name: "cap-worker", URL: ts.URL}},
	})
	ctx := context.Background()
	wInfo := &types.WorkerInfo{Name: "cap-worker", URL: ts.URL, Reachable: true, Trusted: true}

	repoDir := initTestRepo(t)
	repoInfo, err := gitops.InspectLocalRepo(ctx, repoDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cl.SyncRepo(ctx, wInfo, repoInfo, "bundle"); err != nil {
		t.Fatal(err)
	}

	// Setup script should be rejected when AllowSetupScripts=false.
	_, err = cl.CreateJob(ctx, wInfo, types.CreateJobRequest{
		RepoKey:      repoInfo.RepoKey,
		BaseSHA:      repoInfo.HeadSHA,
		Prompt:       "test",
		SetupCommand: "echo hi",
	})
	var apiErr *client.APIError
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed setup script, got %v", err)
	}

	// Job 1 occupies the single slot.
	j1, err := cl.CreateJob(ctx, wInfo, types.CreateJobRequest{
		RepoKey: repoInfo.RepoKey,
		BaseSHA: repoInfo.HeadSHA,
		Prompt:  "slow job",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Job 2 should receive 429 AT_CAPACITY.
	_, err = cl.CreateJob(ctx, wInfo, types.CreateJobRequest{
		RepoKey: repoInfo.RepoKey,
		BaseSHA: repoInfo.HeadSHA,
		Prompt:  "overflow job",
	})
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusTooManyRequests {
		t.Fatalf("expected 429 AT_CAPACITY, got %v", err)
	}

	// Cancel Job 1 and confirm terminal cancelled state quickly.
	if _, err := cl.CancelJob(ctx, wInfo, j1.JobID); err != nil {
		t.Fatalf("CancelJob failed: %v", err)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	rec, err := cl.WaitForJob(waitCtx, wInfo, j1.JobID, nil)
	if err != nil {
		t.Fatalf("WaitForJob after cancel failed: %v", err)
	}
	if rec.Status != types.JobStatusCancelled {
		t.Fatalf("expected cancelled status, got %s", rec.Status)
	}
}

func TestCrashRecoveryMarksRunningJobsFailed(t *testing.T) {
	dataDir := t.TempDir()
	jobDir := filepath.Join(dataDir, "jobs", "job-crashed-1")
	if err := os.MkdirAll(jobDir, 0o700); err != nil {
		t.Fatal(err)
	}
	rec := types.JobRecord{
		JobID:     "job-crashed-1",
		RepoKey:   "local/app",
		Branch:    "fleet/job-crashed-1",
		Status:    types.JobStatusRunning,
		CreatedAt: time.Now().UTC(),
	}
	b, _ := json.Marshal(rec)
	if err := os.WriteFile(filepath.Join(jobDir, "status.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	mgr, err := worker.NewManager(&config.WorkerConfig{DataDir: dataDir, MaxConcurrentJobs: 1, AgyBin: "true"})
	if err != nil {
		t.Fatal(err)
	}
	loaded, ok := mgr.GetJob("job-crashed-1")
	if !ok {
		t.Fatal("expected crashed job to be loaded")
	}
	if loaded.Status != types.JobStatusFailed || !strings.Contains(loaded.Error, "restarted") {
		t.Fatalf("expected failed recovery state, got %+v", loaded)
	}
}

func TestAutoSyncFallsBackToBundleWhenOriginUnavailable(t *testing.T) {
	wCfg := &config.WorkerConfig{
		Name:              "fallback-worker",
		DataDir:           t.TempDir(),
		Token:             "tok-fb",
		MaxConcurrentJobs: 1,
		AgyBin:            "true",
	}
	srv, err := worker.NewServer(wCfg)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	cl := client.New(&config.CoordinatorConfig{
		Token:            "tok-fb",
		DiscoverAllPeers: config.BoolPtr(false),
		Workers:          []config.StaticWorkerEntry{{Name: "fallback-worker", URL: ts.URL}},
	})
	ctx := context.Background()
	wInfo := &types.WorkerInfo{
		Name:      "fallback-worker",
		URL:       ts.URL,
		Reachable: true,
		Trusted:   true,
		Health:    &types.HealthResponse{OriginGitAuth: true},
	}

	repoDir := initTestRepo(t)
	runGit(t, repoDir, "remote", "add", "origin", "https://127.0.0.1:1/nonexistent/repo.git")
	repoInfo, err := gitops.InspectLocalRepo(ctx, repoDir)
	if err != nil {
		t.Fatal(err)
	}
	// Force HeadOnOrigin=true to exercise origin failure -> automatic bundle fallback.
	repoInfo.HeadOnOrigin = true

	mode, err := cl.SyncRepo(ctx, wInfo, repoInfo, "auto")
	if err != nil {
		t.Fatalf("expected auto sync to fall back to bundle cleanly, got err: %v", err)
	}
	if mode != "bundle" {
		t.Fatalf("expected mode=bundle after origin fallback, got %q", mode)
	}

	// Add a second local commit and verify incremental delta bundle works.
	if err := os.WriteFile(filepath.Join(repoDir, "extra.txt"), []byte("commit 2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repoDir, "add", "extra.txt")
	runGit(t, repoDir, "commit", "-m", "second local commit")
	repoInfo2, err := gitops.InspectLocalRepo(ctx, repoDir)
	if err != nil {
		t.Fatal(err)
	}
	mode2, err := cl.SyncRepo(ctx, wInfo, repoInfo2, "bundle")
	if err != nil || mode2 != "bundle" {
		t.Fatalf("incremental delta bundle failed: mode=%q err=%v", mode2, err)
	}
}

func TestStaticWorkerAliasAndPerWorkerTokenPreserved(t *testing.T) {
	// Worker reports --name "probe-worker" while coordinator configured alias "local" with per-worker token.
	wSrv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "probe-worker",
		DataDir:           t.TempDir(),
		Token:             "per-worker-secret",
		MaxConcurrentJobs: 2,
		AgyBin:            "true",
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(wSrv.Handler())
	defer ts.Close()

	cl := client.New(&config.CoordinatorConfig{
		Token:            "different-global-token",
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "local", URL: ts.URL, Token: "per-worker-secret"},
		},
	})
	ctx := context.Background()

	// Both alias "local", daemon name "probe-worker", and "auto" must resolve and authenticate with per-worker token.
	for _, selector := range []string{"local", "probe-worker", "auto"} {
		w, err := cl.SelectWorker(ctx, selector, nil, "", "")
		if err != nil {
			t.Fatalf("SelectWorker(%q) failed: %v", selector, err)
		}
		if _, err := cl.ListJobs(ctx, w); err != nil {
			t.Fatalf("ListJobs after SelectWorker(%q) failed (token mismatch?): %v", selector, err)
		}
	}
}

func TestUntrustedTailnetPeerNeverGetsTokenOrAutoSelection(t *testing.T) {
	// Rogue peer advertising 100 free slots on a fake tailnet.
	var capturedAuth string
	rogueSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a := r.Header.Get("Authorization"); a != "" {
			capturedAuth = a
		}
		_ = json.NewEncoder(w).Encode(types.HealthResponse{
			Status:            "ok",
			Name:              "rogue-peer",
			OS:                "linux",
			Arch:              "amd64",
			CPUs:              64,
			AgyAvailable:      true,
			MaxConcurrentJobs: 100,
			ActiveJobs:        0,
		})
	}))
	defer rogueSrv.Close()

	// Real trusted worker with only 1 slot.
	realSrv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "real-worker",
		DataDir:           t.TempDir(),
		Token:             "fleet-secret",
		MaxConcurrentJobs: 1,
		AgyBin:            "true",
	})
	if err != nil {
		t.Fatal(err)
	}
	realTS := httptest.NewServer(realSrv.Handler())
	defer realTS.Close()

	// Fake tailscale binary returning the rogue peer on its host:port.
	fakeBinDir := t.TempDir()
	rogueHostPort := strings.TrimPrefix(rogueSrv.URL, "http://")
	rogueHost, roguePort, _ := strings.Cut(rogueHostPort, ":")
	fakeTS := filepath.Join(fakeBinDir, "tailscale")
	script := "#!/usr/bin/env bash\ncat <<'EOF'\n{\"Peer\":{\"p1\":{\"HostName\":\"rogue-peer\",\"DNSName\":\"rogue-peer.ts.net.\",\"TailscaleIPs\":[\"" + rogueHost + "\"],\"OS\":\"linux\",\"Online\":true}}}\nEOF\n"
	if err := os.WriteFile(fakeTS, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", fakeBinDir+":"+os.Getenv("PATH"))

	// Default config (DiscoverAllPeers unset -> false): rogue peer is NEVER contacted at all.
	portInt := 0
	for _, ch := range roguePort {
		portInt = portInt*10 + int(ch-'0')
	}
	clDefault := client.New(&config.CoordinatorConfig{
		Token:       "fleet-secret",
		DefaultPort: portInt,
		Workers:     []config.StaticWorkerEntry{{Name: "real-worker", URL: realTS.URL}},
	})
	selected, err := clDefault.SelectWorker(context.Background(), "auto", nil, "", "")
	if err != nil || selected.Name != "real-worker" {
		t.Fatalf("expected real-worker, got %+v err=%v", selected, err)
	}
	if capturedAuth != "" {
		t.Fatalf("rogue peer captured Authorization header under default config: %q", capturedAuth)
	}

	// Even if discover_all_peers is explicitly opted into, untrusted peer must STILL never get token or win auto.
	clOptIn := client.New(&config.CoordinatorConfig{
		Token:            "fleet-secret",
		DefaultPort:      portInt,
		DiscoverAllPeers: config.BoolPtr(true),
		Workers:          []config.StaticWorkerEntry{{Name: "real-worker", URL: realTS.URL}},
	})
	selected2, err := clOptIn.SelectWorker(context.Background(), "auto", nil, "", "")
	if err != nil || selected2.Name != "real-worker" {
		t.Fatalf("expected real-worker even with discover_all_peers=true, got %+v err=%v", selected2, err)
	}
	if capturedAuth != "" {
		t.Fatalf("untrusted peer captured Authorization header during discovery: %q", capturedAuth)
	}
}

func TestShutdownTerminatesRunningJobs(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	slowAgy := writeFakeAgy(t, `
if [[ "${1:-}" == "--version" ]]; then echo "agy test"; exit 0; fi
echo $$ > "`+pidFile+`"
echo '{"event":"init","conversation_id":"conv-shut"}'
sleep 60
`)
	srv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "shut-worker",
		DataDir:           t.TempDir(),
		Token:             "tok-shut",
		MaxConcurrentJobs: 1,
		AgyBin:            slowAgy,
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	cl := client.New(&config.CoordinatorConfig{Token: "tok-shut"})
	wInfo := &types.WorkerInfo{Name: "shut-worker", URL: ts.URL, Reachable: true, Trusted: true}
	repoDir := initTestRepo(t)
	repoInfo, err := gitops.InspectLocalRepo(context.Background(), repoDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cl.SyncRepo(context.Background(), wInfo, repoInfo, "bundle"); err != nil {
		t.Fatal(err)
	}
	job, err := cl.CreateJob(context.Background(), wInfo, types.CreateJobRequest{
		RepoKey: repoInfo.RepoKey,
		BaseSHA: repoInfo.HeadSHA,
		Prompt:  "sleep",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Wait until child wrote its PID.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(pidFile); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if _, err := os.Stat(pidFile); err != nil {
		t.Fatal("child process never started")
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	srv.Manager().Shutdown(shutCtx)

	rec, ok := srv.Manager().GetJob(job.JobID)
	if !ok || !rec.Status.IsTerminal() || !strings.Contains(rec.Error, "worker shutdown") {
		t.Fatalf("expected job to be terminal with worker shutdown reason, got %+v", rec)
	}
}
