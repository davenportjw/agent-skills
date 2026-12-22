package client

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/tailscale"
	"agy-fleet/internal/types"
)

type APIError struct {
	Status int
	Code   string
	Msg    string
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("worker HTTP %d (%s): %s", e.Status, e.Code, e.Msg)
	}
	return fmt.Sprintf("worker HTTP %d: %s", e.Status, e.Msg)
}

type Client struct {
	cfg        *config.CoordinatorConfig
	httpClient *http.Client
}

func New(cfg *config.CoordinatorConfig) *Client {
	return &Client{
		cfg: cfg,
		httpClient: &http.Client{
			Timeout: 60 * time.Second,
		},
	}
}

func (c *Client) tokenForWorker(w *types.WorkerInfo) string {
	if w == nil || !w.Trusted {
		return ""
	}
	if w.AuthToken != "" {
		return w.AuthToken
	}
	// Only resolve static per-worker tokens for candidates that actually came from static config.
	if w.Source == "static" || w.Alias != "" {
		for _, sw := range c.cfg.Workers {
			if (w.Alias != "" && strings.EqualFold(sw.Name, w.Alias)) ||
				(w.Source == "static" && strings.EqualFold(sw.Name, w.Name)) {
				if sw.Token != "" {
					return sw.Token
				}
				return c.cfg.Token
			}
		}
	}
	return c.cfg.Token
}

func (c *Client) doJSON(ctx context.Context, method, baseURL, path, token string, body any, out any) error {
	return c.doJSONWithClient(ctx, c.httpClient, method, baseURL, path, token, body, out)
}

