package client

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"agy-fleet/internal/gitops"
	"agy-fleet/internal/types"
)

// FanoutOptions configures a coordinated multi-worker fan-out batch.
type FanoutOptions struct {
	BatchID               string
	DefaultRepoPath       string
	DefaultPack           string
	DefaultTags           []string
	DefaultOS             string
	DefaultGPU            bool
	DefaultMinMemoryMB    int64
	DefaultSyncMode       string
	DefaultIncludeDirty   bool
	DefaultModel          string
	DefaultEffort         string
	DefaultMode           string
	DefaultSandbox        bool
	DefaultDangerously    bool
	DefaultSetupCommand   string
	DefaultRunEnvSetup    bool
	DefaultAutoCommit     bool
	DefaultTimeoutSeconds int
	MaxRetries            int
	RefreshInterval       time.Duration
	Wait                  bool
	Collect               bool
	Cleanup               bool
	CheckConflicts        bool
	ForceBranch           bool
	OnProgress            func(FanoutProgressEvent)
}

// FanoutProgressEvent reports lifecycle milestones for individual fan-out tasks.
type FanoutProgressEvent struct {
	Kind     string          `json:"kind"` // queued, dispatched, retry, done, failed, collected
	TaskID   string          `json:"task_id"`
	JobID    string          `json:"job_id,omitempty"`
	Worker   string          `json:"worker,omitempty"`
	SyncMode string          `json:"sync_mode,omitempty"`
	Attempt  int             `json:"attempt,omitempty"`
	Status   types.JobStatus `json:"status,omitempty"`
	Branch   string          `json:"branch,omitempty"`
	Commits  int             `json:"commits,omitempty"`
	Duration float64         `json:"duration_seconds,omitempty"`
	Error    string          `json:"error,omitempty"`
}

// FanoutTaskResult captures the outcome of one task in a fan-out batch.
type FanoutTaskResult struct {
	TaskID      string                 `json:"task_id"`
	JobID       string                 `json:"job_id,omitempty"`
	Worker      string                 `json:"worker,omitempty"`
	RepoKey     string                 `json:"repo_key,omitempty"`
	RepoPath    string                 `json:"repo_path,omitempty"`
	SyncMode    string                 `json:"sync_mode,omitempty"`
	Branch      string                 `json:"branch,omitempty"`
	Status      types.JobStatus        `json:"status"`
	Attempts    int                    `json:"attempts"`
	DurationSec float64                `json:"duration_seconds,omitempty"`
	Commits     int                    `json:"commits_ahead,omitempty"`
	HeadSHA     string                 `json:"head_sha,omitempty"`
	DiffStat    string                 `json:"diff_stat,omitempty"`
	Usage       types.TokenUsage       `json:"usage,omitempty"`
	Response    string                 `json:"response,omitempty"`
	Error       string                 `json:"error,omitempty"`
	Collected   *gitops.CollectSummary `json:"collected,omitempty"`
	WaitCommand string                 `json:"wait_command,omitempty"`
}

// FanoutSummary aggregates outcomes across a coordinated fan-out batch.
type FanoutSummary struct {
	BatchID        string                     `json:"batch_id"`
	Total          int                        `json:"total"`
	Succeeded      int                        `json:"succeeded"`
	Failed         int                        `json:"failed"`
	Running        int                        `json:"running,omitempty"`
	DurationSec    float64                    `json:"duration_seconds"`
	TotalTokens    int64                      `json:"total_tokens,omitempty"`
	Results        []FanoutTaskResult         `json:"results"`
	Conflicts      []gitops.MergeConflictPair `json:"conflicts,omitempty"`
	ConflictsClean *bool                      `json:"conflicts_clean,omitempty"`
}

type fanoutRepoBundle struct {
	info       *gitops.LocalRepoInfo
	dirtyPatch string
}

type workerSlot struct {
	key            string
	info           *types.WorkerInfo
	maxJobs        int
	baselineActive int
	reserved       int
	dispatched     int
	syncMu         sync.Mutex
	synced         map[string]string
}

func (s *workerSlot) freeSlots() int {
	free := s.maxJobs - (s.baselineActive + s.reserved)
	if free < 0 {
		return 0
	}
	return free
}

type preparedFanoutTask struct {
	index        int
	id           string
	raw          types.FanoutTask
	selector     types.WorkerSelector
	repo         *fanoutRepoBundle
	syncMode     string
	includeDirty bool
	model        string
	effort       string
	mode         string
	sandbox      bool
	dangerous    bool
	setupCmd     string
	runEnvSetup  bool
	autoCommit   bool
	timeoutSec   int
	targetBranch string
}

