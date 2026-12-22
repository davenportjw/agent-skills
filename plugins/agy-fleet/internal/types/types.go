package types

import (
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	DefaultPort          = 7420
	DefaultMaxJobs       = 2
	DefaultJobTimeout    = 30 * time.Minute
	DefaultMaxBundleSize = 512 << 20 // 512 MiB
	DefaultWorktreeTTL   = 24 * time.Hour
)

type JobStatus string

const (
	JobStatusQueued    JobStatus = "queued"
	JobStatusSyncing   JobStatus = "syncing"
	JobStatusSetup     JobStatus = "setup"
	JobStatusRunning   JobStatus = "running"
	JobStatusDone      JobStatus = "done"
	JobStatusFailed    JobStatus = "failed"
	JobStatusCancelled JobStatus = "cancelled"
)

func (s JobStatus) IsTerminal() bool {
	return s == JobStatusDone || s == JobStatusFailed || s == JobStatusCancelled
}

// PackState records the declarative environment pack applied to a worker.
type PackState struct {
	Name      string            `json:"name"`
	Digest    string            `json:"digest"`
	AppliedAt time.Time         `json:"applied_at,omitzero"`
	Tools     map[string]string `json:"tools,omitempty"`
	Bins      []string          `json:"bins,omitempty"`
	Verified  *bool             `json:"verified,omitempty"`
}

// HealthResponse is returned by GET /health on each worker daemon.
type HealthResponse struct {
	Status            string     `json:"status"`
	Name              string     `json:"name"`
	Hostname          string     `json:"hostname,omitempty"`
	OS                string     `json:"os,omitempty"`
	Arch              string     `json:"arch,omitempty"`
	CPUs              int        `json:"cpus,omitempty"`
	MemoryMB          int64      `json:"memory_mb,omitempty"`
	DiskFreeGB        int64      `json:"disk_free_gb,omitempty"`
	GPU               string     `json:"gpu,omitempty"`
	Metal             bool       `json:"metal,omitempty"`
	Tags              []string   `json:"tags,omitempty"`
	Toolchains        []string   `json:"toolchains,omitempty"`
	Pack              *PackState `json:"pack,omitempty"`
	MaxBundleMB       int64      `json:"max_bundle_mb,omitempty"`
	AgyVersion        string     `json:"agy_version,omitempty"`
	AgyAvailable      bool       `json:"agy_available,omitempty"`
	OriginGitAuth     bool       `json:"origin_git_auth,omitempty"`
	AllowSetupScripts bool       `json:"allow_setup_scripts,omitempty"`
	MaxConcurrentJobs int        `json:"max_concurrent_jobs,omitempty"`
	ActiveJobs        int        `json:"active_jobs,omitempty"`
	CachedRepos       []string   `json:"cached_repos,omitempty"`
	AuthRequired      bool       `json:"auth_required,omitempty"`
	StartedAt         time.Time  `json:"started_at,omitzero"`
	Version           string     `json:"version,omitempty"`
}

// RepoRefsResponse is returned by GET /repos/{key}/refs.
type RepoRefsResponse struct {
	RepoKey string            `json:"repo_key"`
	Exists  bool              `json:"exists"`
	Refs    map[string]string `json:"refs,omitempty"`
	SHAs    []string          `json:"shas,omitempty"`
}

// SyncOriginRequest is sent to POST /repos/{key}/sync when syncing directly from origin.
type SyncOriginRequest struct {
	RemoteURL string `json:"remote_url"`
	BaseSHA   string `json:"base_sha"`
}

// SyncResponse is returned by POST /repos/{key}/sync.
type SyncResponse struct {
	RepoKey string `json:"repo_key"`
	BaseSHA string `json:"base_sha"`
	Mode    string `json:"mode"`
	Synced  bool   `json:"synced"`
}

// CreateJobRequest is sent to POST /jobs.
type CreateJobRequest struct {
	JobID                      string `json:"job_id,omitempty"`
	RepoKey                    string `json:"repo_key"`
	BaseSHA                    string `json:"base_sha"`
	Branch                     string `json:"branch,omitempty"`
	DirtyPatch                 string `json:"dirty_patch,omitempty"`
	Prompt                     string `json:"prompt"`
	Model                      string `json:"model,omitempty"`
	Effort                     string `json:"effort,omitempty"`
	Mode                       string `json:"mode,omitempty"`
	Sandbox                    bool   `json:"sandbox,omitempty"`
	DangerouslySkipPermissions bool   `json:"dangerously_skip_permissions,omitempty"`
	JSONSchema                 string `json:"json_schema,omitempty"`
	TimeoutSeconds             int    `json:"timeout_seconds,omitempty"`
	SetupCommand               string `json:"setup_command,omitempty"`
	RunEnvSetup                bool   `json:"run_env_setup,omitempty"`
	AutoCommit                 *bool  `json:"auto_commit,omitempty"`
}

