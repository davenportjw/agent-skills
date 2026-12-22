package worker

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/pack"
	"agy-fleet/internal/types"
)

const Version = "0.1.0"

type probeCache struct {
	mu            sync.Mutex
	checkedAt     time.Time
	agyVersion    string
	agyAvailable  bool
	originGitAuth bool
	gpu           string
	metal         bool
	toolchains    []string
	memMB         int64
}

type Server struct {
	cfg       *config.WorkerConfig
	mgr       *Manager
	startedAt time.Time
	probe     probeCache
	mux       *http.ServeMux
}

func NewServer(cfg *config.WorkerConfig) (*Server, error) {
	if cfg.Name == "" {
		host, _ := os.Hostname()
		cfg.Name = strings.Split(host, ".")[0]
	}
	mgr, err := NewManager(cfg)
	if err != nil {
		return nil, err
	}
	s := &Server{
		cfg:       cfg,
		mgr:       mgr,
		startedAt: time.Now().UTC(),
		mux:       http.NewServeMux(),
	}
	s.registerRoutes()
	return s, nil
}

func (s *Server) Manager() *Manager {
	return s.mgr
}

func (s *Server) Handler() http.Handler {
	return s.authMiddleware(s.mux)
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("/repos/", s.handleRepos)
	s.mux.HandleFunc("GET /jobs", s.handleListJobs)
	s.mux.HandleFunc("POST /jobs", s.handleCreateJob)
	s.mux.HandleFunc("GET /jobs/{id}", s.handleGetJob)
	s.mux.HandleFunc("GET /jobs/{id}/events", s.handleJobEvents)
	s.mux.HandleFunc("POST /jobs/{id}/continue", s.handleContinueJob)
	s.mux.HandleFunc("POST /jobs/{id}/cancel", s.handleCancelJob)
	s.mux.HandleFunc("GET /jobs/{id}/bundle", s.handleJobBundle)
	s.mux.HandleFunc("POST /jobs/{id}/push", s.handleJobPush)
	s.mux.HandleFunc("DELETE /jobs/{id}", s.handleDeleteJob)
}

func (s *Server) isAuthenticated(r *http.Request) bool {
	if s.cfg.InsecureNoAuth {
		return true
	}
	if s.cfg.Token != "" {
		auth := r.Header.Get("Authorization")
		if strings.HasPrefix(auth, "Bearer ") {
			got := strings.TrimPrefix(auth, "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1 {
				return true
			}
		}
	}
	if len(s.cfg.AllowedUsers) > 0 && isLoopbackRemote(r.RemoteAddr) {
		login := strings.TrimSpace(r.Header.Get("Tailscale-User-Login"))
		if login != "" {
			for _, allowed := range s.cfg.AllowedUsers {
				if strings.EqualFold(strings.TrimSpace(allowed), login) {
					return true
				}
			}
		}
	}
	return false
}

func (s *Server) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Allow unauthenticated GET /health so discovery probes never need to send bearer tokens to unverified peers.
		if r.Method == http.MethodGet && r.URL.Path == "/health" {
			next.ServeHTTP(w, r)
			return
		}
		if s.isAuthenticated(r) {
			next.ServeHTTP(w, r)
			return
		}
		writeError(w, http.StatusUnauthorized, "unauthorized", "UNAUTHORIZED")
	})
}

func isLoopbackRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	authed := s.isAuthenticated(r)
	if !authed {
		// Unauthenticated callers only receive minimal liveness metadata; hardware, repos, and auth capabilities require auth.
		writeJSON(w, http.StatusOK, types.HealthResponse{
			Status:       "ok",
			Name:         s.cfg.Name,
			AuthRequired: !s.cfg.InsecureNoAuth,
			Version:      Version,
		})
		return
	}

	agyVer, agyOK, gitAuth, gpu, metal, toolchains, memMB := s.cachedProbe(r.Context())
	host, _ := os.Hostname()
	diskFreeGB := diskFree(s.cfg.DataDir)

	var livePack *types.PackState
	if s.cfg.Pack != nil {
		cp := *s.cfg.Pack
		// Verify that every provisioned binary still exists in pack-bin.
		if s.cfg.DataDir != "" && (len(cp.Bins) > 0 || len(cp.Tools) > 0) {
			packBin := pack.PackBinDir(s.cfg.DataDir)
			allPresent := cp.Verified == nil || *cp.Verified
			expectedBins := cp.Bins
			if len(expectedBins) == 0 {
				for toolName := range cp.Tools {
					binName := toolName
					if toolName == "rust" {
						binName = "rustc"
					}
					expectedBins = append(expectedBins, binName)
				}
			}
			for _, binName := range expectedBins {
				if _, serr := os.Stat(packBin + string(os.PathSeparator) + binName); serr != nil {
					allPresent = false
					break
				}
			}
			cp.Verified = config.BoolPtr(allPresent)
		}
		livePack = &cp
	}

	resp := types.HealthResponse{
		Status:            "ok",
		Name:              s.cfg.Name,
		Hostname:          host,
		OS:                runtime.GOOS,
		Arch:              runtime.GOARCH,
		CPUs:              runtime.NumCPU(),
		MemoryMB:          memMB,
		DiskFreeGB:        diskFreeGB,
		GPU:               gpu,
		Metal:             metal,
		Tags:              s.cfg.Tags,
		Toolchains:        toolchains,
		Pack:              livePack,
		MaxBundleMB:       s.cfg.MaxBundleMB,
		AgyVersion:        agyVer,
		AgyAvailable:      agyOK,
		OriginGitAuth:     gitAuth,
		AllowSetupScripts: s.cfg.AllowSetupScripts,
		MaxConcurrentJobs: s.cfg.MaxConcurrentJobs,
		ActiveJobs:        s.mgr.ActiveJobCount(),
		CachedRepos:       gitops.ListCachedRepos(s.cfg.DataDir),
		AuthRequired:      !s.cfg.InsecureNoAuth,
		StartedAt:         s.startedAt,
		Version:           Version,
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) cachedProbe(ctx context.Context) (string, bool, bool, string, bool, []string, int64) {
	s.probe.mu.Lock()
	defer s.probe.mu.Unlock()
	if time.Since(s.probe.checkedAt) < 60*time.Second && !s.probe.checkedAt.IsZero() {
		return s.probe.agyVersion, s.probe.agyAvailable, s.probe.originGitAuth, s.probe.gpu, s.probe.metal, s.probe.toolchains, s.probe.memMB
	}

	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	// Check agy binary availability (including standard user/homebrew paths).
	agyBin := resolveAgyBinary(s.cfg.AgyBin)
	if out, err := exec.CommandContext(cctx, agyBin, "--version").CombinedOutput(); err == nil {
		s.probe.agyAvailable = true
		s.probe.agyVersion = firstLine(string(out))
	} else if _, lookErr := exec.LookPath(agyBin); lookErr == nil {
		s.probe.agyAvailable = true
		s.probe.agyVersion = "unknown"
	} else {
		s.probe.agyAvailable = false
		s.probe.agyVersion = ""
	}

	// Check whether worker can authenticate to GitHub via gh CLI.
	if err := exec.CommandContext(cctx, "gh", "auth", "status").Run(); err == nil {
		s.probe.originGitAuth = true
	} else {
		s.probe.originGitAuth = false
	}

	// Detect GPU (NVIDIA or Apple Silicon), Metal support, and available toolchains.
	s.probe.gpu = detectGPU(cctx)
	s.probe.metal = (runtime.GOOS == "darwin" && runtime.GOARCH == "arm64") || strings.Contains(strings.ToLower(s.probe.gpu), "metal")
	s.probe.toolchains = detectToolchains(cctx, s.cfg.DataDir)
	s.probe.memMB = detectMemoryMB(cctx)
	s.probe.checkedAt = time.Now()
	return s.probe.agyVersion, s.probe.agyAvailable, s.probe.originGitAuth, s.probe.gpu, s.probe.metal, s.probe.toolchains, s.probe.memMB
}

