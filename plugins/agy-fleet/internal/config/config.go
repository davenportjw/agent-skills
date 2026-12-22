package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"agy-fleet/internal/types"
)

// StaticWorkerEntry allows registering explicit worker URLs or overrides alongside Tailscale discovery.
type StaticWorkerEntry struct {
	Name  string   `json:"name"`
	URL   string   `json:"url"`
	Token string   `json:"token,omitempty"`
	Tags  []string `json:"tags,omitempty"`
}

// CoordinatorConfig is stored at ~/.agy-fleet/config.json (mode 0600).
type CoordinatorConfig struct {
	Token               string              `json:"token,omitempty"`
	DefaultPort         int                 `json:"default_port,omitempty"`
	TailscaleTag        string              `json:"tailscale_tag,omitempty"`
	DiscoverAllPeers    *bool               `json:"discover_all_peers,omitempty"`
	Workers             []StaticWorkerEntry `json:"workers,omitempty"`
	DefaultSyncMode     string              `json:"default_sync_mode,omitempty"`
	DefaultTimeoutSec   int                 `json:"default_timeout_seconds,omitempty"`
	DefaultDangerously  bool                `json:"default_dangerously_skip_permissions,omitempty"`
}

func (c *CoordinatorConfig) ShouldDiscoverAllPeers() bool {
	if c.DiscoverAllPeers == nil {
		return false
	}
	return *c.DiscoverAllPeers
}

func BoolPtr(v bool) *bool { return &v }

// WorkerConfig is stored at ~/.agy-fleet/worker.json (mode 0600).
type WorkerConfig struct {
	Name              string   `json:"name,omitempty"`
	Bind              string   `json:"bind,omitempty"`
	Port              int      `json:"port,omitempty"`
	Token             string   `json:"token,omitempty"`
	AllowedUsers      []string `json:"allowed_users,omitempty"`
	InsecureNoAuth    bool     `json:"insecure_no_auth,omitempty"`
	AllowPublicBind   bool     `json:"allow_public_bind,omitempty"`
	DataDir           string   `json:"data_dir,omitempty"`
	Tags              []string `json:"tags,omitempty"`
	MaxConcurrentJobs int      `json:"max_concurrent_jobs,omitempty"`
	AgyBin            string   `json:"agy_bin,omitempty"`
	AllowSetupScripts bool     `json:"allow_setup_scripts,omitempty"`
	WorktreeTTLHours  int               `json:"worktree_ttl_hours,omitempty"`
	MaxBundleMB       int64             `json:"max_bundle_mb,omitempty"`
	Pack              *types.PackState  `json:"pack,omitempty"`
	PackEnv           map[string]string `json:"pack_env,omitempty"`
}

func BaseDir() (string, error) {
	if override := strings.TrimSpace(os.Getenv("AGY_FLEET_DIR")); override != "" {
		return override, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".agy-fleet"), nil
}

func CoordinatorConfigPath() (string, error) {
	dir, err := BaseDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "config.json"), nil
}

func WorkerConfigPath() (string, error) {
	dir, err := BaseDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "worker.json"), nil
}

func PacksDir() (string, error) {
	dir, err := BaseDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "packs"), nil
}