// ContinueJobRequest is sent to POST /jobs/{id}/continue.
type ContinueJobRequest struct {
	Prompt                     string `json:"prompt"`
	Model                      string `json:"model,omitempty"`
	Effort                     string `json:"effort,omitempty"`
	Mode                       string `json:"mode,omitempty"`
	Sandbox                    bool   `json:"sandbox,omitempty"`
	DangerouslySkipPermissions bool   `json:"dangerously_skip_permissions,omitempty"`
	JSONSchema                 string `json:"json_schema,omitempty"`
	TimeoutSeconds             int    `json:"timeout_seconds,omitempty"`
	AutoCommit                 *bool  `json:"auto_commit,omitempty"`
}

// TokenUsage mirrors the agy headless usage envelope.
type TokenUsage struct {
	InputTokens     int64 `json:"input_tokens,omitempty"`
	OutputTokens    int64 `json:"output_tokens,omitempty"`
	ThinkingTokens  int64 `json:"thinking_tokens,omitempty"`
	CacheReadTokens int64 `json:"cache_read_tokens,omitempty"`
	TotalTokens     int64 `json:"total_tokens,omitempty"`
}

// StepSummary is a condensed representation of an agy stream-json step event.
type StepSummary struct {
	Timestamp time.Time `json:"timestamp"`
	Event     string    `json:"event"`
	StepIndex int       `json:"step_index,omitempty"`
	StepType  string    `json:"step_type,omitempty"`
	State     string    `json:"state,omitempty"`
	ToolName  string    `json:"tool_name,omitempty"`
	Summary   string    `json:"summary,omitempty"`
}

// JobRecord is persisted in <jobDir>/status.json and returned by GET /jobs/{id}.
type JobRecord struct {
	JobID            string         `json:"job_id"`
	WorkerName       string         `json:"worker_name,omitempty"`
	RepoKey          string         `json:"repo_key"`
	Branch           string         `json:"branch"`
	BaseSHA          string         `json:"base_sha"`
	HeadSHA          string         `json:"head_sha,omitempty"`
	CommitsAhead     int            `json:"commits_ahead,omitempty"`
	DiffStat         string         `json:"diff_stat,omitempty"`
	DirtyFiles       []string       `json:"dirty_files,omitempty"`
	WorktreePath     string         `json:"worktree_path,omitempty"`
	Prompt           string         `json:"prompt"`
	Status           JobStatus      `json:"status"`
	ConversationID   string         `json:"conversation_id,omitempty"`
	TurnCount        int            `json:"turn_count"`
	TurnStartOffset  int64          `json:"turn_start_offset,omitempty"`
	Response         string         `json:"response,omitempty"`
	StructuredOutput any            `json:"structured_output,omitempty"`
	Error            string         `json:"error,omitempty"`
	StderrTail       string         `json:"stderr_tail,omitempty"`
	Usage            TokenUsage     `json:"usage,omitempty"`
	RecentSteps      []StepSummary  `json:"recent_steps,omitempty"`
	CreatedAt        time.Time      `json:"created_at"`
	UpdatedAt        time.Time      `json:"updated_at"`
	FinishedAt       *time.Time     `json:"finished_at,omitempty"`
	DurationSeconds  float64        `json:"duration_seconds,omitempty"`
	ExitCode         int            `json:"exit_code,omitempty"`
	AutoCommitted    bool           `json:"auto_committed,omitempty"`
}

// PushRequest is sent to POST /jobs/{id}/push.
type PushRequest struct {
	RemoteURL string `json:"remote_url,omitempty"`
	Branch    string `json:"branch,omitempty"`
}

// ErrorResponse is a structured JSON error payload.
type ErrorResponse struct {
	Error string `json:"error"`
	Code  string `json:"code,omitempty"`
}

