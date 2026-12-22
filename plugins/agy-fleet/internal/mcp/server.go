package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/types"
)

const ProtocolVersion = "2024-11-05"

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type toolDefinition struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type Server struct {
	in  io.Reader
	out io.Writer
}

func NewServer(in io.Reader, out io.Writer) *Server {
	return &Server{in: in, out: out}
}

func (s *Server) Serve(ctx context.Context) error {
	reader := bufio.NewReaderSize(s.in, 64*1024)
	enc := json.NewEncoder(s.out)

	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				var req rpcRequest
				if jerr := json.Unmarshal([]byte(trimmed), &req); jerr != nil {
					_ = enc.Encode(rpcResponse{
						JSONRPC: "2.0",
						ID:      json.RawMessage("null"),
						Error:   &rpcError{Code: -32700, Message: "parse error: " + jerr.Error()},
					})
				} else if resp := s.handle(ctx, req); resp != nil {
					_ = enc.Encode(resp)
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

func (s *Server) handle(ctx context.Context, req rpcRequest) *rpcResponse {
	// Notifications have no id and require no response.
	isNotification := len(req.ID) == 0 || string(req.ID) == "null"

	switch req.Method {
	case "initialize":
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": ProtocolVersion,
				"capabilities": map[string]any{
					"tools": map[string]any{},
				},
				"serverInfo": map[string]any{
					"name":    "agy-fleet",
					"version": "0.1.0",
				},
			},
		}
	case "notifications/initialized", "notifications/cancelled":
		return nil
	case "ping":
		if isNotification {
			return nil
		}
		return &rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	case "tools/list":
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"tools": toolDefs(),
			},
		}
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return &rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: -32602, Message: "invalid params: " + err.Error()},
			}
		}
		res, isErr := s.callTool(ctx, params.Name, params.Arguments)
		text, _ := json.MarshalIndent(res, "", "  ")
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"content": []map[string]any{
					{"type": "text", "text": string(text)},
				},
				"isError": isErr,
			},
		}
	default:
		if isNotification {
			return nil
		}
		return &rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &rpcError{Code: -32601, Message: "method not found: " + req.Method},
		}
	}
}