func detectToolchains(ctx context.Context, dataDir string) []string {
	hasCLT := runtime.GOOS != "darwin" || exec.CommandContext(ctx, "xcode-select", "-p").Run() == nil
	packBin := ""
	if dataDir != "" {
		packBin = pack.PackBinDir(dataDir)
	}
	var found []string
	for _, tc := range []struct{ bin, tag string }{
		{"go", "go"}, {"node", "node"}, {"python3", "python"}, {"uv", "uv"},
		{"cargo", "cargo"}, {"rustc", "rust"}, {"docker", "docker"},
		{"godot", "godot"}, {"playwright", "playwright"}, {"ffmpeg", "ffmpeg"},
	} {
		if packBin != "" {
			if st, err := os.Stat(packBin + string(os.PathSeparator) + tc.bin); err == nil && !st.IsDir() {
				found = append(found, tc.tag)
				continue
			}
		}
		if p, err := exec.LookPath(tc.bin); err == nil {
			if runtime.GOOS == "darwin" && strings.HasPrefix(p, "/usr/bin/") && !hasCLT {
				continue
			}
			found = append(found, tc.tag)
		}
	}
	return found
}

func detectGPU(ctx context.Context) string {
	if out, err := exec.CommandContext(ctx, "nvidia-smi", "--query-gpu=name", "--format=csv,noheader").Output(); err == nil {
		if line := firstLine(string(out)); line != "" {
			return line
		}
	}
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		if out, err := exec.CommandContext(ctx, "sysctl", "-n", "machdep.cpu.brand_string").Output(); err == nil {
			if line := firstLine(string(out)); line != "" {
				return line + " (Metal)"
			}
		}
		return "Apple Silicon (Metal)"
	}
	return ""
}

func detectMemoryMB(ctx context.Context) int64 {
	if runtime.GOOS == "darwin" {
		if out, err := exec.CommandContext(ctx, "sysctl", "-n", "hw.memsize").Output(); err == nil {
			if bytesVal, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64); err == nil {
				return bytesVal / (1024 * 1024)
			}
		}
	}
	if runtime.GOOS == "linux" {
		if data, err := os.ReadFile("/proc/meminfo"); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				if strings.HasPrefix(line, "MemTotal:") {
					fields := strings.Fields(line)
					if len(fields) >= 2 {
						if kb, err := strconv.ParseInt(fields[1], 10, 64); err == nil {
							return kb / 1024
						}
					}
				}
			}
		}
	}
	return 0
}

func diskFree(dir string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0
	}
	return int64(st.Bavail*uint64(st.Bsize)) / (1024 * 1024 * 1024)
}

func (s *Server) handleRepos(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/repos/")
	switch {
	case r.Method == http.MethodGet && strings.HasSuffix(trimmed, "/refs"):
		repoKey := strings.TrimSuffix(trimmed, "/refs")
		s.handleRepoRefs(w, r, repoKey)
	case r.Method == http.MethodPost && strings.HasSuffix(trimmed, "/sync"):
		repoKey := strings.TrimSuffix(trimmed, "/sync")
		s.handleRepoSync(w, r, repoKey)
	default:
		writeError(w, http.StatusNotFound, "not found", "NOT_FOUND")
	}
}

func (s *Server) handleRepoRefs(w http.ResponseWriter, r *http.Request, repoKey string) {
	bareDir, err := gitops.BareRepoPath(s.cfg.DataDir, repoKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_REPO_KEY")
		return
	}
	lk := s.mgr.RepoLock(repoKey)
	lk.Lock()
	refs, err := gitops.ListBareRefs(r.Context(), bareDir)
	lk.Unlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "GIT_ERROR")
		return
	}
	refs.RepoKey = repoKey
	writeJSON(w, http.StatusOK, refs)
}