// WorkerSelector specifies capability constraints when routing a job.
type WorkerSelector struct {
	Name        string   `json:"name,omitempty"`
	Pack        string   `json:"pack,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	OS          string   `json:"os,omitempty"`
	RequireGPU  bool     `json:"require_gpu,omitempty"`
	MinMemoryMB int64    `json:"min_memory_mb,omitempty"`
}

// FanoutTask describes one independent subtask in a coordinated multi-worker fan-out batch.
type FanoutTask struct {
	ID                         string   `json:"id,omitempty"`
	Prompt                     string   `json:"prompt"`
	RepoPath                   string   `json:"repo_path,omitempty"`
	Branch                     string   `json:"branch,omitempty"`
	Worker                     string   `json:"worker,omitempty"`
	Pack                       string   `json:"pack,omitempty"`
	Tags                       []string `json:"tags,omitempty"`
	OS                         string   `json:"os,omitempty"`
	GPU                        bool     `json:"gpu,omitempty"`
	MinMemoryMB                int64    `json:"min_memory_mb,omitempty"`
	SyncMode                   string   `json:"sync_mode,omitempty"`
	IncludeDirty               *bool    `json:"include_dirty,omitempty"`
	Model                      string   `json:"model,omitempty"`
	Effort                     string   `json:"effort,omitempty"`
	Mode                       string   `json:"mode,omitempty"`
	Sandbox                    *bool    `json:"sandbox,omitempty"`
	DangerouslySkipPermissions *bool    `json:"dangerously_skip_permissions,omitempty"`
	JSONSchema                 string   `json:"json_schema,omitempty"`
	SetupCommand               string   `json:"setup_command,omitempty"`
	RunEnvSetup                *bool    `json:"run_env_setup,omitempty"`
	AutoCommit                 *bool    `json:"auto_commit,omitempty"`
	TimeoutSeconds             int      `json:"timeout_seconds,omitempty"`
}

// WorkerInfo combines discovery metadata with a live health probe.
type WorkerInfo struct {
	Name        string          `json:"name"`
	Alias       string          `json:"alias,omitempty"`
	Source      string          `json:"source,omitempty"`
	URL         string          `json:"url"`
	TailscaleIP string          `json:"tailscale_ip,omitempty"`
	DNSName     string          `json:"dns_name,omitempty"`
	PeerTags    []string        `json:"peer_tags,omitempty"`
	Online      bool            `json:"online"`
	Reachable   bool            `json:"reachable"`
	Trusted     bool            `json:"trusted"`
	AuthToken   string          `json:"-"`
	Error       string          `json:"error,omitempty"`
	Health      *HealthResponse `json:"health,omitempty"`
}

var (
	repoKeyRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$`)
	jobIDRe   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	gitRefRe  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$`)
	shaRe     = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
)

func ValidateRepoKey(key string) error {
	if !repoKeyRe.MatchString(key) {
		return fmt.Errorf("invalid repo_key %q", key)
	}
	for _, seg := range strings.Split(key, "/") {
		if seg == "." || seg == ".." || seg == "" {
			return fmt.Errorf("invalid repo_key %q", key)
		}
	}
	return nil
}

func ValidateJobID(id string) error {
	if !jobIDRe.MatchString(id) || strings.Contains(id, "..") {
		return fmt.Errorf("invalid job_id %q", id)
	}
	return nil
}

func ValidateGitSHA(sha string) error {
	if !shaRe.MatchString(sha) {
		return fmt.Errorf("invalid git commit sha %q", sha)
	}
	return nil
}

func ValidateGitRef(ref string) error {
	if !gitRefRe.MatchString(ref) || strings.Contains(ref, "..") || strings.HasPrefix(ref, "-") || strings.HasSuffix(ref, "/") || strings.HasSuffix(ref, ".lock") {
		return fmt.Errorf("invalid git ref %q", ref)
	}
	return nil
}

func ValidateRemoteURL(u string) error {
	if u == "" || strings.HasPrefix(u, "-") {
		return fmt.Errorf("invalid remote_url %q", u)
	}
	for _, prefix := range []string{"https://", "http://", "ssh://", "git@"} {
		if strings.HasPrefix(u, prefix) {
			return nil
		}
	}
	return fmt.Errorf("unsupported remote_url scheme %q", u)
}

// SafeSubpath verifies that joining base and rel stays strictly within base.
func SafeSubpath(base, rel string) (string, error) {
	absBase, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	target := filepath.Clean(filepath.Join(absBase, rel))
	if target == absBase {
		return "", errors.New("subpath resolves to base directory")
	}
	if !strings.HasPrefix(target, absBase+string(filepath.Separator)) {
		return "", fmt.Errorf("path %q escapes base %q", rel, absBase)
	}
	return target, nil
}

// NormalizeRepoKey converts a remote URL or directory name into a safe repo key.
func NormalizeRepoKey(remoteURL, dirPath string) string {
	if remoteURL != "" {
		s := strings.TrimSpace(remoteURL)
		s = strings.TrimSuffix(s, ".git")
		s = strings.TrimSuffix(s, "/")
		// Handle git@github.com:owner/repo
		if idx := strings.Index(s, ":"); strings.HasPrefix(s, "git@") && idx > 0 {
			s = s[idx+1:]
		} else if idx := strings.Index(s, "://"); idx > 0 {
			rest := s[idx+3:]
			if slash := strings.Index(rest, "/"); slash > 0 {
				s = rest[slash+1:]
			}
		}
		parts := strings.Split(strings.Trim(s, "/"), "/")
		if len(parts) >= 2 {
			candidate := sanitizeSegment(parts[len(parts)-2]) + "/" + sanitizeSegment(parts[len(parts)-1])
			if ValidateRepoKey(candidate) == nil {
				return candidate
			}
		}
	}
	base := sanitizeSegment(filepath.Base(dirPath))
	if base == "" {
		base = "repo"
	}
	return "local/" + base
}

func sanitizeSegment(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), ".-")
	if len(out) > 63 {
		out = out[:63]
	}
	return out
}