func LoadCoordinatorConfig() (*CoordinatorConfig, error) {
	cfg := &CoordinatorConfig{
		DefaultPort:       types.DefaultPort,
		DefaultSyncMode:   "auto",
		DefaultTimeoutSec: int(types.DefaultJobTimeout.Seconds()),
	}
	p, err := CoordinatorConfigPath()
	if err != nil {
		return cfg, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			applyCoordinatorEnv(cfg)
			return cfg, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(data, cfg); err != nil {
		return nil, fmt.Errorf("parse %s: %w", p, err)
	}
	if cfg.DefaultPort <= 0 {
		cfg.DefaultPort = types.DefaultPort
	}
	if cfg.DefaultSyncMode == "" {
		cfg.DefaultSyncMode = "auto"
	}
	if cfg.DefaultTimeoutSec <= 0 {
		cfg.DefaultTimeoutSec = int(types.DefaultJobTimeout.Seconds())
	}
	applyCoordinatorEnv(cfg)
	return cfg, nil
}

func applyCoordinatorEnv(cfg *CoordinatorConfig) {
	if tok := strings.TrimSpace(os.Getenv("AGY_FLEET_TOKEN")); tok != "" {
		cfg.Token = tok
	}
	if tag := strings.TrimSpace(os.Getenv("AGY_FLEET_TAILSCALE_TAG")); tag != "" {
		cfg.TailscaleTag = tag
	}
}

func SaveCoordinatorConfig(cfg *CoordinatorConfig) error {
	p, err := CoordinatorConfigPath()
	if err != nil {
		return err
	}
	return writeJSONAtomic(p, cfg, 0o600)
}

func LoadWorkerConfig() (*WorkerConfig, error) {
	cfg, err := LoadWorkerConfigFile()
	if err != nil {
		return cfg, err
	}
	applyWorkerEnv(cfg)
	return cfg, nil
}

// LoadWorkerConfigFile loads ~/.agy-fleet/worker.json without merging transient environment overrides
// (such as AGY_FLEET_TOKEN or AGY_BIN), so callers that update and re-save worker.json never persist env secrets.
func LoadWorkerConfigFile() (*WorkerConfig, error) {
	base, err := BaseDir()
	if err != nil {
		return nil, err
	}
	cfg := &WorkerConfig{
		Port:              types.DefaultPort,
		DataDir:           base,
		MaxConcurrentJobs: types.DefaultMaxJobs,
		AgyBin:            "agy",
		WorktreeTTLHours:  24,
		MaxBundleMB:       512,
	}
	p, err := WorkerConfigPath()
	if err != nil {
		return cfg, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cfg, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(data, cfg); err != nil {
		return nil, fmt.Errorf("parse %s: %w", p, err)
	}
	if cfg.Port <= 0 {
		cfg.Port = types.DefaultPort
	}
	if cfg.DataDir == "" {
		cfg.DataDir = base
	}
	if cfg.MaxConcurrentJobs <= 0 {
		cfg.MaxConcurrentJobs = types.DefaultMaxJobs
	}
	if cfg.AgyBin == "" {
		cfg.AgyBin = "agy"
	}
	if cfg.WorktreeTTLHours <= 0 {
		cfg.WorktreeTTLHours = 24
	}
	if cfg.MaxBundleMB <= 0 {
		cfg.MaxBundleMB = 512
	}
	return cfg, nil
}

func applyWorkerEnv(cfg *WorkerConfig) {
	if tok := strings.TrimSpace(os.Getenv("AGY_FLEET_TOKEN")); tok != "" {
		cfg.Token = tok
	}
	if bin := strings.TrimSpace(os.Getenv("AGY_BIN")); bin != "" {
		cfg.AgyBin = bin
	}
}

func SaveWorkerConfig(cfg *WorkerConfig) error {
	p, err := WorkerConfigPath()
	if err != nil {
		return err
	}
	return writeJSONAtomic(p, cfg, 0o600)
}

func GenerateToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "agyf_" + hex.EncodeToString(buf), nil
}

func EnsureCoordinatorToken() (string, *CoordinatorConfig, error) {
	cfg, err := LoadCoordinatorConfig()
	if err != nil {
		return "", nil, err
	}
	if cfg.Token != "" {
		return cfg.Token, cfg, nil
	}
	tok, err := GenerateToken()
	if err != nil {
		return "", nil, err
	}
	cfg.Token = tok
	if err := SaveCoordinatorConfig(cfg); err != nil {
		return "", nil, err
	}
	return tok, cfg, nil
}

func writeJSONAtomic(path string, v any, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