func (s *Server) callTool(ctx context.Context, name string, rawArgs json.RawMessage) (any, bool) {
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return map[string]any{"error": err.Error()}, true
	}
	cl := client.New(cfg)

	switch name {
	case "fleet_workers":
		workers := cl.DiscoverWorkers(ctx)
		return map[string]any{"workers": workers}, false

	case "fleet_jobs":
		var args struct {
			Worker string `json:"worker"`
		}
		_ = json.Unmarshal(rawArgs, &args)
		var workers []types.WorkerInfo
		if args.Worker != "" {
			w, err := cl.SelectWorker(ctx, args.Worker, nil, "", "")
			if err != nil {
				return map[string]any{"error": err.Error()}, true
			}
			workers = []types.WorkerInfo{*w}
		} else {
			workers = cl.DiscoverWorkers(ctx)
		}
		var all []types.JobRecord
		workerErrors := map[string]string{}
		for i := range workers {
			if !workers[i].Reachable || !workers[i].Trusted {
				continue
			}
			jobs, err := cl.ListJobs(ctx, &workers[i])
			if err != nil {
				workerErrors[workers[i].Name] = err.Error()
				continue
			}
			for _, j := range jobs {
				if j.WorkerName == "" {
					j.WorkerName = workers[i].Name
				}
				all = append(all, j)
			}
		}
		res := map[string]any{"jobs": all}
		if len(workerErrors) > 0 {
			res["errors"] = workerErrors
		}
		return res, false

	case "fleet_status":
		var args struct {
			JobID  string `json:"job_id"`
			Worker string `json:"worker"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil || args.JobID == "" {
			return map[string]any{"error": "job_id is required"}, true
		}
		w, rec, err := cl.FindJobWorker(ctx, args.Worker, args.JobID)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		if rec.WorkerName == "" && w != nil {
			rec.WorkerName = w.Name
		}
		return rec, false

	case "fleet_dispatch":
		var args struct {
			Worker                     string   `json:"worker"`
			Pack                       string   `json:"pack"`
			Tags                       []string `json:"tags"`
			OS                         string   `json:"os"`
			GPU                        bool     `json:"gpu"`
			MinMemoryMB                int64    `json:"min_memory_mb"`
			RepoPath                   string   `json:"repo_path"`
			Prompt                     string   `json:"prompt"`
			SyncMode                   string   `json:"sync_mode"`
			IncludeDirty               bool     `json:"include_dirty"`
			Model                      string   `json:"model"`
			Effort                     string   `json:"effort"`
			Mode                       string   `json:"mode"`
			Sandbox                    bool     `json:"sandbox"`
			DangerouslySkipPermissions bool     `json:"dangerously_skip_permissions"`
			JSONSchema                 string   `json:"json_schema"`
			SetupCommand               string   `json:"setup_command"`
			RunEnvSetup                bool     `json:"run_env_setup"`
			TimeoutSeconds             int      `json:"timeout_seconds"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		if strings.TrimSpace(args.Prompt) == "" {
			return map[string]any{"error": "prompt is required"}, true
		}
		repoPath := args.RepoPath
		if repoPath == "" {
			repoPath = "."
		}
		repoInfo, err := gitops.InspectLocalRepo(ctx, repoPath)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		w, err := cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{
			Name:        args.Worker,
			Pack:        args.Pack,
			Tags:        args.Tags,
			OS:          args.OS,
			RequireGPU:  args.GPU,
			MinMemoryMB: args.MinMemoryMB,
		}, repoInfo.RepoKey)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		syncUsed, err := cl.SyncRepo(ctx, w, repoInfo, args.SyncMode)
		if err != nil {
			return map[string]any{"error": "repo sync failed: " + err.Error()}, true
		}
		var dirtyPatch string
		if args.IncludeDirty && repoInfo.IsDirty {
			dirtyPatch, err = gitops.CreateDirtyPatch(ctx, repoInfo.RootDir)
			if err != nil {
				return map[string]any{"error": err.Error()}, true
			}
		}
		rec, err := cl.CreateJob(ctx, w, types.CreateJobRequest{
			RepoKey:                    repoInfo.RepoKey,
			BaseSHA:                    repoInfo.HeadSHA,
			DirtyPatch:                 dirtyPatch,
			Prompt:                     args.Prompt,
			Model:                      args.Model,
			Effort:                     args.Effort,
			Mode:                       args.Mode,
			Sandbox:                    args.Sandbox,
			DangerouslySkipPermissions: args.DangerouslySkipPermissions,
			JSONSchema:                 args.JSONSchema,
			SetupCommand:               args.SetupCommand,
			RunEnvSetup:                args.RunEnvSetup,
			TimeoutSeconds:             args.TimeoutSeconds,
		})
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		return map[string]any{
			"job":          rec,
			"worker":       w.Name,
			"sync_mode":    syncUsed,
			"wait_command": fmt.Sprintf("~/.gemini/config/plugins/agy-fleet/bin/agy-fleet wait %s --worker %s", rec.JobID, w.Name),
		}, false

	case "fleet_fanout":
		var args struct {
			BatchID                    string             `json:"batch_id"`
			Tasks                      []types.FanoutTask `json:"tasks"`
			RepoPath                   string             `json:"repo_path"`
			Pack                       string             `json:"pack"`
			Tags                       []string           `json:"tags"`
			OS                         string             `json:"os"`
			GPU                        bool               `json:"gpu"`
			MinMemoryMB                int64              `json:"min_memory_mb"`
			SyncMode                   string             `json:"sync_mode"`
			IncludeDirty               bool               `json:"include_dirty"`
			Model                      string             `json:"model"`
			Effort                     string             `json:"effort"`
			Mode                       string             `json:"mode"`
			Sandbox                    bool               `json:"sandbox"`
			DangerouslySkipPermissions bool               `json:"dangerously_skip_permissions"`
			SetupCommand               string             `json:"setup_command"`
			RunEnvSetup                bool               `json:"run_env_setup"`
			AutoCommit                 *bool              `json:"auto_commit"`
			TimeoutSeconds             int                `json:"timeout_seconds"`
			MaxRetries                 *int               `json:"max_retries"`
			Wait                       bool               `json:"wait"`
			Collect                    bool               `json:"collect"`
			Cleanup                    bool               `json:"cleanup"`
			CheckConflicts             *bool              `json:"check_conflicts"`
			Force                      bool               `json:"force"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		if len(args.Tasks) == 0 {
			return map[string]any{"error": "tasks array is required and must be non-empty"}, true
		}
		autoCommit := true
		if args.AutoCommit != nil {
			autoCommit = *args.AutoCommit
		}
		maxRetries := 1
		if args.MaxRetries != nil {
			maxRetries = *args.MaxRetries
		}
		checkConflicts := true
		if args.CheckConflicts != nil {
			checkConflicts = *args.CheckConflicts
		}
		summary, err := cl.Fanout(ctx, args.Tasks, client.FanoutOptions{
			BatchID:               args.BatchID,
			DefaultRepoPath:       args.RepoPath,
			DefaultPack:           args.Pack,
			DefaultTags:           args.Tags,
			DefaultOS:             args.OS,
			DefaultGPU:            args.GPU,
			DefaultMinMemoryMB:    args.MinMemoryMB,
			DefaultSyncMode:       args.SyncMode,
			DefaultIncludeDirty:   args.IncludeDirty,
			DefaultModel:          args.Model,
			DefaultEffort:         args.Effort,
			DefaultMode:           args.Mode,
			DefaultSandbox:        args.Sandbox,
			DefaultDangerously:    args.DangerouslySkipPermissions,
			DefaultSetupCommand:   args.SetupCommand,
			DefaultRunEnvSetup:    args.RunEnvSetup,
			DefaultAutoCommit:     autoCommit,
			DefaultTimeoutSeconds: args.TimeoutSeconds,
			MaxRetries:            maxRetries,
			Wait:                  args.Wait || args.Collect,
			Collect:               args.Collect,
			Cleanup:               args.Cleanup,
			CheckConflicts:        checkConflicts,
			ForceBranch:           args.Force,
		})
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		return summary, summary.Failed > 0

	case "fleet_continue":
		var args struct {
			JobID                      string `json:"job_id"`
			Worker                     string `json:"worker"`
			Prompt                     string `json:"prompt"`
			Model                      string `json:"model"`
			Effort                     string `json:"effort"`
			Mode                       string `json:"mode"`
			Sandbox                    bool   `json:"sandbox"`
			DangerouslySkipPermissions bool   `json:"dangerously_skip_permissions"`
			TimeoutSeconds             int    `json:"timeout_seconds"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil || args.JobID == "" || strings.TrimSpace(args.Prompt) == "" {
			return map[string]any{"error": "job_id and prompt are required"}, true
		}
		w, _, err := cl.FindJobWorker(ctx, args.Worker, args.JobID)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		rec, err := cl.ContinueJob(ctx, w, args.JobID, types.ContinueJobRequest{
			Prompt:                     args.Prompt,
			Model:                      args.Model,
			Effort:                     args.Effort,
			Mode:                       args.Mode,
			Sandbox:                    args.Sandbox,
			DangerouslySkipPermissions: args.DangerouslySkipPermissions,
			TimeoutSeconds:             args.TimeoutSeconds,
		})
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		return map[string]any{
			"job":          rec,
			"worker":       w.Name,
			"wait_command": fmt.Sprintf("~/.gemini/config/plugins/agy-fleet/bin/agy-fleet wait %s --worker %s", rec.JobID, w.Name),
		}, false

	case "fleet_collect":
		var args struct {
			JobID    string `json:"job_id"`
			Worker   string `json:"worker"`
			RepoPath string `json:"repo_path"`
			Branch   string `json:"branch"`
			Force    bool   `json:"force"`
			Cleanup  bool   `json:"cleanup"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil || args.JobID == "" {
			return map[string]any{"error": "job_id is required"}, true
		}
		repoPath := args.RepoPath
		if repoPath == "" {
			repoPath = "."
		}
		repoInfo, err := gitops.InspectLocalRepo(ctx, repoPath)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		w, _, err := cl.FindJobWorker(ctx, args.Worker, args.JobID)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		summary, err := cl.CollectJob(ctx, w, args.JobID, repoInfo.RootDir, args.Branch, args.Force)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		if args.Cleanup {
			_ = cl.DeleteJob(ctx, w, args.JobID)
		}
		return summary, false

	case "fleet_cancel":
		var args struct {
			JobID  string `json:"job_id"`
			Worker string `json:"worker"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil || args.JobID == "" {
			return map[string]any{"error": "job_id is required"}, true
		}
		w, _, err := cl.FindJobWorker(ctx, args.Worker, args.JobID)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		rec, err := cl.CancelJob(ctx, w, args.JobID)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		return rec, false

	case "fleet_cleanup":
		var args struct {
			JobID  string `json:"job_id"`
			Worker string `json:"worker"`
		}
		if err := json.Unmarshal(rawArgs, &args); err != nil || args.JobID == "" {
			return map[string]any{"error": "job_id is required"}, true
		}
		w, _, err := cl.FindJobWorker(ctx, args.Worker, args.JobID)
		if err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		if err := cl.DeleteJob(ctx, w, args.JobID); err != nil {
			return map[string]any{"error": err.Error()}, true
		}
		return map[string]any{"deleted": true, "job_id": args.JobID, "worker": w.Name}, false

	default:
		return map[string]any{"error": "unknown tool: " + name}, true
	}
}

func toolDefs() []toolDefinition {
	return []toolDefinition{
		{
			Name:        "fleet_workers",
			Description: "Discover Tailscale agy-fleet workers and probe their live hardware, tags, cached repos, origin git auth, and concurrency capacity.",
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "fleet_jobs",
			Description: "List active and recent delegated jobs across all reachable workers or a specific worker.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"worker": map[string]any{"type": "string", "description": "Optional worker name to filter by."},
				},
			},
		},
		{
			Name:        "fleet_status",
			Description: "Inspect a delegated job's live status, recent tool steps, conversation_id, diff summary, token usage, and final response.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"job_id"},
				"properties": map[string]any{
					"job_id": map[string]any{"type": "string"},
					"worker": map[string]any{"type": "string", "description": "Optional worker name (auto-located if omitted)."},
				},
			},
		},
		{
			Name:        "fleet_dispatch",
			Description: "Sync a local git repository (origin or incremental bundle over Tailscale) and start an async agy job in an isolated worktree on a remote worker. Returns immediately with job_id and a wait_command for reactive background waiting.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"prompt"},
				"properties": map[string]any{
					"prompt":                       map[string]any{"type": "string", "description": "Self-contained task brief for the remote agy worker."},
					"repo_path":                    map[string]any{"type": "string", "description": "Path to the local git repo (defaults to current working directory)."},
					"worker":                       map[string]any{"type": "string", "description": "Worker name, URL, or 'auto' (default)."},
					"pack":                         map[string]any{"type": "string", "description": "Required applied environment pack name (e.g. 'dev-standard')."},
					"tags":                         map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Required worker capability tags (e.g. ['linux', 'gpu', 'metal', 'godot'])."},
					"os":                           map[string]any{"type": "string", "description": "Required worker OS ('linux' or 'darwin')."},
					"gpu":                          map[string]any{"type": "boolean", "description": "Require a worker with GPU or Apple Metal acceleration."},
					"min_memory_mb":                map[string]any{"type": "integer", "description": "Minimum worker memory in MiB."},
					"sync_mode":                    map[string]any{"type": "string", "enum": []string{"auto", "origin", "bundle"}, "description": "Repo sync mode (default: auto)."},
					"include_dirty":                map[string]any{"type": "boolean", "description": "Apply uncommitted tracked local diff on top of the remote worktree."},
					"model":                        map[string]any{"type": "string"},
					"effort":                       map[string]any{"type": "string"},
					"mode":                         map[string]any{"type": "string"},
					"sandbox":                      map[string]any{"type": "boolean"},
					"dangerously_skip_permissions": map[string]any{"type": "boolean"},
					"json_schema":                  map[string]any{"type": "string"},
					"setup_command":                map[string]any{"type": "string"},
					"run_env_setup":                map[string]any{"type": "boolean"},
					"timeout_seconds":              map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "fleet_fanout",
			Description: "Schedule multiple independent tasks across reachable Tailscale workers using a centralized slot-aware scheduler (preventing thundering-herd races), capability routing, failover retries, optional wait/serial branch collection, and pairwise git merge-tree conflict checking. Note: stdio MCP handles one call at a time, so use wait=false (default) on MCP or run CLI `agy-fleet fanout --wait --collect` via run_command for long-running batches.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"tasks"},
				"properties": map[string]any{
					"batch_id":                     map[string]any{"type": "string", "description": "Optional batch name used in fleet/<batch_id>/<task_id> branch names."},
					"repo_path":                    map[string]any{"type": "string", "description": "Default local git repo path for all tasks."},
					"pack":                         map[string]any{"type": "string", "description": "Default required applied environment pack name."},
					"tags":                         map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Default required capability tags."},
					"os":                           map[string]any{"type": "string", "description": "Default required worker OS ('linux' or 'darwin')."},
					"gpu":                          map[string]any{"type": "boolean", "description": "Default GPU/Metal requirement."},
					"min_memory_mb":                map[string]any{"type": "integer", "description": "Default minimum worker memory in MiB."},
					"sync_mode":                    map[string]any{"type": "string", "enum": []string{"auto", "origin", "bundle"}},
					"include_dirty":                map[string]any{"type": "boolean"},
					"model":                        map[string]any{"type": "string"},
					"effort":                       map[string]any{"type": "string"},
					"mode":                         map[string]any{"type": "string"},
					"sandbox":                      map[string]any{"type": "boolean"},
					"dangerously_skip_permissions": map[string]any{"type": "boolean"},
					"setup_command":                map[string]any{"type": "string"},
					"run_env_setup":                map[string]any{"type": "boolean"},
					"auto_commit":                  map[string]any{"type": "boolean"},
					"timeout_seconds":              map[string]any{"type": "integer"},
					"max_retries":                  map[string]any{"type": "integer", "description": "Failover retries on transient dispatch errors (default 1)."},
					"wait":                         map[string]any{"type": "boolean", "description": "Wait for all tasks with work-stealing overflow queueing (default false for async launch)."},
					"collect":                      map[string]any{"type": "boolean", "description": "Collect finished commits serially into local branches (implies wait=true)."},
					"cleanup":                      map[string]any{"type": "boolean", "description": "Delete remote job worktrees after collecting."},
					"check_conflicts":              map[string]any{"type": "boolean", "description": "Run pairwise git merge-tree conflict checks on collected branches (default true when collect=true)."},
					"force":                        map[string]any{"type": "boolean"},
					"tasks": map[string]any{
						"type":        "array",
						"description": "List of independent tasks to schedule across workers.",
						"items": map[string]any{
							"type":     "object",
							"required": []string{"prompt"},
							"properties": map[string]any{
								"id":                           map[string]any{"type": "string"},
								"prompt":                       map[string]any{"type": "string"},
								"repo_path":                    map[string]any{"type": "string"},
								"branch":                       map[string]any{"type": "string"},
								"worker":                       map[string]any{"type": "string"},
								"tags":                         map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
								"os":                           map[string]any{"type": "string"},
								"gpu":                          map[string]any{"type": "boolean"},
								"min_memory_mb":                map[string]any{"type": "integer"},
								"model":                        map[string]any{"type": "string"},
								"effort":                       map[string]any{"type": "string"},
								"mode":                         map[string]any{"type": "string"},
								"dangerously_skip_permissions": map[string]any{"type": "boolean"},
								"timeout_seconds":              map[string]any{"type": "integer"},
							},
						},
					},
				},
			},
		},
		{
			Name:        "fleet_continue",
			Description: "Send a follow-up prompt to an existing worker job using its saved conversation_id and worktree.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"job_id", "prompt"},
				"properties": map[string]any{
					"job_id":                       map[string]any{"type": "string"},
					"worker":                       map[string]any{"type": "string"},
					"prompt":                       map[string]any{"type": "string"},
					"model":                        map[string]any{"type": "string"},
					"effort":                       map[string]any{"type": "string"},
					"mode":                         map[string]any{"type": "string"},
					"sandbox":                      map[string]any{"type": "boolean"},
					"dangerously_skip_permissions": map[string]any{"type": "boolean"},
					"timeout_seconds":              map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "fleet_collect",
			Description: "Download a finished job's delta git bundle over Tailscale and import its commits into a local git branch (fleet/<job_id>).",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"job_id"},
				"properties": map[string]any{
					"job_id":    map[string]any{"type": "string"},
					"worker":    map[string]any{"type": "string"},
					"repo_path": map[string]any{"type": "string", "description": "Local git repo path to import the branch into."},
					"branch":    map[string]any{"type": "string", "description": "Optional local branch name (defaults to fleet/<job_id>)."},
					"force":     map[string]any{"type": "boolean", "description": "Allow overwriting an existing non-fleet/* local branch."},
					"cleanup":   map[string]any{"type": "boolean", "description": "Delete remote job worktree after collecting."},
				},
			},
		},
		{
			Name:        "fleet_cancel",
			Description: "Cancel a running job on a remote worker.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"job_id"},
				"properties": map[string]any{
					"job_id": map[string]any{"type": "string"},
					"worker": map[string]any{"type": "string"},
				},
			},
		},
		{
			Name:        "fleet_cleanup",
			Description: "Remove a finished job's remote worktree, branch, and metadata.",
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"job_id"},
				"properties": map[string]any{
					"job_id": map[string]any{"type": "string"},
					"worker": map[string]any{"type": "string"},
				},
			},
		},
	}
}