// Fanout schedules independent tasks across reachable trusted workers with centralized
// in-memory slot reservations, capability routing, work-stealing overflow queueing,
// automatic failover on transient dispatch errors, serial branch collection, and
// pairwise git merge-tree conflict detection.
func (c *Client) Fanout(ctx context.Context, tasks []types.FanoutTask, opts FanoutOptions) (*FanoutSummary, error) {
	if len(tasks) == 0 {
		return nil, errors.New("fanout requires at least one task")
	}

	started := time.Now()
	batchID := strings.TrimSpace(opts.BatchID)
	if batchID == "" {
		batchID = generateBatchID()
	} else if err := types.ValidateJobID(batchID); err != nil {
		return nil, fmt.Errorf("invalid batch_id %q: %w", batchID, err)
	}

	if opts.DefaultRepoPath == "" {
		opts.DefaultRepoPath = "."
	}
	if opts.DefaultSyncMode == "" {
		opts.DefaultSyncMode = c.cfg.DefaultSyncMode
		if opts.DefaultSyncMode == "" {
			opts.DefaultSyncMode = "auto"
		}
	}
	if opts.DefaultTimeoutSeconds <= 0 {
		opts.DefaultTimeoutSeconds = c.cfg.DefaultTimeoutSec
		if opts.DefaultTimeoutSeconds <= 0 {
			opts.DefaultTimeoutSeconds = int(types.DefaultJobTimeout.Seconds())
		}
	}
	if opts.MaxRetries < 0 {
		opts.MaxRetries = 0
	}
	if opts.RefreshInterval <= 0 {
		opts.RefreshInterval = 5 * time.Second
	}

	// 1. Validate tasks and inspect each distinct local repo once.
	prepared := make([]*preparedFanoutTask, len(tasks))
	seenIDs := make(map[string]string, len(tasks))
	seenBranches := make(map[string]string, len(tasks))
	repoCache := make(map[string]*fanoutRepoBundle)

	for i, t := range tasks {
		if strings.TrimSpace(t.Prompt) == "" {
			return nil, fmt.Errorf("task[%d] prompt is required", i)
		}
		id := sanitizeFanoutID(t.ID)
		if id == "" {
			id = fmt.Sprintf("task-%d", i+1)
		}
		idKey := strings.ToLower(id)
		if prevID, exists := seenIDs[idKey]; exists {
			return nil, fmt.Errorf("duplicate fanout task id %q (collides case-insensitively with %q)", id, prevID)
		}
		seenIDs[idKey] = id

		repoPath := strings.TrimSpace(t.RepoPath)
		if repoPath == "" {
			repoPath = opts.DefaultRepoPath
		}
		absRepo, err := filepath.Abs(repoPath)
		if err != nil {
			return nil, fmt.Errorf("task %q repo path %q: %w", id, repoPath, err)
		}

		includeDirty := opts.DefaultIncludeDirty
		if t.IncludeDirty != nil {
			includeDirty = *t.IncludeDirty
		}

		rb, ok := repoCache[absRepo]
		if !ok {
			info, err := gitops.InspectLocalRepo(ctx, absRepo)
			if err != nil {
				return nil, fmt.Errorf("task %q inspect repo %q: %w", id, repoPath, err)
			}
			rb = &fanoutRepoBundle{info: info}
			repoCache[absRepo] = rb
		}
		if includeDirty && rb.info.IsDirty && rb.dirtyPatch == "" {
			patch, err := gitops.CreateDirtyPatch(ctx, rb.info.RootDir)
			if err != nil {
				return nil, fmt.Errorf("task %q dirty patch: %w", id, err)
			}
			rb.dirtyPatch = patch
		}

		selTags := mergeTagSlices(opts.DefaultTags, t.Tags)
		selOS := strings.TrimSpace(t.OS)
		if selOS == "" {
			selOS = strings.TrimSpace(opts.DefaultOS)
		}
		selPack := strings.TrimSpace(t.Pack)
		if selPack == "" {
			selPack = strings.TrimSpace(opts.DefaultPack)
		}
		minMem := t.MinMemoryMB
		if minMem == 0 {
			minMem = opts.DefaultMinMemoryMB
		}
		if minMem < 0 {
			return nil, fmt.Errorf("task %q min_memory_mb must be non-negative", id)
		}

		targetBranch := strings.TrimSpace(t.Branch)
		if targetBranch == "" {
			targetBranch = fmt.Sprintf("fleet/%s/%s", batchID, id)
		}
		if err := types.ValidateGitRef(targetBranch); err != nil {
			return nil, fmt.Errorf("task %q invalid branch %q: %w", id, targetBranch, err)
		}
		branchKey := rb.info.RootDir + "\x00" + strings.ToLower(targetBranch)
		if prevTask, exists := seenBranches[branchKey]; exists {
			return nil, fmt.Errorf("task %q target branch %q collides with task %q (branch names must be unique case-insensitively per repo)", id, targetBranch, prevTask)
		}
		// Reject nested git ref prefix collisions (e.g. "fleet/a" and "fleet/a/b") before dispatching.
		lowerBranch := strings.ToLower(targetBranch)
		for existingKey, prevTask := range seenBranches {
			sepIdx := strings.IndexByte(existingKey, 0)
			if sepIdx <= 0 || existingKey[:sepIdx] != rb.info.RootDir {
				continue
			}
			other := existingKey[sepIdx+1:]
			if strings.HasPrefix(lowerBranch, other+"/") || strings.HasPrefix(other, lowerBranch+"/") {
				return nil, fmt.Errorf("task %q target branch %q conflicts as a nested git ref prefix with task %q", id, targetBranch, prevTask)
			}
		}
		seenBranches[branchKey] = id

		syncMode := strings.TrimSpace(t.SyncMode)
		if syncMode == "" {
			syncMode = opts.DefaultSyncMode
		}
		model := strings.TrimSpace(t.Model)
		if model == "" {
			model = opts.DefaultModel
		}
		effort := strings.TrimSpace(t.Effort)
		if effort == "" {
			effort = opts.DefaultEffort
		}
		mode := strings.TrimSpace(t.Mode)
		if mode == "" {
			mode = opts.DefaultMode
		}
		sandbox := opts.DefaultSandbox
		if t.Sandbox != nil {
			sandbox = *t.Sandbox
		}
		dangerous := opts.DefaultDangerously
		if t.DangerouslySkipPermissions != nil {
			dangerous = *t.DangerouslySkipPermissions
		}
		setupCmd := strings.TrimSpace(t.SetupCommand)
		if setupCmd == "" {
			setupCmd = opts.DefaultSetupCommand
		}
		runEnvSetup := opts.DefaultRunEnvSetup
		if t.RunEnvSetup != nil {
			runEnvSetup = *t.RunEnvSetup
		}
		autoCommit := opts.DefaultAutoCommit
		if t.AutoCommit != nil {
			autoCommit = *t.AutoCommit
		}
		timeoutSec := t.TimeoutSeconds
		if timeoutSec <= 0 {
			timeoutSec = opts.DefaultTimeoutSeconds
		}

		prepared[i] = &preparedFanoutTask{
			index: i,
			id:    id,
			raw:   t,
			selector: types.WorkerSelector{
				Name:        strings.TrimSpace(t.Worker),
				Pack:        selPack,
				Tags:        selTags,
				OS:          selOS,
				RequireGPU:  opts.DefaultGPU || t.GPU,
				MinMemoryMB: minMem,
			},
			repo:         rb,
			syncMode:     syncMode,
			includeDirty: includeDirty,
			model:        model,
			effort:       effort,
			mode:         mode,
			sandbox:      sandbox,
			dangerous:    dangerous,
			setupCmd:     setupCmd,
			runEnvSetup:  runEnvSetup,
			autoCommit:   autoCommit,
			timeoutSec:   timeoutSec,
			targetBranch: targetBranch,
		}
	}

	// 2. Discover reachable trusted workers and initialize slot pool.
	discovered := c.DiscoverWorkers(ctx)
	var poolMu sync.Mutex
	slots := make([]*workerSlot, 0, len(discovered))
	slotByKey := make(map[string]*workerSlot, len(discovered))
	addSlot := func(w *types.WorkerInfo) *workerSlot {
		key := strings.ToLower(w.Source + ":" + w.Name + ":" + w.URL)
		if existing, ok := slotByKey[key]; ok {
			return existing
		}
		maxJobs := 0
		active := 0
		if w.Health != nil {
			maxJobs = w.Health.MaxConcurrentJobs
			active = w.Health.ActiveJobs
		}
		s := &workerSlot{
			key:            key,
			info:           w,
			maxJobs:        maxJobs,
			baselineActive: active,
			synced:         make(map[string]string),
		}
		slots = append(slots, s)
		slotByKey[key] = s
		return s
	}
	for i := range discovered {
		w := discovered[i]
		addSlot(&w)
	}

	// Support explicit direct URL pins if any task specifies http(s)://...
	for _, pt := range prepared {
		wName := pt.selector.Name
		if strings.HasPrefix(wName, "http://") || strings.HasPrefix(wName, "https://") {
			norm := strings.TrimRight(wName, "/")
			already := false
			for _, s := range slots {
				if strings.EqualFold(s.info.URL, norm) {
					already = true
					break
				}
			}
			if !already {
				if h, err := c.ProbeHealth(ctx, norm, c.cfg.Token); err == nil {
					addSlot(&types.WorkerInfo{
						Name:      h.Name,
						Source:    "direct",
						URL:       norm,
						Online:    true,
						Reachable: true,
						Trusted:   true,
						AuthToken: c.cfg.Token,
						Health:    h,
					})
				}
			}
		}
	}

	emit := func(ev FanoutProgressEvent) {
		if opts.OnProgress != nil {
			opts.OnProgress(ev)
		}
	}

	// Helper: check if a worker slot is eligible for selector (ignoring current free slots).
	slotEligibleForTask := func(s *workerSlot, pt *preparedFanoutTask, excluded map[string]bool) error {
		if excluded != nil && excluded[s.key] {
			return errors.New("worker excluded after previous failure")
		}
		w := s.info
		if !w.Reachable {
			return fmt.Errorf("worker %q is not reachable: %s", w.Name, w.Error)
		}
		if !w.Trusted {
			return fmt.Errorf("worker %q is untrusted", w.Name)
		}
		if w.Health == nil || !w.Health.AgyAvailable {
			return fmt.Errorf("worker %q does not have agy available", w.Name)
		}
		if w.Source == "tag" && w.AuthToken == "" && strings.HasPrefix(w.URL, "http://") {
			return fmt.Errorf("tagged worker %q has no auth token over plain HTTP", w.Name)
		}
		if s.maxJobs <= 0 {
			return fmt.Errorf("worker %q reports 0 max_concurrent_jobs", w.Name)
		}
		return matchesSelector(w, pt.selector)
	}

	matchesNamedSlot := func(w *types.WorkerInfo, name string) bool {
		healthName := ""
		if w.Health != nil && w.Trusted {
			healthName = w.Health.Name
		}
		return strings.EqualFold(w.Name, name) ||
			(w.Alias != "" && strings.EqualFold(w.Alias, name)) ||
			(healthName != "" && strings.EqualFold(healthName, name)) ||
			strings.EqualFold(w.DNSName, name) ||
			w.TailscaleIP == name ||
			strings.EqualFold(w.URL, strings.TrimRight(name, "/"))
	}

	// Select and atomically reserve a free slot under poolMu, returning an immutable
	// snapshot of WorkerInfo so concurrent refreshHealth updates never race with SyncRepo.
	// Returns (slot, workerSnapshot, hasEligibleWorker, eligibleReason).
	reserveSlot := func(pt *preparedFanoutTask, excluded map[string]bool) (*workerSlot, *types.WorkerInfo, bool, string) {
		poolMu.Lock()
		defer poolMu.Unlock()

		name := pt.selector.Name
		if name != "" && !strings.EqualFold(name, "auto") {
			// Match static workers before tagged peers (same precedence as SelectWorkerWithSelector).
			var matched *workerSlot
			for _, pass := range []string{"static", "other"} {
				for _, s := range slots {
					isStatic := s.info.Source == "static"
					if (pass == "static" && !isStatic) || (pass == "other" && isStatic) {
						continue
					}
					if matchesNamedSlot(s.info, name) {
						matched = s
						break
					}
				}
				if matched != nil {
					break
				}
			}
			if matched == nil {
				return nil, nil, false, fmt.Sprintf("worker %q not found", name)
			}
			if err := slotEligibleForTask(matched, pt, excluded); err != nil {
				return nil, nil, false, err.Error()
			}
			if matched.freeSlots() <= 0 {
				return nil, nil, true, ""
			}
			matched.reserved++
			return matched, cloneWorkerInfo(matched.info), true, ""
		}

		var best *workerSlot
		bestScore := -1_000_000
		eligibleCount := 0
		wantsGPU := pt.selector.RequireGPU
		for _, t := range pt.selector.Tags {
			if strings.EqualFold(t, "gpu") || strings.EqualFold(t, "metal") || strings.EqualFold(t, "nvidia") {
				wantsGPU = true
				break
			}
		}

		for _, s := range slots {
			if slotEligibleForTask(s, pt, excluded) != nil {
				continue
			}
			eligibleCount++
			free := s.freeSlots()
			if free <= 0 {
				continue
			}
			w := s.info
			score := free*100 + w.Health.CPUs
			if pt.repo.info.RepoKey != "" {
				for _, cached := range w.Health.CachedRepos {
					if cached == pt.repo.info.RepoKey {
						score += 50
						break
					}
				}
			}
			hasGPU := w.Health.GPU != "" || w.Health.Metal
			if wantsGPU && hasGPU {
				score += 50
			} else if !wantsGPU && hasGPU {
				score -= 5000
			}
			if score > bestScore {
				bestScore = score
				best = s
			}
		}
		if eligibleCount == 0 {
			return nil, nil, false, "no reachable trusted worker matches the requested selector constraints"
		}
		if best == nil {
			return nil, nil, true, ""
		}
		best.reserved++
		return best, cloneWorkerInfo(best.info), true, ""
	}

	// Refresh live worker health so external jobs finishing on remote workers free slots.
	refreshHealth := func() {
		type refreshTarget struct {
			slot *workerSlot
			url  string
			tok  string
		}
		poolMu.Lock()
		targets := make([]refreshTarget, 0, len(slots))
		for _, s := range slots {
			if s.info.Trusted && s.info.Online {
				targets = append(targets, refreshTarget{
					slot: s,
					url:  s.info.URL,
					tok:  c.tokenForWorker(s.info),
				})
			}
		}
		poolMu.Unlock()

		var rwg sync.WaitGroup
		for _, tgt := range targets {
			t := tgt
			rwg.Add(1)
			go func() {
				defer rwg.Done()
				h, err := c.ProbeHealth(ctx, t.url, t.tok)
				if err != nil {
					return
				}
				poolMu.Lock()
				t.slot.info.Health = h
				t.slot.info.Reachable = true
				t.slot.maxJobs = h.MaxConcurrentJobs
				ext := h.ActiveJobs - t.slot.dispatched
				if ext < 0 {
					ext = 0
				}
				t.slot.baselineActive = ext
				poolMu.Unlock()
			}()
		}
		rwg.Wait()
	}

	// Sync a repo once per (worker, repoKey, baseSHA) under a per-worker mutex.
	syncRepoOnSlot := func(s *workerSlot, wSnap *types.WorkerInfo, pt *preparedFanoutTask) (string, error) {
		cacheKey := pt.repo.info.RepoKey + "@" + pt.repo.info.HeadSHA
		s.syncMu.Lock()
		defer s.syncMu.Unlock()
		if _, ok := s.synced[cacheKey]; ok {
			return "cached", nil
		}
		syncUsed, err := c.SyncRepo(ctx, wSnap, pt.repo.info, pt.syncMode)
		if err != nil {
			return "", err
		}
		s.synced[cacheKey] = syncUsed
		return syncUsed, nil
	}

	results := make([]FanoutTaskResult, len(prepared))
	resultWorkers := make([]*types.WorkerInfo, len(prepared))
	var resMu sync.Mutex

	type queueEntry struct {
		task     *preparedFanoutTask
		attempts int
		excluded map[string]bool
	}

	var queueMu sync.Mutex
	pending := make([]*queueEntry, len(prepared))
	for i, pt := range prepared {
		pending[i] = &queueEntry{task: pt, excluded: make(map[string]bool)}
	}
	inFlight := 0
	slotSignal := make(chan struct{}, 1)
	notifyScheduler := func() {
		select {
		case slotSignal <- struct{}{}:
		default:
		}
	}

	var wg sync.WaitGroup

	runEntryOnSlot := func(entry *queueEntry, slot *workerSlot, wSnap *types.WorkerInfo) {
		defer wg.Done()
		pt := entry.task
		attempt := entry.attempts
		dispatchedOnSlot := false

		releaseSlot := func(markFull bool) {
			poolMu.Lock()
			if slot.reserved > 0 {
				slot.reserved--
			}
			if dispatchedOnSlot && slot.dispatched > 0 {
				slot.dispatched--
			}
			if markFull && slot.maxJobs > 0 {
				// Worker rejected us with 429; avoid re-picking it until next refresh or slot release.
				if slot.baselineActive+slot.reserved < slot.maxJobs {
					slot.baselineActive = slot.maxJobs - slot.reserved
				}
			}
			poolMu.Unlock()
		}

		failFinal := func(errMsg string, jobRec *types.JobRecord, syncUsed string) {
			res := FanoutTaskResult{
				TaskID:   pt.id,
				Worker:   wSnap.Name,
				RepoKey:  pt.repo.info.RepoKey,
				RepoPath: pt.repo.info.RootDir,
				SyncMode: syncUsed,
				Branch:   pt.targetBranch,
				Status:   types.JobStatusFailed,
				Attempts: attempt,
				Error:    errMsg,
			}
			if jobRec != nil {
				res.JobID = jobRec.JobID
				res.Status = jobRec.Status
				res.DurationSec = jobRec.DurationSeconds
				res.Commits = jobRec.CommitsAhead
				res.HeadSHA = jobRec.HeadSHA
				res.DiffStat = jobRec.DiffStat
				res.Usage = jobRec.Usage
				res.Response = jobRec.Response
				if jobRec.Error != "" {
					res.Error = jobRec.Error
				}
			}
			resMu.Lock()
			results[pt.index] = res
			resultWorkers[pt.index] = wSnap
			resMu.Unlock()
			emit(FanoutProgressEvent{
				Kind:    "failed",
				TaskID:  pt.id,
				JobID:   res.JobID,
				Worker:  wSnap.Name,
				Attempt: attempt,
				Status:  res.Status,
				Error:   res.Error,
			})
		}

		tryRequeue := func(err error, stage string) bool {
			isAuto := pt.selector.Name == "" || strings.EqualFold(pt.selector.Name, "auto")
			if !opts.Wait || !isAuto || attempt > opts.MaxRetries || !isRetryableDispatchError(err) {
				return false
			}
			var apiErr *APIError
			isBusy := errors.As(err, &apiErr) && apiErr.Status == http.StatusTooManyRequests
			if !isBusy {
				entry.excluded[slot.key] = true
			}
			releaseSlot(isBusy)
			emit(FanoutProgressEvent{
				Kind:    "retry",
				TaskID:  pt.id,
				Worker:  wSnap.Name,
				Attempt: attempt,
				Error:   fmt.Sprintf("%s failed (%v); retrying on another slot", stage, err),
			})
			queueMu.Lock()
			pending = append(pending, entry)
			inFlight--
			queueMu.Unlock()
			notifyScheduler()
			return true
		}

		// Sync repo + start remote job.
		syncUsed, err := syncRepoOnSlot(slot, wSnap, pt)
		if err != nil {
			if tryRequeue(err, "sync") {
				return
			}
			releaseSlot(false)
			failFinal(fmt.Sprintf("sync repo %s to %s: %v", pt.repo.info.RepoKey, wSnap.Name, err), nil, "")
			queueMu.Lock()
			inFlight--
			queueMu.Unlock()
			notifyScheduler()
			return
		}

		var dirtyPatch string
		if pt.includeDirty {
			dirtyPatch = pt.repo.dirtyPatch
		}
		autoCommit := pt.autoCommit
		rec, err := c.CreateJob(ctx, wSnap, types.CreateJobRequest{
			RepoKey:                    pt.repo.info.RepoKey,
			BaseSHA:                    pt.repo.info.HeadSHA,
			DirtyPatch:                 dirtyPatch,
			Prompt:                     pt.raw.Prompt,
			Model:                      pt.model,
			Effort:                     pt.effort,
			Mode:                       pt.mode,
			Sandbox:                    pt.sandbox,
			DangerouslySkipPermissions: pt.dangerous,
			JSONSchema:                 pt.raw.JSONSchema,
			SetupCommand:               pt.setupCmd,
			RunEnvSetup:                pt.runEnvSetup,
			TimeoutSeconds:             pt.timeoutSec,
			AutoCommit:                 &autoCommit,
		})
		if err != nil {
			if tryRequeue(err, "dispatch") {
				return
			}
			releaseSlot(false)
			failFinal(err.Error(), nil, syncUsed)
			queueMu.Lock()
			inFlight--
			queueMu.Unlock()
			notifyScheduler()
			return
		}

		poolMu.Lock()
		slot.dispatched++
		dispatchedOnSlot = true
		poolMu.Unlock()

		emit(FanoutProgressEvent{
			Kind:     "dispatched",
			TaskID:   pt.id,
			JobID:    rec.JobID,
			Worker:   wSnap.Name,
			SyncMode: syncUsed,
			Attempt:  attempt,
			Status:   rec.Status,
		})

		if !opts.Wait {
			res := FanoutTaskResult{
				TaskID:      pt.id,
				JobID:       rec.JobID,
				Worker:      wSnap.Name,
				RepoKey:     pt.repo.info.RepoKey,
				RepoPath:    pt.repo.info.RootDir,
				SyncMode:    syncUsed,
				Branch:      pt.targetBranch,
				Status:      rec.Status,
				Attempts:    attempt,
				WaitCommand: fmt.Sprintf("~/.gemini/config/plugins/agy-fleet/bin/agy-fleet wait %s --worker %s", rec.JobID, wSnap.Name),
			}
			resMu.Lock()
			results[pt.index] = res
			resultWorkers[pt.index] = wSnap
			resMu.Unlock()
			// Keep slot reserved for remaining tasks in this non-blocking dispatch batch.
			queueMu.Lock()
			inFlight--
			queueMu.Unlock()
			notifyScheduler()
			return
		}

		finalRec, waitErr := c.WaitForJob(ctx, wSnap, rec.JobID, nil)
		releaseSlot(false)

		if waitErr != nil {
			failFinal(waitErr.Error(), finalRec, syncUsed)
		} else if finalRec.Status != types.JobStatusDone {
			msg := finalRec.Error
			if msg == "" {
				msg = fmt.Sprintf("job %s ended with status %s", finalRec.JobID, finalRec.Status)
			}
			failFinal(msg, finalRec, syncUsed)
		} else {
			res := FanoutTaskResult{
				TaskID:      pt.id,
				JobID:       finalRec.JobID,
				Worker:      wSnap.Name,
				RepoKey:     pt.repo.info.RepoKey,
				RepoPath:    pt.repo.info.RootDir,
				SyncMode:    syncUsed,
				Branch:      pt.targetBranch,
				Status:      finalRec.Status,
				Attempts:    attempt,
				DurationSec: finalRec.DurationSeconds,
				Commits:     finalRec.CommitsAhead,
				HeadSHA:     finalRec.HeadSHA,
				DiffStat:    finalRec.DiffStat,
				Usage:       finalRec.Usage,
				Response:    finalRec.Response,
			}
			resMu.Lock()
			results[pt.index] = res
			resultWorkers[pt.index] = wSnap
			resMu.Unlock()
			emit(FanoutProgressEvent{
				Kind:     "done",
				TaskID:   pt.id,
				JobID:    finalRec.JobID,
				Worker:   wSnap.Name,
				Attempt:  attempt,
				Status:   finalRec.Status,
				Commits:  finalRec.CommitsAhead,
				Duration: finalRec.DurationSeconds,
			})
		}

		queueMu.Lock()
		inFlight--
		queueMu.Unlock()
		notifyScheduler()
	}

	// 3. Central scheduler loop: dispatches tasks as slots are available, queueing overflow cleanly.
	ticker := time.NewTicker(opts.RefreshInterval)
	defer ticker.Stop()

	for {
		queueMu.Lock()
		if len(pending) == 0 && inFlight == 0 {
			queueMu.Unlock()
			break
		}
		var stillPending []*queueEntry
		dispatchedAny := false

		for _, entry := range pending {
			slot, wSnap, hasEligible, reason := reserveSlot(entry.task, entry.excluded)
			if slot != nil {
				entry.attempts++
				inFlight++
				dispatchedAny = true
				wg.Add(1)
				go runEntryOnSlot(entry, slot, wSnap)
				continue
			}
			if !hasEligible {
				// No worker in the fleet can ever satisfy this task — fail fast instead of hanging.
				resMu.Lock()
				results[entry.task.index] = FanoutTaskResult{
					TaskID:   entry.task.id,
					RepoKey:  entry.task.repo.info.RepoKey,
					RepoPath: entry.task.repo.info.RootDir,
					Branch:   entry.task.targetBranch,
					Status:   types.JobStatusFailed,
					Attempts: entry.attempts,
					Error:    reason,
				}
				resMu.Unlock()
				emit(FanoutProgressEvent{
					Kind:    "failed",
					TaskID:  entry.task.id,
					Attempt: entry.attempts,
					Status:  types.JobStatusFailed,
					Error:   reason,
				})
				continue
			}
			if !opts.Wait {
				// In async (non-blocking) mode, tasks exceeding immediate free capacity are reported cleanly.
				resMu.Lock()
				results[entry.task.index] = FanoutTaskResult{
					TaskID:   entry.task.id,
					RepoKey:  entry.task.repo.info.RepoKey,
					RepoPath: entry.task.repo.info.RootDir,
					Branch:   entry.task.targetBranch,
					Status:   types.JobStatusFailed,
					Attempts: entry.attempts,
					Error:    "no free worker slot available for async fanout (re-run with wait=true or `agy-fleet fanout --wait` to queue overflow)",
				}
				resMu.Unlock()
				continue
			}
			stillPending = append(stillPending, entry)
		}
		pending = stillPending
		remPending := len(pending)
		curInFlight := inFlight
		queueMu.Unlock()

		if remPending == 0 && curInFlight == 0 {
			break
		}
		if dispatchedAny && remPending > 0 {
			continue
		}

		select {
		case <-ctx.Done():
			// Fail remaining unstarted tasks on cancellation and wait for running goroutines to unwind.
			queueMu.Lock()
			for _, entry := range pending {
				resMu.Lock()
				results[entry.task.index] = FanoutTaskResult{
					TaskID:   entry.task.id,
					RepoKey:  entry.task.repo.info.RepoKey,
					RepoPath: entry.task.repo.info.RootDir,
					Branch:   entry.task.targetBranch,
					Status:   types.JobStatusCancelled,
					Attempts: entry.attempts,
					Error:    ctx.Err().Error(),
				}
				resMu.Unlock()
			}
			pending = nil
			queueMu.Unlock()
			wg.Wait()
			return buildFanoutSummary(batchID, started, results, nil, false), ctx.Err()
		case <-slotSignal:
		case <-ticker.C:
			if remPending > 0 {
				refreshHealth()
			}
		}
	}

	wg.Wait()

	// 4. Serial collection per local repo (eliminates concurrent git ref lock races).
	var conflicts []gitops.MergeConflictPair
	checkConflictsRan := false

	if opts.Wait && opts.Collect {
		collectedByRepo := make(map[string][]string)
		for i := range results {
			res := &results[i]
			w := resultWorkers[i]
			if res.Status != types.JobStatusDone || res.JobID == "" || w == nil {
				continue
			}
			summary, err := c.CollectJob(ctx, w, res.JobID, res.RepoPath, res.Branch, opts.ForceBranch)
			if err != nil {
				res.Status = types.JobStatusFailed
				res.Error = "collect failed: " + err.Error()
				continue
			}
			res.Collected = summary
			if summary.HasCommits {
				res.Branch = summary.Branch
				res.HeadSHA = summary.HeadSHA
				collectedByRepo[res.RepoPath] = append(collectedByRepo[res.RepoPath], summary.Branch)
			}
			emit(FanoutProgressEvent{
				Kind:    "collected",
				TaskID:  res.TaskID,
				JobID:   res.JobID,
				Worker:  res.Worker,
				Branch:  summary.Branch,
				Commits: res.Commits,
			})
			if opts.Cleanup {
				_ = c.DeleteJob(ctx, w, res.JobID)
			}
		}

		// 5. Pairwise merge-tree conflict check across collected branches in the same repo.
		if opts.CheckConflicts {
			repoRoots := make([]string, 0, len(collectedByRepo))
			for r := range collectedByRepo {
				repoRoots = append(repoRoots, r)
			}
			sort.Strings(repoRoots)
			pairsChecked := 0
			for _, repoRoot := range repoRoots {
				branches := collectedByRepo[repoRoot]
				for i := 0; i < len(branches); i++ {
					for j := i + 1; j < len(branches); j++ {
						pairsChecked++
						pair, err := gitops.CheckMergeTreeConflict(ctx, repoRoot, branches[i], branches[j])
						if err != nil {
							conflicts = append(conflicts, gitops.MergeConflictPair{
								BranchA: branches[i],
								BranchB: branches[j],
								Message: err.Error(),
							})
						} else if pair != nil {
							conflicts = append(conflicts, *pair)
						}
					}
				}
			}
			checkConflictsRan = pairsChecked > 0
		}
	}

	return buildFanoutSummary(batchID, started, results, conflicts, checkConflictsRan), nil
}

