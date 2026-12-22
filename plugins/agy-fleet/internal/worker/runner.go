package worker

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/pack"
	"agy-fleet/internal/types"
)

var (
	ErrAtCapacity       = errors.New("worker at maximum concurrent jobs")
	ErrJobNotFound      = errors.New("job not found")
	ErrJobRunning       = errors.New("job is currently running")
	ErrSetupDisallowed  = errors.New("setup scripts are disabled on this worker")
	ErrNoConversationID = errors.New("job has no conversation_id to continue")
	ErrInvalidInput     = errors.New("invalid input")
)

type jobRuntime struct {
	mu          sync.Mutex
	record      types.JobRecord
	cancel      context.CancelFunc
	pid         int
	running     bool
	subscribers map[chan []byte]struct{}
}

func (jr *jobRuntime) snapshot() types.JobRecord {
	jr.mu.Lock()
	defer jr.mu.Unlock()
	cp := jr.record
	if len(jr.record.RecentSteps) > 0 {
		cp.RecentSteps = append([]types.StepSummary(nil), jr.record.RecentSteps...)
	}
	if len(jr.record.DirtyFiles) > 0 {
		cp.DirtyFiles = append([]string(nil), jr.record.DirtyFiles...)
	}
	return cp
}

func (jr *jobRuntime) broadcast(line []byte) {
	jr.mu.Lock()
	defer jr.mu.Unlock()
	cp := append([]byte(nil), line...)
	for ch := range jr.subscribers {
		select {
		case ch <- cp:
		default:
		}
	}
}

func (jr *jobRuntime) subscribe() (chan []byte, func()) {
	ch := make(chan []byte, 128)
	jr.mu.Lock()
	if jr.subscribers == nil {
		jr.subscribers = make(map[chan []byte]struct{})
	}
	jr.subscribers[ch] = struct{}{}
	jr.mu.Unlock()
	unsub := func() {
		jr.mu.Lock()
		delete(jr.subscribers, ch)
		jr.mu.Unlock()
	}
	return ch, unsub
}

type Manager struct {
	cfg       *config.WorkerConfig
	mu        sync.RWMutex
	jobs      map[string]*jobRuntime
	repoLocks map[string]*sync.Mutex
	sem       chan struct{}
	activeWG  sync.WaitGroup
}

func NewManager(cfg *config.WorkerConfig) (*Manager, error) {
	if err := os.MkdirAll(filepath.Join(cfg.DataDir, "jobs"), 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(cfg.DataDir, "repos"), 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(cfg.DataDir, "worktrees"), 0o700); err != nil {
		return nil, err
	}
	maxJobs := cfg.MaxConcurrentJobs
	if maxJobs <= 0 {
		maxJobs = types.DefaultMaxJobs
	}
	m := &Manager{
		cfg:       cfg,
		jobs:      make(map[string]*jobRuntime),
		repoLocks: make(map[string]*sync.Mutex),
		sem:       make(chan struct{}, maxJobs),
	}
	m.loadPersistedJobs()
	return m, nil
}

func (m *Manager) RepoLock(repoKey string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	lk, ok := m.repoLocks[repoKey]
	if !ok {
		lk = &sync.Mutex{}
		m.repoLocks[repoKey] = lk
	}
	return lk
}

func (m *Manager) ActiveJobCount() int {
	return len(m.sem)
}

func (m *Manager) jobDir(jobID string) string {
	return filepath.Join(m.cfg.DataDir, "jobs", jobID)
}

func (m *Manager) EventsPath(jobID string) string {
	return filepath.Join(m.jobDir(jobID), "events.ndjson")
}

func (m *Manager) loadPersistedJobs() {
	entries, err := os.ReadDir(filepath.Join(m.cfg.DataDir, "jobs"))
	if err != nil {
		return
	}
	now := time.Now().UTC()
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		statusPath := filepath.Join(m.cfg.DataDir, "jobs", ent.Name(), "status.json")
		data, err := os.ReadFile(statusPath)
		if err != nil {
			continue
		}
		var rec types.JobRecord
		if err := json.Unmarshal(data, &rec); err != nil || rec.JobID == "" {
			continue
		}
		if !rec.Status.IsTerminal() {
			rec.Status = types.JobStatusFailed
			rec.Error = "worker daemon restarted while job was in progress"
			rec.UpdatedAt = now
			rec.FinishedAt = &now
			_ = m.persistRecord(&rec)
		}
		m.jobs[rec.JobID] = &jobRuntime{
			record:      rec,
			subscribers: make(map[chan []byte]struct{}),
		}
	}
}