func (s *Server) handleRepoSync(w http.ResponseWriter, r *http.Request, repoKey string) {
	bareDir, err := gitops.BareRepoPath(s.cfg.DataDir, repoKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_REPO_KEY")
		return
	}

	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "application/octet-stream") {
		baseSHA := strings.TrimSpace(r.URL.Query().Get("base_sha"))
		if err := types.ValidateGitSHA(baseSHA); err != nil {
			writeError(w, http.StatusBadRequest, err.Error(), "INVALID_BASE_SHA")
			return
		}
		maxBytes := s.cfg.MaxBundleMB << 20
		if maxBytes <= 0 {
			maxBytes = types.DefaultMaxBundleSize
		}
		tmpFile, err := os.CreateTemp("", "agy-fleet-upload-*.bundle")
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error(), "TEMPFILE_ERROR")
			return
		}
		tmpPath := tmpFile.Name()
		defer os.Remove(tmpPath)

		limited := io.LimitReader(r.Body, maxBytes+1)
		n, copyErr := io.Copy(tmpFile, limited)
		_ = tmpFile.Close()
		if copyErr != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("read bundle: %v", copyErr), "READ_ERROR")
			return
		}
		if n > maxBytes {
			writeError(w, http.StatusRequestEntityTooLarge, "bundle exceeds worker max_bundle_mb", "BUNDLE_TOO_LARGE")
			return
		}

		lk := s.mgr.RepoLock(repoKey)
		lk.Lock()
		err = gitops.UnbundleIntoBare(r.Context(), bareDir, tmpPath, baseSHA)
		lk.Unlock()
		if err != nil {
			code := "GIT_ERROR"
			status := http.StatusInternalServerError
			msg := err.Error()
			switch {
			case errors.Is(err, gitops.ErrInvalidBundle):
				code = "INVALID_BUNDLE"
				status = http.StatusBadRequest
				msg = "invalid or corrupt git bundle"
			case errors.Is(err, gitops.ErrBaseSHAMissing):
				code = "BASE_SHA_MISSING"
				status = http.StatusUnprocessableEntity
			}
			writeError(w, status, msg, code)
			return
		}

		writeJSON(w, http.StatusOK, types.SyncResponse{
			RepoKey: repoKey,
			BaseSHA: baseSHA,
			Mode:    "bundle",
			Synced:  true,
		})
		return
	}

	var req types.SyncOriginRequest
	if err := decodeJSON(r.Body, &req, 1<<20); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}
	if err := types.ValidateRemoteURL(req.RemoteURL); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_REMOTE_URL")
		return
	}
	if err := types.ValidateGitSHA(req.BaseSHA); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_BASE_SHA")
		return
	}
	lk := s.mgr.RepoLock(repoKey)
	lk.Lock()
	err = gitops.SyncOrigin(r.Context(), bareDir, req.RemoteURL, req.BaseSHA)
	lk.Unlock()
	if err != nil {
		if errors.Is(err, gitops.ErrBaseSHAMissing) {
			writeError(w, http.StatusUnprocessableEntity, err.Error(), "BASE_SHA_MISSING")
			return
		}
		writeError(w, http.StatusBadGateway, err.Error(), "ORIGIN_SYNC_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, types.SyncResponse{
		RepoKey: repoKey,
		BaseSHA: req.BaseSHA,
		Mode:    "origin",
		Synced:  true,
	})
}

func (s *Server) handleListJobs(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"jobs": s.mgr.ListJobs()})
}

func (s *Server) handleCreateJob(w http.ResponseWriter, r *http.Request) {
	var req types.CreateJobRequest
	if err := decodeJSON(r.Body, &req, 16<<20); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}
	rec, err := s.mgr.StartJob(req)
	if err != nil {
		switch {
		case errors.Is(err, ErrAtCapacity):
			writeError(w, http.StatusTooManyRequests, err.Error(), "AT_CAPACITY")
		case errors.Is(err, ErrSetupDisallowed):
			writeError(w, http.StatusForbidden, err.Error(), "SETUP_DISALLOWED")
		case errors.Is(err, gitops.ErrBaseSHAMissing):
			writeError(w, http.StatusUnprocessableEntity, err.Error(), "BASE_SHA_MISSING")
		default:
			writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JOB")
		}
		return
	}
	writeJSON(w, http.StatusCreated, rec)
}

func (s *Server) handleGetJob(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rec, ok := s.mgr.GetJob(id)
	if !ok {
		writeError(w, http.StatusNotFound, "job not found", "NOT_FOUND")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleJobEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rec, ch, unsub, ok := s.mgr.SubscribeJob(id)
	if !ok {
		writeError(w, http.StatusNotFound, "job not found", "NOT_FOUND")
		return
	}
	defer unsub()

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported", "STREAM_UNSUPPORTED")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	// Replay existing events from disk first (from TurnStartOffset unless ?all=true).
	replayAll := r.URL.Query().Get("all") == "true"
	if f, err := os.Open(s.mgr.EventsPath(id)); err == nil {
		if !replayAll && rec.TurnStartOffset > 0 {
			_, _ = f.Seek(rec.TurnStartOffset, io.SeekStart)
		}
		reader := bufio.NewReaderSize(f, 64*1024)
		for {
			line, readErr := reader.ReadBytes('\n')
			trimmed := strings.TrimRight(string(line), "\r\n")
			if trimmed != "" {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", trimmed)
				flusher.Flush()
			}
			if readErr != nil {
				break
			}
		}
		_ = f.Close()
	}

	if rec.Status.IsTerminal() {
		return
	}

	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
			if cur, exists := s.mgr.GetJob(id); !exists || cur.Status.IsTerminal() {
				return
			}
		case line := <-ch:
			_, _ = fmt.Fprintf(w, "data: %s\n\n", string(line))
			flusher.Flush()
			if strings.Contains(string(line), `"event":"fleet_done"`) {
				return
			}
		}
	}
}