func (c *Client) doJSONWithClient(ctx context.Context, hc *http.Client, method, baseURL, path, token string, body any, out any) error {
	var bodyReader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(baseURL, "/")+path, bodyReader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		return parseAPIError(resp)
	}
	if out != nil && resp.StatusCode != http.StatusNoContent {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

func parseAPIError(resp *http.Response) error {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	var er types.ErrorResponse
	if json.Unmarshal(raw, &er) == nil && er.Error != "" {
		return &APIError{Status: resp.StatusCode, Code: er.Code, Msg: er.Error}
	}
	return &APIError{Status: resp.StatusCode, Msg: strings.TrimSpace(string(raw))}
}

// ProbeHealth queries GET /health with a short timeout.
func (c *Client) ProbeHealth(ctx context.Context, baseURL, token string) (*types.HealthResponse, error) {
	pctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var h types.HealthResponse
	if err := c.doJSON(pctx, http.MethodGet, baseURL, "/health", token, nil, &h); err != nil {
		return nil, err
	}
	return &h, nil
}

type candidateWorker struct {
	name        string
	alias       string
	source      string
	urls        []string
	token       string
	tailscaleIP string
	dnsName     string
	peerTags    []string
	online      bool
	trusted     bool
}

// DiscoverWorkers merges statically configured workers with authorized Tailscale peers and probes /health in parallel.
// Static entries, tagged peers, and untrusted peers are kept strictly separate so credentials never cross boundaries.
func (c *Client) DiscoverWorkers(ctx context.Context) []types.WorkerInfo {
	candidates := make(map[string]*candidateWorker)
	staticAliases := make(map[string]bool)
	addCandidate := func(key string, cw candidateWorker) {
		if existing, ok := candidates[key]; ok {
			// Never merge candidates across different sources or trust boundaries.
			if existing.trusted != cw.trusted || existing.source != cw.source {
				candidates[key+"#"+cw.source] = &cw
				return
			}
			existing.urls = appendUnique(existing.urls, cw.urls...)
			if existing.alias == "" {
				existing.alias = cw.alias
			}
			if existing.token == "" && cw.trusted {
				existing.token = cw.token
			}
			if existing.tailscaleIP == "" {
				existing.tailscaleIP = cw.tailscaleIP
			}
			if existing.dnsName == "" {
				existing.dnsName = cw.dnsName
			}
			existing.online = existing.online || cw.online
			return
		}
		candidates[key] = &cw
	}

	// 1. Static worker entries from ~/.agy-fleet/config.json (always trusted, keyed separately).
	for _, w := range c.cfg.Workers {
		tok := w.Token
		if tok == "" {
			tok = c.cfg.Token
		}
		staticAliases[strings.ToLower(w.Name)] = true
		addCandidate("static:"+strings.ToLower(w.Name), candidateWorker{
			name:    w.Name,
			alias:   w.Name,
			source:  "static",
			urls:    []string{strings.TrimRight(w.URL, "/")},
			token:   tok,
			online:  true,
			trusted: true,
		})
	}

	// 2. Dynamic Tailscale peer discovery (only when tailscale_tag or discover_all_peers is enabled).
	if c.cfg.TailscaleTag != "" || c.cfg.ShouldDiscoverAllPeers() {
		if st, err := tailscale.GetStatus(ctx); err == nil {
			port := c.cfg.DefaultPort
			if port <= 0 {
				port = types.DefaultPort
			}
			for _, peer := range st.Peer {
				tagMatched := c.cfg.TailscaleTag != "" && peer.HasTag(c.cfg.TailscaleTag)
				if c.cfg.TailscaleTag != "" && !tagMatched {
					continue
				}
				if !tagMatched && !c.cfg.ShouldDiscoverAllPeers() {
					continue
				}
				name := strings.TrimSpace(peer.HostName)
				if name == "" {
					name = strings.Split(peer.CleanDNSName(), ".")[0]
				}
				if name == "" {
					continue
				}
				tok := ""
				source := "peer"
				keyPrefix := "untrusted:"
				if tagMatched {
					// Tagged peers ONLY ever receive the global fleet token, never a static worker's per-worker token.
					tok = c.cfg.Token
					source = "tag"
					keyPrefix = "tagged:"
				}
				peerID := peer.IPv4()
				if peerID == "" {
					peerID = peer.CleanDNSName()
				}
				if peerID == "" {
					peerID = name
				}
				addCandidate(keyPrefix+strings.ToLower(peerID), candidateWorker{
					name:        name,
					source:      source,
					urls:        tailscale.CandidateURLs(peer, port),
					token:       tok,
					tailscaleIP: peer.IPv4(),
					dnsName:     peer.CleanDNSName(),
					peerTags:    peer.CapabilityTags(),
					online:      peer.Online,
					trusted:     tagMatched,
				})
			}
		}
	}

	results := make([]types.WorkerInfo, 0, len(candidates))
	var mu sync.Mutex
	var wg sync.WaitGroup

	for _, cand := range candidates {
		cw := cand
		wg.Add(1)
		go func() {
			defer wg.Done()
			info := types.WorkerInfo{
				Name:        cw.name,
				Alias:       cw.alias,
				Source:      cw.source,
				TailscaleIP: cw.tailscaleIP,
				DNSName:     cw.dnsName,
				PeerTags:    cw.peerTags,
				Online:      cw.online,
				Trusted:     cw.trusted,
				AuthToken:   cw.token,
			}
			if len(cw.urls) > 0 {
				info.URL = cw.urls[0]
			}
			if !cw.online {
				info.Error = "offline in tailscale"
				mu.Lock()
				results = append(results, info)
				mu.Unlock()
				return
			}
			// Only send bearer token on /health to explicitly trusted workers (static allowlist or ACL tag).
			probeTok := ""
			if cw.trusted {
				probeTok = cw.token
			}
			var lastErr error
			for _, u := range cw.urls {
				h, err := c.ProbeHealth(ctx, u, probeTok)
				if err == nil {
					info.URL = u
					info.Reachable = true
					info.Health = h
					// Preserve static aliases; allow trusted tagged peers to adopt h.Name ONLY if it does not collide with a static alias.
					if cw.trusted && cw.alias == "" && h.Name != "" && !staticAliases[strings.ToLower(h.Name)] {
						info.Name = h.Name
					}
					lastErr = nil
					break
				}
				lastErr = err
			}
			if lastErr != nil {
				info.Error = lastErr.Error()
			}
			mu.Lock()
			results = append(results, info)
			mu.Unlock()
		}()
	}
	wg.Wait()

	sort.Slice(results, func(i, j int) bool {
		if results[i].Trusted != results[j].Trusted {
			return results[i].Trusted
		}
		if (results[i].Source == "static") != (results[j].Source == "static") {
			return results[i].Source == "static"
		}
		if results[i].Reachable != results[j].Reachable {
			return results[i].Reachable
		}
		return strings.ToLower(results[i].Name) < strings.ToLower(results[j].Name)
	})
	return results
}

// SelectWorker chooses either a named trusted worker or the best available trusted worker matching tags/OS/repo affinity.
func (c *Client) SelectWorker(ctx context.Context, name string, requiredTags []string, requiredOS, repoKey string) (*types.WorkerInfo, error) {
	return c.SelectWorkerWithSelector(ctx, types.WorkerSelector{Name: name, Tags: requiredTags, OS: requiredOS}, repoKey)
}

// SelectWorkerWithSelector chooses either a named trusted worker or the best available trusted worker matching hardware/capability constraints.
func (c *Client) SelectWorkerWithSelector(ctx context.Context, sel types.WorkerSelector, repoKey string) (*types.WorkerInfo, error) {
	if sel.MinMemoryMB < 0 {
		return nil, errors.New("min_memory_mb must be non-negative")
	}
	name, requiredTags := sel.Name, sel.Tags
	workers := c.DiscoverWorkers(ctx)
	if name != "" && !strings.EqualFold(name, "auto") {
		matchesName := func(w *types.WorkerInfo) bool {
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
		// 1. Prefer explicitly configured static workers first so no dynamic peer can shadow a downed static alias.
		for i := range workers {
			w := &workers[i]
			if w.Source != "static" || !matchesName(w) {
				continue
			}
			if !w.Reachable {
				return nil, fmt.Errorf("worker %q is not reachable: %s", name, w.Error)
			}
			if err := matchesSelector(w, sel); err != nil {
				return nil, err
			}
			return w, nil
		}
		// 2. Next check trusted tagged peers.
		for i := range workers {
			w := &workers[i]
			if !w.Trusted || w.Source == "static" || !matchesName(w) {
				continue
			}
			if !w.Reachable {
				return nil, fmt.Errorf("worker %q is not reachable: %s", name, w.Error)
			}
			if err := matchesSelector(w, sel); err != nil {
				return nil, err
			}
			return w, nil
		}
		// 3. Refuse untrusted peers cleanly.
		for i := range workers {
			w := &workers[i]
			if w.Trusted || !matchesName(w) {
				continue
			}
			return nil, fmt.Errorf("worker %q is untrusted (register it with `agy-fleet config add-worker` or configure `tailscale_tag` before dispatching)", name)
		}
		// Allow explicit direct URL target if caller passed http(s)://...
		if strings.HasPrefix(name, "http://") || strings.HasPrefix(name, "https://") {
			h, err := c.ProbeHealth(ctx, name, c.cfg.Token)
			if err != nil {
				return nil, fmt.Errorf("direct worker %s unreachable: %w", name, err)
			}
			w := &types.WorkerInfo{Name: h.Name, Source: "direct", URL: strings.TrimRight(name, "/"), Online: true, Reachable: true, Trusted: true, AuthToken: c.cfg.Token, Health: h}
			if err := matchesSelector(w, sel); err != nil {
				return nil, err
			}
			return w, nil
		}
		return nil, fmt.Errorf("worker %q not found (run `agy-fleet workers` to see configured/tagged nodes)", name)
	}

	var best *types.WorkerInfo
	bestScore := -1_000_000
	for i := range workers {
		w := &workers[i]
		if !w.Reachable || !w.Trusted || w.Health == nil || !w.Health.AgyAvailable {
			continue
		}
		// In tag mode over plain HTTP without a global token, do not auto-dispatch unauthenticated code/prompts.
		if w.Source == "tag" && w.AuthToken == "" && strings.HasPrefix(w.URL, "http://") {
			continue
		}
		if matchesSelector(w, sel) != nil {
			continue
		}
		freeSlots := w.Health.MaxConcurrentJobs - w.Health.ActiveJobs
		if freeSlots <= 0 {
			continue
		}
		score := freeSlots*100 + w.Health.CPUs
		if repoKey != "" {
			for _, cached := range w.Health.CachedRepos {
				if cached == repoKey {
					score += 50
					break
				}
			}
		}
		wantsGPU := sel.RequireGPU
		for _, t := range requiredTags {
			if strings.EqualFold(t, "gpu") || strings.EqualFold(t, "metal") || strings.EqualFold(t, "nvidia") {
				wantsGPU = true
				break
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
			best = w
		}
	}
	if best == nil {
		if sel.Pack != "" {
			return nil, fmt.Errorf("no reachable trusted worker with free capacity matches --pack %q", sel.Pack)
		}
		return nil, errors.New("no reachable worker with free capacity matches the requested constraints")
	}
	return best, nil
}

func matchesSelector(w *types.WorkerInfo, sel types.WorkerSelector) error {
	if w.Health == nil {
		return fmt.Errorf("worker %q has no health probe", w.Name)
	}
	if sel.OS != "" && !strings.EqualFold(w.Health.OS, sel.OS) {
		return fmt.Errorf("worker %q OS %q does not match --os %q", w.Name, w.Health.OS, sel.OS)
	}
	if sel.Pack != "" {
		if w.Health.Pack == nil || !strings.EqualFold(w.Health.Pack.Name, sel.Pack) {
			got := "none"
			if w.Health.Pack != nil && w.Health.Pack.Name != "" {
				got = w.Health.Pack.Name
			}
			return fmt.Errorf("worker %q pack %q does not match --pack %q", w.Name, got, sel.Pack)
		}
	}
	if sel.RequireGPU && w.Health.GPU == "" && !w.Health.Metal {
		return fmt.Errorf("worker %q does not satisfy --gpu", w.Name)
	}
	if sel.MinMemoryMB > 0 && w.Health.MemoryMB < sel.MinMemoryMB {
		return fmt.Errorf("worker %q memory %d MB is below --min-memory-mb %d", w.Name, w.Health.MemoryMB, sel.MinMemoryMB)
	}
	if !hasAllTags(w, sel.Tags) {
		return fmt.Errorf("worker %q does not satisfy required tags %v", w.Name, sel.Tags)
	}
	return nil
}

func hasAllTags(w *types.WorkerInfo, req []string) bool {
	if len(req) == 0 {
		return true
	}
	h := w.Health
	have := make(map[string]bool)
	have[strings.ToLower(h.OS)] = true
	have[strings.ToLower(h.Arch)] = true
	if h.GPU != "" || h.Metal {
		have["gpu"] = true
	}
	gpuLower := strings.ToLower(h.GPU)
	if h.Metal || strings.Contains(gpuLower, "metal") {
		have["metal"] = true
	}
	for _, tok := range strings.FieldsFunc(gpuLower, func(r rune) bool { return (r < 'a' || r > 'z') && (r < '0' || r > '9') }) {
		switch tok {
		case "nvidia", "rtx", "geforce", "tesla", "quadro", "a100", "h100", "l4":
			have["nvidia"] = true
		}
	}
	for _, list := range [][]string{h.Tags, h.Toolchains, w.PeerTags} {
		for _, t := range list {
			have[strings.ToLower(strings.TrimSpace(t))] = true
		}
	}
	if h.Pack != nil && strings.TrimSpace(h.Pack.Name) != "" {
		have["pack:"+strings.ToLower(strings.TrimSpace(h.Pack.Name))] = true
	}
	if have["cargo"] {
		have["rust"] = true
	}
	if have["rust"] {
		have["cargo"] = true
	}
	for _, r := range req {
		r = strings.ToLower(strings.TrimSpace(r))
		if r == "" {
			continue
		}
		if !have[r] {
			return false
		}
	}
	return true
}

// SyncRepo ensures the worker's bare mirror contains repo.HeadSHA via origin or incremental git bundle.
func (c *Client) SyncRepo(ctx context.Context, w *types.WorkerInfo, repo *gitops.LocalRepoInfo, mode string) (string, error) {
	if mode == "" {
		mode = c.cfg.DefaultSyncMode
		if mode == "" {
			mode = "auto"
		}
	}
	tok := c.tokenForWorker(w)

	tryOrigin := func() error {
		if repo.RemoteURL == "" {
			return errors.New("local repo has no origin remote")
		}
		var resp types.SyncResponse
		longClient := &http.Client{Timeout: 10 * time.Minute}
		return c.doJSONWithClient(ctx, longClient, http.MethodPost, w.URL, "/repos/"+repo.RepoKey+"/sync", tok, types.SyncOriginRequest{
			RemoteURL: repo.RemoteURL,
			BaseSHA:   repo.HeadSHA,
		}, &resp)
	}

	syncBundle := func() (string, error) {
		var refs types.RepoRefsResponse
		if err := c.doJSON(ctx, http.MethodGet, w.URL, "/repos/"+repo.RepoKey+"/refs", tok, nil, &refs); err != nil {
			return "", fmt.Errorf("query worker refs: %w", err)
		}
		bundlePath, skipped, err := gitops.CreateLocalBundle(ctx, repo.RootDir, repo.HeadSHA, refs.SHAs)
		if err != nil {
			return "", err
		}
		if skipped {
			return "cached", nil
		}
		defer os.Remove(bundlePath)

		f, err := os.Open(bundlePath)
		if err != nil {
			return "", err
		}
		defer f.Close()

		syncURL := fmt.Sprintf("%s/repos/%s/sync?base_sha=%s", strings.TrimRight(w.URL, "/"), repo.RepoKey, url.QueryEscape(repo.HeadSHA))
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, syncURL, f)
		if err != nil {
			return "", err
		}
		if fi, statErr := f.Stat(); statErr == nil {
			req.ContentLength = fi.Size()
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		uploadClient := &http.Client{Timeout: 10 * time.Minute}
		resp, err := uploadClient.Do(req)
		if err != nil {
			return "", fmt.Errorf("upload bundle: %w", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 400 {
			return "", parseAPIError(resp)
		}
		return "bundle", nil
	}

	switch strings.ToLower(mode) {
	case "origin":
		if err := tryOrigin(); err != nil {
			return "", err
		}
		return "origin", nil
	case "bundle":
		return syncBundle()
	case "auto":
		if w.Health != nil && w.Health.OriginGitAuth && repo.RemoteURL != "" && repo.HeadOnOrigin {
			if err := tryOrigin(); err == nil {
				return "origin", nil
			}
		}
		return syncBundle()
	default:
		return "", fmt.Errorf("unknown sync mode %q (expected auto, origin, or bundle)", mode)
	}
}

func (c *Client) CreateJob(ctx context.Context, w *types.WorkerInfo, req types.CreateJobRequest) (*types.JobRecord, error) {
	var rec types.JobRecord
	if err := c.doJSON(ctx, http.MethodPost, w.URL, "/jobs", c.tokenForWorker(w), req, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (c *Client) ContinueJob(ctx context.Context, w *types.WorkerInfo, jobID string, req types.ContinueJobRequest) (*types.JobRecord, error) {
	var rec types.JobRecord
	if err := c.doJSON(ctx, http.MethodPost, w.URL, "/jobs/"+url.PathEscape(jobID)+"/continue", c.tokenForWorker(w), req, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (c *Client) GetJob(ctx context.Context, w *types.WorkerInfo, jobID string) (*types.JobRecord, error) {
	var rec types.JobRecord
	if err := c.doJSON(ctx, http.MethodGet, w.URL, "/jobs/"+url.PathEscape(jobID), c.tokenForWorker(w), nil, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (c *Client) ListJobs(ctx context.Context, w *types.WorkerInfo) ([]types.JobRecord, error) {
	var resp struct {
		Jobs []types.JobRecord `json:"jobs"`
	}
	if err := c.doJSON(ctx, http.MethodGet, w.URL, "/jobs", c.tokenForWorker(w), nil, &resp); err != nil {
		return nil, err
	}
	return resp.Jobs, nil
}

func (c *Client) CancelJob(ctx context.Context, w *types.WorkerInfo, jobID string) (*types.JobRecord, error) {
	var rec types.JobRecord
	if err := c.doJSON(ctx, http.MethodPost, w.URL, "/jobs/"+url.PathEscape(jobID)+"/cancel", c.tokenForWorker(w), nil, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (c *Client) DeleteJob(ctx context.Context, w *types.WorkerInfo, jobID string) error {
	return c.doJSON(ctx, http.MethodDelete, w.URL, "/jobs/"+url.PathEscape(jobID), c.tokenForWorker(w), nil, nil)
}

func (c *Client) PushJob(ctx context.Context, w *types.WorkerInfo, jobID, remoteURL, branch string) error {
	return c.doJSON(ctx, http.MethodPost, w.URL, "/jobs/"+url.PathEscape(jobID)+"/push", c.tokenForWorker(w), types.PushRequest{
		RemoteURL: remoteURL,
		Branch:    branch,
	}, nil)
}

// FindJobWorker resolves a jobID across all reachable trusted workers when no worker name was given.
func (c *Client) FindJobWorker(ctx context.Context, workerName, jobID string) (*types.WorkerInfo, *types.JobRecord, error) {
	if workerName != "" {
		w, err := c.SelectWorker(ctx, workerName, nil, "", "")
		if err != nil {
			return nil, nil, err
		}
		rec, err := c.GetJob(ctx, w, jobID)
		return w, rec, err
	}
	workers := c.DiscoverWorkers(ctx)
	for i := range workers {
		w := &workers[i]
		if !w.Reachable || !w.Trusted {
			continue
		}
		rec, err := c.GetJob(ctx, w, jobID)
		if err == nil {
			return w, rec, nil
		}
	}
	return nil, nil, fmt.Errorf("job %q not found on any reachable worker", jobID)
}

// CollectJob downloads a job's delta bundle and imports it into localRepoDir under targetBranch.
func (c *Client) CollectJob(ctx context.Context, w *types.WorkerInfo, jobID, localRepoDir, targetBranch string, force bool) (*gitops.CollectSummary, error) {
	rec, err := c.GetJob(ctx, w, jobID)
	if err != nil {
		return nil, err
	}
	if targetBranch == "" {
		targetBranch = rec.Branch
	}

	bundleURL := strings.TrimRight(w.URL, "/") + "/jobs/" + url.PathEscape(jobID) + "/bundle"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, bundleURL, nil)
	if err != nil {
		return nil, err
	}
	if tok := c.tokenForWorker(w); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	dlClient := &http.Client{Timeout: 10 * time.Minute}
	resp, err := dlClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNoContent {
		return &gitops.CollectSummary{Branch: targetBranch, HeadSHA: rec.BaseSHA, HasCommits: false}, nil
	}
	if resp.StatusCode >= 400 {
		return nil, parseAPIError(resp)
	}

	tmpFile, err := os.CreateTemp("", "agy-fleet-collect-*.bundle")
	if err != nil {
		return nil, err
	}
	bundlePath := tmpFile.Name()
	defer os.Remove(bundlePath)
	if _, err := io.Copy(tmpFile, resp.Body); err != nil {
		_ = tmpFile.Close()
		return nil, err
	}
	_ = tmpFile.Close()

	return gitops.ImportResultBundle(ctx, localRepoDir, bundlePath, targetBranch, rec.BaseSHA, force)
}

// WaitForJob streams current-turn SSE events until the job reaches a terminal state.
func (c *Client) WaitForJob(ctx context.Context, w *types.WorkerInfo, jobID string, onEvent func([]byte)) (*types.JobRecord, error) {
	return c.streamEvents(ctx, w, jobID, false, onEvent)
}

// StreamAllEvents replays the full event history and streams live updates until terminal.
func (c *Client) StreamAllEvents(ctx context.Context, w *types.WorkerInfo, jobID string, onEvent func([]byte)) (*types.JobRecord, error) {
	return c.streamEvents(ctx, w, jobID, true, onEvent)
}

func (c *Client) streamEvents(ctx context.Context, w *types.WorkerInfo, jobID string, replayAll bool, onEvent func([]byte)) (*types.JobRecord, error) {
	streamURL := strings.TrimRight(w.URL, "/") + "/jobs/" + url.PathEscape(jobID) + "/events"
	if replayAll {
		streamURL += "?all=true"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, streamURL, nil)
	if err == nil {
		if tok := c.tokenForWorker(w); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		streamClient := &http.Client{Timeout: 0}
		if resp, err := streamClient.Do(req); err == nil {
			func() {
				defer resp.Body.Close()
				if resp.StatusCode >= 400 {
					return
				}
				reader := bufio.NewReaderSize(resp.Body, 64*1024)
				for {
					line, readErr := reader.ReadBytes('\n')
					if len(line) > 0 {
						trimmed := bytes.TrimSpace(line)
						if bytes.HasPrefix(trimmed, []byte("data: ")) {
							payload := bytes.TrimPrefix(trimmed, []byte("data: "))
							if onEvent != nil {
								onEvent(payload)
							}
						}
					}
					if readErr != nil {
						return
					}
				}
			}()
		}
	}

	// Verify final status (or continue polling if SSE dropped early).
	for {
		rec, err := c.GetJob(ctx, w, jobID)
		if err != nil {
			return nil, err
		}
		if rec.Status.IsTerminal() {
			return rec, nil
		}
		select {
		case <-ctx.Done():
			return rec, ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

func appendUnique(dst []string, vals ...string) []string {
	seen := make(map[string]bool, len(dst))
	for _, s := range dst {
		seen[s] = true
	}
	for _, v := range vals {
		if v != "" && !seen[v] {
			seen[v] = true
			dst = append(dst, v)
		}
	}
	return dst
}