func (m *Manager) persistRecord(rec *types.JobRecord) error {
	dir := m.jobDir(rec.JobID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := filepath.Join(dir, "status.json.tmp")
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "status.json"))
}

func (m *Manager) ListJobs() []types.JobRecord {
	m.mu.RLock()
	list := make([]*jobRuntime, 0, len(m.jobs))
	for _, jr := range m.jobs {
		list = append(list, jr)
	}
	m.mu.RUnlock()

	out := make([]types.JobRecord, 0, len(list))
	for _, jr := range list {
		out = append(out, jr.snapshot())
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out
}

func (m *Manager) GetJob(jobID string) (types.JobRecord, bool) {
	m.mu.RLock()
	jr, ok := m.jobs[jobID]
	m.mu.RUnlock()
	if !ok {
		return types.JobRecord{}, false
	}
	return jr.snapshot(), true
}

func (m *Manager) SubscribeJob(jobID string) (types.JobRecord, chan []byte, func(), bool) {
	m.mu.RLock()
	jr, ok := m.jobs[jobID]
	m.mu.RUnlock()
	if !ok {
		return types.JobRecord{}, nil, nil, false
	}
	ch, unsub := jr.subscribe()
	return jr.snapshot(), ch, unsub, true
}

func newJobID() string {
	var rnd [3]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("job-%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(rnd[:]))
}

func (m *Manager) StartJob(req types.CreateJobRequest) (*types.JobRecord, error) {
	if err := types.ValidateRepoKey(req.RepoKey); err != nil {
		return nil, err
	}
	if err := types.ValidateGitSHA(req.BaseSHA); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return nil, errors.New("prompt is required")
	}
	if (req.SetupCommand != "" || req.RunEnvSetup) && !m.cfg.AllowSetupScripts {
		return nil, ErrSetupDisallowed
	}

	jobID := strings.TrimSpace(req.JobID)
	if jobID == "" {
		jobID = newJobID()
	}
	if err := types.ValidateJobID(jobID); err != nil {
		return nil, err
	}

	branch := strings.TrimSpace(req.Branch)
	if branch == "" {
		branch = "fleet/" + jobID
	}
	if err := types.ValidateGitRef(branch); err != nil {
		return nil, err
	}

	bareDir, err := gitops.BareRepoPath(m.cfg.DataDir, req.RepoKey)
	if err != nil {
		return nil, err
	}
	if !gitops.HasCommit(context.Background(), bareDir, req.BaseSHA) {
		return nil, gitops.ErrBaseSHAMissing
	}

	wtDir, err := gitops.WorktreePath(m.cfg.DataDir, jobID)
	if err != nil {
		return nil, err
	}

	select {
	case m.sem <- struct{}{}:
	default:
		return nil, ErrAtCapacity
	}

	now := time.Now().UTC()
	rec := types.JobRecord{
		JobID:        jobID,
		WorkerName:   m.cfg.Name,
		RepoKey:      req.RepoKey,
		Branch:       branch,
		BaseSHA:      req.BaseSHA,
		WorktreePath: wtDir,
		Prompt:       req.Prompt,
		Status:       types.JobStatusQueued,
		TurnCount:    1,
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	timeout := resolveTimeout(req.TimeoutSeconds)
	turnCtx, turnCancel := context.WithTimeout(context.Background(), timeout)

	m.mu.Lock()
	if _, exists := m.jobs[jobID]; exists {
		m.mu.Unlock()
		turnCancel()
		<-m.sem
		return nil, fmt.Errorf("job %q already exists", jobID)
	}
	jr := &jobRuntime{
		record:      rec,
		cancel:      turnCancel,
		running:     true,
		subscribers: make(map[chan []byte]struct{}),
	}
	m.jobs[jobID] = jr
	m.mu.Unlock()

	if err := m.persistRecord(&rec); err != nil {
		m.mu.Lock()
		delete(m.jobs, jobID)
		m.mu.Unlock()
		turnCancel()
		<-m.sem
		return nil, err
	}

	autoCommit := true
	if req.AutoCommit != nil {
		autoCommit = *req.AutoCommit
	}
	opts := turnOptions{
		prompt:                     req.Prompt,
		model:                      req.Model,
		effort:                     req.Effort,
		mode:                       req.Mode,
		sandbox:                    req.Sandbox,
		dangerouslySkipPermissions: req.DangerouslySkipPermissions,
		jsonSchema:                 req.JSONSchema,
		timeout:                    timeout,
		autoCommit:                 autoCommit,
		createWorktree:             true,
		bareDir:                    bareDir,
		dirtyPatch:                 req.DirtyPatch,
		setupCommand:               req.SetupCommand,
		runEnvSetup:                req.RunEnvSetup,
	}

	m.activeWG.Add(1)
	go m.executeTurn(jr, turnCtx, turnCancel, opts)
	snap := jr.snapshot()
	return &snap, nil
}

func (m *Manager) ContinueJob(jobID string, req types.ContinueJobRequest) (*types.JobRecord, error) {
	if err := types.ValidateJobID(jobID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return nil, errors.New("prompt is required")
	}

	m.mu.RLock()
	jr, ok := m.jobs[jobID]
	m.mu.RUnlock()
	if !ok {
		return nil, ErrJobNotFound
	}

	select {
	case m.sem <- struct{}{}:
	default:
		return nil, ErrAtCapacity
	}

	jr.mu.Lock()
	if jr.running {
		jr.mu.Unlock()
		<-m.sem
		return nil, ErrJobRunning
	}
	if jr.record.ConversationID == "" {
		jr.mu.Unlock()
		<-m.sem
		return nil, ErrNoConversationID
	}
	if _, err := os.Stat(jr.record.WorktreePath); err != nil {
		jr.mu.Unlock()
		<-m.sem
		return nil, fmt.Errorf("job worktree no longer exists: %w", err)
	}

	timeout := resolveTimeout(req.TimeoutSeconds)
	turnCtx, turnCancel := context.WithTimeout(context.Background(), timeout)

	var startOffset int64
	if fi, serr := os.Stat(m.EventsPath(jobID)); serr == nil {
		startOffset = fi.Size()
	}

	jr.running = true
	jr.cancel = turnCancel
	jr.record.Status = types.JobStatusRunning
	jr.record.TurnCount++
	jr.record.TurnStartOffset = startOffset
	jr.record.Error = ""
	jr.record.FinishedAt = nil
	jr.record.UpdatedAt = time.Now().UTC()
	convID := jr.record.ConversationID
	snap := jr.record
	jr.mu.Unlock()

	_ = m.persistRecord(&snap)

	autoCommit := true
	if req.AutoCommit != nil {
		autoCommit = *req.AutoCommit
	}
	opts := turnOptions{
		prompt:                     req.Prompt,
		model:                      req.Model,
		effort:                     req.Effort,
		mode:                       req.Mode,
		sandbox:                    req.Sandbox,
		dangerouslySkipPermissions: req.DangerouslySkipPermissions,
		jsonSchema:                 req.JSONSchema,
		timeout:                    timeout,
		autoCommit:                 autoCommit,
		conversationID:             convID,
	}

	m.activeWG.Add(1)
	go m.executeTurn(jr, turnCtx, turnCancel, opts)
	return &snap, nil
}

func (m *Manager) CancelJob(jobID string) (*types.JobRecord, error) {
	return m.cancelJobWithReason(jobID, "cancelled by coordinator")
}

func (m *Manager) cancelJobWithReason(jobID, reason string) (*types.JobRecord, error) {
	m.mu.RLock()
	jr, ok := m.jobs[jobID]
	m.mu.RUnlock()
	if !ok {
		return nil, ErrJobNotFound
	}

	jr.mu.Lock()
	cancel := jr.cancel
	pid := jr.pid
	running := jr.running
	if running {
		jr.record.Status = types.JobStatusCancelled
		jr.record.Error = reason
		jr.record.UpdatedAt = time.Now().UTC()
	}
	snap := jr.record
	jr.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if pid > 0 {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
		go func(pgid int) {
			time.Sleep(3 * time.Second)
			_ = syscall.Kill(-pgid, syscall.SIGKILL)
		}(pid)
	}
	_ = m.persistRecord(&snap)
	return &snap, nil
}

func (m *Manager) DeleteJob(ctx context.Context, jobID string) error {
	if err := types.ValidateJobID(jobID); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	m.mu.RLock()
	jr, ok := m.jobs[jobID]
	m.mu.RUnlock()
	if !ok {
		return ErrJobNotFound
	}

	jr.mu.Lock()
	if jr.running {
		jr.mu.Unlock()
		return ErrJobRunning
	}
	rec := jr.record
	jr.mu.Unlock()

	bareDir, err := gitops.BareRepoPath(m.cfg.DataDir, rec.RepoKey)
	if err == nil {
		lk := m.RepoLock(rec.RepoKey)
		lk.Lock()
		_ = gitops.RemoveWorktree(ctx, bareDir, rec.WorktreePath, rec.Branch)
		lk.Unlock()
	}

	_ = os.RemoveAll(m.jobDir(jobID))
	m.mu.Lock()
	delete(m.jobs, jobID)
	m.mu.Unlock()
	return nil
}

// Shutdown cancels all running jobs, terminates their child process groups, and waits briefly for cleanup.
func (m *Manager) Shutdown(ctx context.Context) {
	m.mu.RLock()
	var runningIDs []string
	var pgids []int
	for id, jr := range m.jobs {
		jr.mu.Lock()
		if jr.running {
			runningIDs = append(runningIDs, id)
			if jr.pid > 0 {
				pgids = append(pgids, jr.pid)
			}
		}
		jr.mu.Unlock()
	}
	m.mu.RUnlock()

	for _, id := range runningIDs {
		_, _ = m.cancelJobWithReason(id, "cancelled: worker shutdown")
	}

	done := make(chan struct{})
	go func() {
		m.activeWG.Wait()
		close(done)
	}()

	select {
	case <-done:
		return
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
	}
	for _, pid := range pgids {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
}

// StartGC periodically prunes worktrees of finished jobs older than WorktreeTTLHours.
func (m *Manager) StartGC(ctx context.Context) {
	ttl := time.Duration(m.cfg.WorktreeTTLHours) * time.Hour
	if ttl <= 0 {
		ttl = types.DefaultWorktreeTTL
	}
	ticker := time.NewTicker(30 * time.Minute)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.pruneExpiredWorktrees(ctx, ttl)
			}
		}
	}()
}