func (s *Server) handleContinueJob(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req types.ContinueJobRequest
	if err := decodeJSON(r.Body, &req, 4<<20); err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JSON")
		return
	}
	rec, err := s.mgr.ContinueJob(id, req)
	if err != nil {
		switch {
		case errors.Is(err, ErrJobNotFound):
			writeError(w, http.StatusNotFound, err.Error(), "NOT_FOUND")
		case errors.Is(err, ErrAtCapacity):
			writeError(w, http.StatusTooManyRequests, err.Error(), "AT_CAPACITY")
		case errors.Is(err, ErrJobRunning):
			writeError(w, http.StatusConflict, err.Error(), "JOB_RUNNING")
		default:
			writeError(w, http.StatusBadRequest, err.Error(), "INVALID_REQUEST")
		}
		return
	}
	writeJSON(w, http.StatusAccepted, rec)
}

func (s *Server) handleCancelJob(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rec, err := s.mgr.CancelJob(id)
	if err != nil {
		if errors.Is(err, ErrJobNotFound) {
			writeError(w, http.StatusNotFound, err.Error(), "NOT_FOUND")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error(), "CANCEL_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) handleJobBundle(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rec, ok := s.mgr.GetJob(id)
	if !ok {
		writeError(w, http.StatusNotFound, "job not found", "NOT_FOUND")
		return
	}
	bareDir, err := gitops.BareRepoPath(s.cfg.DataDir, rec.RepoKey)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "INVALID_REPO_KEY")
		return
	}

	lk := s.mgr.RepoLock(rec.RepoKey)
	lk.Lock()
	bundlePath, hasCommits, err := gitops.CreateResultBundle(r.Context(), bareDir, rec.Branch, rec.BaseSHA)
	lk.Unlock()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "BUNDLE_FAILED")
		return
	}
	if !hasCommits {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	defer os.Remove(bundlePath)

	f, err := os.Open(bundlePath)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "BUNDLE_READ_FAILED")
		return
	}
	defer f.Close()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Agy-Fleet-Branch", rec.Branch)
	w.Header().Set("X-Agy-Fleet-Base-SHA", rec.BaseSHA)
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
}

func (s *Server) handleJobPush(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rec, ok := s.mgr.GetJob(id)
	if !ok {
		writeError(w, http.StatusNotFound, "job not found", "NOT_FOUND")
		return
	}
	var req types.PushRequest
	_ = decodeJSON(r.Body, &req, 1<<20)
	branch := req.Branch
	if branch == "" {
		branch = rec.Branch
	}
	if err := gitops.PushBranch(r.Context(), rec.WorktreePath, req.RemoteURL, branch); err != nil {
		writeError(w, http.StatusBadGateway, err.Error(), "PUSH_FAILED")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pushed": true, "branch": branch})
}

func (s *Server) handleDeleteJob(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.mgr.DeleteJob(r.Context(), id); err != nil {
		switch {
		case errors.Is(err, ErrInvalidInput):
			writeError(w, http.StatusBadRequest, err.Error(), "INVALID_JOB_ID")
		case errors.Is(err, ErrJobNotFound):
			writeError(w, http.StatusNotFound, err.Error(), "NOT_FOUND")
		case errors.Is(err, ErrJobRunning):
			writeError(w, http.StatusConflict, err.Error(), "JOB_RUNNING")
		default:
			writeError(w, http.StatusInternalServerError, err.Error(), "DELETE_FAILED")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "job_id": id})
}

func decodeJSON(r io.Reader, dst any, maxBytes int64) error {
	dec := json.NewDecoder(io.LimitReader(r, maxBytes))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg, code string) {
	writeJSON(w, status, types.ErrorResponse{Error: msg, Code: code})
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if idx := strings.IndexByte(s, '\n'); idx >= 0 {
		s = s[:idx]
	}
	return strings.TrimSpace(s)
}