func cloneWorkerInfo(w *types.WorkerInfo) *types.WorkerInfo {
	if w == nil {
		return nil
	}
	cp := *w
	if w.Health != nil {
		h := *w.Health
		cp.Health = &h
	}
	return &cp
}

func buildFanoutSummary(batchID string, started time.Time, results []FanoutTaskResult, conflicts []gitops.MergeConflictPair, checkConflictsRan bool) *FanoutSummary {
	sum := &FanoutSummary{
		BatchID:     batchID,
		Total:       len(results),
		DurationSec: time.Since(started).Seconds(),
		Results:     results,
		Conflicts:   conflicts,
	}
	for _, r := range results {
		sum.TotalTokens += r.Usage.TotalTokens
		switch r.Status {
		case types.JobStatusDone:
			sum.Succeeded++
		case types.JobStatusFailed, types.JobStatusCancelled:
			sum.Failed++
		default:
			sum.Running++
		}
	}
	if checkConflictsRan {
		clean := len(conflicts) == 0
		sum.ConflictsClean = &clean
	}
	return sum
}

func isRetryableDispatchError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status == http.StatusTooManyRequests || apiErr.Status >= 500
	}
	return true
}

func generateBatchID() string {
	var b [3]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("fanout-%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(b[:]))
}

func sanitizeFanoutID(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), ".-")
	for strings.Contains(out, "..") {
		out = strings.ReplaceAll(out, "..", "-")
	}
	if len(out) > 48 {
		out = out[:48]
	}
	return out
}

func mergeTagSlices(base, extra []string) []string {
	if len(base) == 0 && len(extra) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(base)+len(extra))
	out := make([]string, 0, len(base)+len(extra))
	for _, list := range [][]string{base, extra} {
		for _, raw := range list {
			t := strings.TrimSpace(raw)
			key := strings.ToLower(t)
			if t == "" || seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, t)
		}
	}
	return out
}