func (m *Manager) pruneExpiredWorktrees(ctx context.Context, ttl time.Duration) {
	cutoff := time.Now().UTC().Add(-ttl)
	for _, rec := range m.ListJobs() {
		if !rec.Status.IsTerminal() || rec.FinishedAt == nil || rec.FinishedAt.After(cutoff) {
			continue
		}
		if rec.WorktreePath == "" {
			continue
		}
		if _, err := os.Stat(rec.WorktreePath); err != nil {
			continue
		}
		bareDir, err := gitops.BareRepoPath(m.cfg.DataDir, rec.RepoKey)
		if err != nil {
			continue
		}
		lk := m.RepoLock(rec.RepoKey)
		lk.Lock()
		_ = gitops.RemoveWorktree(ctx, bareDir, rec.WorktreePath, "")
		lk.Unlock()
	}
}

type turnOptions struct {
	prompt                     string
	model                      string
	effort                     string
	mode                       string
	sandbox                    bool
	dangerouslySkipPermissions bool
	jsonSchema                 string
	timeout                    time.Duration
	autoCommit                 bool
	createWorktree             bool
	bareDir                    string
	dirtyPatch                 string
	setupCommand               string
	runEnvSetup                bool
	conversationID             string
}

func resolveTimeout(sec int) time.Duration {
	if sec <= 0 {
		return types.DefaultJobTimeout
	}
	return time.Duration(sec) * time.Second
}

func (m *Manager) executeTurn(jr *jobRuntime, ctx context.Context, cancel context.CancelFunc, opts turnOptions) {
	defer func() {
		cancel()
		<-m.sem
		m.activeWG.Done()
	}()

	startTime := time.Now().UTC()

	jr.mu.Lock()
	jobID := jr.record.JobID
	repoKey := jr.record.RepoKey
	wtDir := jr.record.WorktreePath
	branch := jr.record.Branch
	baseSHA := jr.record.BaseSHA
	alreadyCancelled := jr.record.Status == types.JobStatusCancelled || ctx.Err() != nil
	jr.mu.Unlock()

	fail := func(msg string, exitCode int) {
		now := time.Now().UTC()
		jr.mu.Lock()
		if jr.record.Status != types.JobStatusCancelled {
			jr.record.Status = types.JobStatusFailed
			jr.record.Error = msg
		}
		jr.record.ExitCode = exitCode
		jr.record.UpdatedAt = now
		jr.record.FinishedAt = &now
		jr.record.DurationSeconds = now.Sub(startTime).Seconds()
		jr.running = false
		jr.cancel = nil
		jr.pid = 0
		snap := jr.record
		jr.mu.Unlock()
		_ = m.persistRecord(&snap)
		m.emitSynthetic(jr, "fleet_done", string(snap.Status), snap.Error)
	}

	if alreadyCancelled {
		fail("cancelled by coordinator", 130)
		return
	}

	if opts.createWorktree {
		m.setStatus(jr, types.JobStatusSyncing)
		lk := m.RepoLock(repoKey)
		lk.Lock()
		err := gitops.CreateWorktree(ctx, opts.bareDir, wtDir, branch, baseSHA, opts.dirtyPatch)
		lk.Unlock()
		if err != nil {
			fail(err.Error(), 1)
			return
		}
	}

	// Optional setup phase (.agents/environment.json or explicit setupCommand).
	setupCmd := strings.TrimSpace(opts.setupCommand)
	if setupCmd == "" && opts.runEnvSetup {
		setupCmd = readEnvInstallCmd(wtDir)
	}
	if setupCmd != "" {
		m.setStatus(jr, types.JobStatusSetup)
		m.emitSynthetic(jr, "fleet_setup", "running", setupCmd)
		cmd := exec.CommandContext(ctx, "sh", "-c", setupCmd)
		cmd.Dir = wtDir
		cmd.Env = pack.BuildPackChildEnv(os.Environ(), m.cfg.DataDir, m.cfg.PackEnv)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		out, err := cmd.CombinedOutput()
		if err != nil {
			tail := tailString(string(out), 4096)
			jr.mu.Lock()
			jr.record.StderrTail = tail
			jr.mu.Unlock()
			fail(fmt.Sprintf("setup command failed: %v", err), exitCodeOf(err))
			return
		}
	}

	m.setStatus(jr, types.JobStatusRunning)

	args := []string{"-p", opts.prompt, "--output-format", "stream-json"}
	if opts.conversationID != "" {
		args = append(args, "--conversation", opts.conversationID)
	}
	if opts.model != "" {
		args = append(args, "--model", opts.model)
	}
	if opts.effort != "" {
		args = append(args, "--effort", opts.effort)
	}
	if opts.mode != "" {
		args = append(args, "--mode", opts.mode)
	}
	if opts.sandbox {
		args = append(args, "--sandbox")
	}
	if opts.dangerouslySkipPermissions {
		args = append(args, "--dangerously-skip-permissions")
	}
	if opts.jsonSchema != "" {
		args = append(args, "--json-schema", opts.jsonSchema)
	}
	if opts.timeout > 0 {
		args = append(args, "--print-timeout", opts.timeout.Round(time.Second).String())
	}

	agyPath := resolveAgyBinary(m.cfg.AgyBin)
	cmd := exec.CommandContext(ctx, agyPath, args...)
	cmd.Dir = wtDir
	cmd.Env = pack.BuildPackChildEnv(os.Environ(), m.cfg.DataDir, m.cfg.PackEnv)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		fail(fmt.Sprintf("stdout pipe: %v", err), 1)
		return
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		fail(fmt.Sprintf("stderr pipe: %v", err), 1)
		return
	}

	eventsFile, err := os.OpenFile(m.EventsPath(jobID), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		fail(fmt.Sprintf("open events log: %v", err), 1)
		return
	}
	defer eventsFile.Close()

	stderrFile, err := os.OpenFile(filepath.Join(m.jobDir(jobID), "stderr.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		fail(fmt.Sprintf("open stderr log: %v", err), 1)
		return
	}
	defer stderrFile.Close()

	if err := cmd.Start(); err != nil {
		fail(fmt.Sprintf("start %s: %v", m.cfg.AgyBin, err), 1)
		return
	}

	jr.mu.Lock()
	jr.pid = cmd.Process.Pid
	jr.mu.Unlock()

	var stderrBuf bytes.Buffer
	var stderrWG sync.WaitGroup
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		mw := io.MultiWriter(stderrFile, &boundedBuffer{buf: &stderrBuf, max: 16384})
		_, _ = io.Copy(mw, stderrPipe)
	}()

	reader := bufio.NewReaderSize(stdoutPipe, 64*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimRight(line, "\r\n")
			if len(trimmed) > 0 {
				_, _ = eventsFile.Write(trimmed)
				_, _ = eventsFile.Write([]byte("\n"))
				m.applyStreamEvent(jr, trimmed)
				jr.broadcast(trimmed)
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				_, _ = fmt.Fprintf(stderrFile, "stdout read error: %v\n", readErr)
			}
			break
		}
	}

	stderrWG.Wait()
	waitErr := cmd.Wait()

	// Finalize worktree git state even if agy returned non-zero so partial work/diff is visible.
	fin, finErr := gitops.FinalizeWorktree(context.Background(), wtDir, jobID, baseSHA, opts.autoCommit)

	now := time.Now().UTC()
	jr.mu.Lock()
	if fin != nil {
		jr.record.HeadSHA = fin.HeadSHA
		jr.record.CommitsAhead = fin.CommitsAhead
		jr.record.DiffStat = fin.DiffStat
		jr.record.DirtyFiles = fin.DirtyFiles
		jr.record.AutoCommitted = jr.record.AutoCommitted || fin.AutoCommitted
	}
	if stderrBuf.Len() > 0 {
		jr.record.StderrTail = tailString(stderrBuf.String(), 4096)
	}
	jr.record.UpdatedAt = now
	jr.record.FinishedAt = &now
	jr.record.DurationSeconds = now.Sub(startTime).Seconds()
	jr.running = false
	jr.cancel = nil
	jr.pid = 0

	if jr.record.Status == types.JobStatusCancelled || errors.Is(ctx.Err(), context.Canceled) {
		jr.record.Status = types.JobStatusCancelled
		if jr.record.Error == "" {
			jr.record.Error = "cancelled"
		}
		jr.record.ExitCode = exitCodeOf(waitErr)
	} else if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		jr.record.Status = types.JobStatusFailed
		jr.record.Error = fmt.Sprintf("job timed out after %s", opts.timeout)
		jr.record.ExitCode = 124
	} else if waitErr != nil {
		jr.record.Status = types.JobStatusFailed
		jr.record.ExitCode = exitCodeOf(waitErr)
		if jr.record.Error == "" {
			jr.record.Error = fmt.Sprintf("agy exited with code %d", jr.record.ExitCode)
		}
	} else if finErr != nil {
		jr.record.Status = types.JobStatusFailed
		jr.record.Error = finErr.Error()
		jr.record.ExitCode = 1
	} else if jr.record.Error != "" {
		jr.record.Status = types.JobStatusFailed
		jr.record.ExitCode = 1
	} else {
		jr.record.Status = types.JobStatusDone
		jr.record.ExitCode = 0
	}
	snap := jr.record
	jr.mu.Unlock()

	_ = m.persistRecord(&snap)
	m.emitSynthetic(jr, "fleet_done", string(snap.Status), snap.Error)
}

func (m *Manager) setStatus(jr *jobRuntime, st types.JobStatus) {
	jr.mu.Lock()
	if jr.record.Status == types.JobStatusCancelled {
		jr.mu.Unlock()
		return
	}
	jr.record.Status = st
	jr.record.UpdatedAt = time.Now().UTC()
	snap := jr.record
	jr.mu.Unlock()
	_ = m.persistRecord(&snap)
}

func resolveAgyBinary(configured string) string {
	if configured != "" && configured != "agy" {
		return configured
	}
	if p, err := exec.LookPath("agy"); err == nil {
		return p
	}
	home, _ := os.UserHomeDir()
	candidates := []string{
		filepath.Join(home, ".local", "bin", "agy"),
		"/opt/homebrew/bin/agy",
		"/usr/local/bin/agy",
		"/usr/bin/agy",
	}
	for _, c := range candidates {
		if c != "" {
			if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
				return c
			}
		}
	}
	if configured != "" {
		return configured
	}
	return "agy"
}

func (m *Manager) emitSynthetic(jr *jobRuntime, event, status, detail string) {
	payload, _ := json.Marshal(map[string]any{
		"event":     event,
		"job_id":    jr.record.JobID,
		"status":    status,
		"detail":    detail,
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	})
	if f, err := os.OpenFile(m.EventsPath(jr.record.JobID), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		_, _ = f.Write(payload)
		_, _ = f.Write([]byte("\n"))
		_ = f.Close()
	}
	jr.broadcast(payload)
}

type streamEnvelope struct {
	Event          string `json:"event"`
	ConversationID string `json:"conversation_id"`
	StepUpdate     *struct {
		ConversationID string `json:"conversation_id"`
		StepIndex      int    `json:"step_index"`
		State          string `json:"state"`
		StepType       string `json:"step_type"`
		ToolName       string `json:"tool_name"`
		TextDelta      string `json:"text_delta"`
	} `json:"step_update"`
	Result *struct {
		ConversationID   string           `json:"conversation_id"`
		Status           string           `json:"status"`
		Response         string           `json:"response"`
		Error            string           `json:"error"`
		StructuredOutput any              `json:"structured_output"`
		Usage            types.TokenUsage `json:"usage"`
	} `json:"result"`
}

func (m *Manager) applyStreamEvent(jr *jobRuntime, raw []byte) {
	var env streamEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return
	}
	now := time.Now().UTC()
	var persist bool

	jr.mu.Lock()
	if env.ConversationID != "" {
		jr.record.ConversationID = env.ConversationID
		persist = true
	}
	switch env.Event {
	case "init":
		jr.record.RecentSteps = appendStep(jr.record.RecentSteps, types.StepSummary{
			Timestamp: now,
			Event:     "init",
			Summary:   "conversation initialized",
		})
		persist = true
	case "step_update":
		if su := env.StepUpdate; su != nil {
			if su.ConversationID != "" {
				jr.record.ConversationID = su.ConversationID
			}
			// Record tool transitions and completed steps without flooding on token deltas.
			if su.StepType == "tool" || su.State == "DONE" {
				summary := su.StepType
				if su.ToolName != "" {
					summary = su.ToolName
				} else if su.TextDelta != "" {
					summary = truncate(strings.TrimSpace(su.TextDelta), 140)
				}
				jr.record.RecentSteps = appendStep(jr.record.RecentSteps, types.StepSummary{
					Timestamp: now,
					Event:     "step_update",
					StepIndex: su.StepIndex,
					StepType:  su.StepType,
					State:     su.State,
					ToolName:  su.ToolName,
					Summary:   summary,
				})
			}
		}
	case "result":
		if r := env.Result; r != nil {
			if r.ConversationID != "" {
				jr.record.ConversationID = r.ConversationID
			}
			jr.record.Response = r.Response
			jr.record.StructuredOutput = r.StructuredOutput
			jr.record.Usage = r.Usage
			if r.Error != "" {
				jr.record.Error = r.Error
			} else if r.Status != "" && !strings.EqualFold(r.Status, "SUCCESS") {
				jr.record.Error = "agy result status: " + r.Status
			}
			persist = true
		}
	}
	jr.record.UpdatedAt = now
	snap := jr.record
	jr.mu.Unlock()

	if persist {
		_ = m.persistRecord(&snap)
	}
}

func appendStep(steps []types.StepSummary, s types.StepSummary) []types.StepSummary {
	steps = append(steps, s)
	if len(steps) > 40 {
		steps = steps[len(steps)-40:]
	}
	return steps
}

func readEnvInstallCmd(worktreeDir string) string {
	data, err := os.ReadFile(filepath.Join(worktreeDir, ".agents", "environment.json"))
	if err != nil {
		return ""
	}
	var envCfg struct {
		Install string `json:"install"`
	}
	if err := json.Unmarshal(data, &envCfg); err != nil {
		return ""
	}
	return strings.TrimSpace(envCfg.Install)
}

func exitCodeOf(err error) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode()
	}
	return 1
}

func tailString(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[len(s)-max:]
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "..."
}

type boundedBuffer struct {
	buf *bytes.Buffer
	max int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if b.buf.Len()+len(p) > b.max {
		overflow := b.buf.Len() + len(p) - b.max
		if overflow >= b.buf.Len() {
			b.buf.Reset()
		} else {
			b.buf.Next(overflow)
		}
		if len(p) > b.max {
			p = p[len(p)-b.max:]
		}
	}
	b.buf.Write(p)
	return len(p), nil
}
