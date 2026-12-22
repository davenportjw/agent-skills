package pack

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	"agy-fleet/internal/config"
	"agy-fleet/internal/types"
)

// ToolSpec defines a single user-space toolchain to provision consistently on a worker.
type ToolSpec struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// PackSpec is a declarative, container-image-like environment specification for agy-fleet workers.
type PackSpec struct {
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	OS          []string          `json:"os,omitempty"`
	MaxJobs     int               `json:"max_jobs,omitempty"`
	MaxBundleMB int64             `json:"max_bundle_mb,omitempty"`
	Tags        []string          `json:"tags,omitempty"`
	Tools       []ToolSpec        `json:"tools,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Verify      []string          `json:"verify,omitempty"`
	Repos       []string          `json:"repos,omitempty"`
}

// ApplyResult summarizes applying a PackSpec on a worker node.
type ApplyResult struct {
	Pack       types.PackState   `json:"pack"`
	PackBinDir string            `json:"pack_bin_dir"`
	Verified   map[string]string `json:"verified,omitempty"`
	Warnings   []string          `json:"warnings,omitempty"`
}

var (
	packNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,47}$`)
	versionRe  = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$`)
	envKeyRe   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	tagRe      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63}$`)

	supportedTools = map[string]bool{
		"node": true,
		"go":   true,
		"uv":   true,
		"rust": true,
		"gh":   true,
		"jq":   true,
	}

	blockedEnvKeys = map[string]bool{
		"PATH":                  true,
		"LD_PRELOAD":            true,
		"LD_LIBRARY_PATH":       true,
		"DYLD_INSERT_LIBRARIES": true,
		"DYLD_LIBRARY_PATH":     true,
		"HOME":                  true,
		"USER":                  true,
		"AGY_FLEET_TOKEN":       true,
	}
)

// BuiltinPacks returns ready-to-use environment packs with pinned, reproducible tool versions.
func BuiltinPacks() []PackSpec {
	return []PackSpec{
		{
			Name:        "web-node",
			Description: "Node.js LTS + Python (uv) for TypeScript, React, Vite, and Python web/agent projects",
			OS:          []string{"linux", "darwin"},
			MaxJobs:     2,
			MaxBundleMB: 2048,
			Tags:        []string{"web"},
			Tools: []ToolSpec{
				{Name: "node", Version: "22.14.0"},
				{Name: "uv", Version: "0.6.12"},
			},
			Verify: []string{"node -v", "npm -v", "uv --version", "python3 --version", "git --version"},
		},
		{
			Name:        "dev-standard",
			Description: "Consistent Node.js LTS, Python (uv), and Go developer environment for multi-repo offloading",
			OS:          []string{"linux", "darwin"},
			MaxJobs:     2,
			MaxBundleMB: 4096,
			Tags:        []string{"dev"},
			Tools: []ToolSpec{
				{Name: "node", Version: "22.14.0"},
				{Name: "go", Version: "1.24.2"},
				{Name: "uv", Version: "0.6.12"},
			},
			Verify: []string{"node -v", "npm -v", "go version", "uv --version", "python3 --version", "git --version"},
		},
		{
			Name:        "systems",
			Description: "Full systems & backend toolchain: Node.js LTS, Go, Rust (stable), and Python (uv)",
			OS:          []string{"linux", "darwin"},
			MaxJobs:     2,
			MaxBundleMB: 4096,
			Tags:        []string{"systems"},
			Tools: []ToolSpec{
				{Name: "node", Version: "22.14.0"},
				{Name: "go", Version: "1.24.2"},
				{Name: "uv", Version: "0.6.12"},
				{Name: "rust", Version: "stable"},
			},
			Verify: []string{"node -v", "go version", "rustc --version", "cargo --version", "uv --version", "git --version"},
		},
	}
}

// Validate checks PackSpec fields for safety and consistency before digesting or applying.
func (p *PackSpec) Validate() error {
	if p == nil {
		return errors.New("pack spec is nil")
	}
	p.Name = strings.ToLower(strings.TrimSpace(p.Name))
	if !packNameRe.MatchString(p.Name) {
		return fmt.Errorf("invalid pack name %q (expected lowercase alphanumeric/._- up to 48 chars)", p.Name)
	}
	if p.MaxJobs < 0 || p.MaxJobs > 32 {
		return fmt.Errorf("invalid max_jobs %d (expected 0..32)", p.MaxJobs)
	}
	if p.MaxBundleMB < 0 || p.MaxBundleMB > 32768 {
		return fmt.Errorf("invalid max_bundle_mb %d (expected 0..32768)", p.MaxBundleMB)
	}
	for _, osName := range p.OS {
		norm := strings.ToLower(strings.TrimSpace(osName))
		if norm != "linux" && norm != "darwin" {
			return fmt.Errorf("unsupported pack os %q (expected linux or darwin)", osName)
		}
	}
	seenTools := make(map[string]bool)
	for i := range p.Tools {
		tName := strings.ToLower(strings.TrimSpace(p.Tools[i].Name))
		tVer := strings.TrimSpace(p.Tools[i].Version)
		if !supportedTools[tName] {
			return fmt.Errorf("unsupported pack tool %q (supported: node, go, uv, rust, gh, jq)", p.Tools[i].Name)
		}
		if seenTools[tName] {
			return fmt.Errorf("duplicate pack tool %q", tName)
		}
		seenTools[tName] = true
		if tVer == "" {
			return fmt.Errorf("pack tool %q requires a version (e.g. '22.14.0', '1.24.2', 'stable')", tName)
		}
		tVer = strings.TrimPrefix(tVer, "v")
		if !versionRe.MatchString(tVer) || strings.Contains(tVer, "..") {
			return fmt.Errorf("invalid version %q for tool %q", p.Tools[i].Version, tName)
		}
		p.Tools[i].Name = tName
		p.Tools[i].Version = tVer
	}
	for _, tag := range p.Tags {
		t := strings.TrimSpace(tag)
		if t != "" && !tagRe.MatchString(t) {
			return fmt.Errorf("invalid pack tag %q", tag)
		}
	}
	for k, v := range p.Env {
		if !envKeyRe.MatchString(k) {
			return fmt.Errorf("invalid env key %q", k)
		}
		if blockedEnvKeys[strings.ToUpper(k)] {
			return fmt.Errorf("env key %q is reserved and cannot be overridden by a pack", k)
		}
		if strings.ContainsAny(v, "\x00\n\r") {
			return fmt.Errorf("env value for %q must not contain NUL or newlines", k)
		}
	}
	return nil
}

// Digest computes a deterministic short container-image-like digest (sha256:<12hex>)
// over the normalized functional fields of the pack (excluding description and local repo paths).
func (p *PackSpec) Digest() string {
	type canonical struct {
		Name        string            `json:"name"`
		OS          []string          `json:"os,omitempty"`
		MaxJobs     int               `json:"max_jobs,omitempty"`
		MaxBundleMB int64             `json:"max_bundle_mb,omitempty"`
		Tags        []string          `json:"tags,omitempty"`
		Tools       []ToolSpec        `json:"tools,omitempty"`
		Env         map[string]string `json:"env,omitempty"`
	}
	osList := normalizeLowerSorted(p.OS)
	tags := normalizeLowerSorted(p.Tags)
	tools := append([]ToolSpec(nil), p.Tools...)
	sort.Slice(tools, func(i, j int) bool {
		return strings.ToLower(tools[i].Name) < strings.ToLower(tools[j].Name)
	})
	for i := range tools {
		tools[i].Name = strings.ToLower(strings.TrimSpace(tools[i].Name))
		tools[i].Version = strings.TrimPrefix(strings.TrimSpace(tools[i].Version), "v")
	}
	c := canonical{
		Name:        strings.ToLower(strings.TrimSpace(p.Name)),
		OS:          osList,
		MaxJobs:     p.MaxJobs,
		MaxBundleMB: p.MaxBundleMB,
		Tags:        tags,
		Tools:       tools,
		Env:         p.Env,
	}
	b, _ := json.Marshal(c)
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])[:12]
}

// Resolve loads a PackSpec from a JSON file path, ~/.agy-fleet/packs/<name>.json, or BuiltinPacks().
func Resolve(nameOrPath string) (*PackSpec, string, error) {
	ref := strings.TrimSpace(nameOrPath)
	if ref == "" {
		return nil, "", errors.New("pack name or file path is required")
	}

	// 1. Direct file path if it exists on disk or looks like a path.
	if info, err := os.Stat(ref); err == nil && !info.IsDir() {
		spec, err := LoadFile(ref)
		return spec, "file:" + ref, err
	}
	if strings.ContainsRune(ref, os.PathSeparator) || strings.HasSuffix(strings.ToLower(ref), ".json") {
		return nil, "", fmt.Errorf("pack file %q not found", ref)
	}

	// 2. Saved user pack in ~/.agy-fleet/packs/<name>.json.
	if packNameRe.MatchString(strings.ToLower(ref)) {
		if dir, err := config.PacksDir(); err == nil {
			cand := filepath.Join(dir, strings.ToLower(ref)+".json")
			if _, serr := os.Stat(cand); serr == nil {
				spec, lerr := LoadFile(cand)
				return spec, "saved:" + cand, lerr
			}
		}
	}

	// 3. Built-in packs.
	for _, bp := range BuiltinPacks() {
		if strings.EqualFold(bp.Name, ref) {
			cp := bp
			if err := cp.Validate(); err != nil {
				return nil, "", err
			}
			return &cp, "builtin", nil
		}
	}
	return nil, "", fmt.Errorf("pack %q not found (run `agy-fleet pack list` to see built-in and saved packs)", ref)
}

func LoadFile(p string) (*PackSpec, error) {
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var spec PackSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("parse pack %s: %w", p, err)
	}
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	return &spec, nil
}

// Save writes a validated PackSpec to ~/.agy-fleet/packs/<name>.json.
func Save(spec *PackSpec) (string, error) {
	if err := spec.Validate(); err != nil {
		return "", err
	}
	dir, err := config.PacksDir()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	target := filepath.Join(dir, spec.Name+".json")
	data, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return "", err
	}
	data = append(data, '\n')
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, target); err != nil {
		return "", err
	}
	return target, nil
}

// ListAll returns saved packs merged over built-in packs (user packs override built-ins of the same name).
type PackListEntry struct {
	Spec   PackSpec `json:"spec"`
	Digest string   `json:"digest"`
	Source string   `json:"source"`
}

func ListAll() []PackListEntry {
	byName := make(map[string]PackListEntry)
	for _, bp := range BuiltinPacks() {
		_ = bp.Validate()
		byName[bp.Name] = PackListEntry{Spec: bp, Digest: bp.Digest(), Source: "builtin"}
	}
	if dir, err := config.PacksDir(); err == nil {
		if entries, rerr := os.ReadDir(dir); rerr == nil {
			for _, e := range entries {
				if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".json") {
					continue
				}
				full := filepath.Join(dir, e.Name())
				if spec, lerr := LoadFile(full); lerr == nil {
					byName[spec.Name] = PackListEntry{Spec: *spec, Digest: spec.Digest(), Source: "saved:" + full}
				}
			}
		}
	}
	out := make([]PackListEntry, 0, len(byName))
	for _, item := range byName {
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Spec.Name < out[j].Spec.Name })
	return out
}

// PackBinDir returns <dataDir>/pack-bin where active pack tool symlinks live.
func PackBinDir(dataDir string) string {
	return filepath.Join(dataDir, "pack-bin")
}

// ApplyOptions controls local worker provisioning.
type ApplyOptions struct {
	DataDir      string
	HTTPClient   *http.Client
	DownloadBase map[string]string // Optional test override URLs per tool name
	SkipVerify   bool
	LogWriter    io.Writer
}

// ApplyLocal installs all pack tools into user-space (<dataDir>/tools/), reconciles
// <dataDir>/pack-bin symlinks, runs verification checks, and updates worker.json metadata
// (preserving auth/bind/name without persisting transient env vars). Zero sudo required.
func ApplyLocal(ctx context.Context, spec *PackSpec, opts ApplyOptions) (*ApplyResult, error) {
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	if len(spec.OS) > 0 {
		allowed := false
		for _, o := range spec.OS {
			if strings.EqualFold(o, runtime.GOOS) {
				allowed = true
				break
			}
		}
		if !allowed {
			return nil, fmt.Errorf("pack %q targets OS %v, which does not include %s", spec.Name, spec.OS, runtime.GOOS)
		}
	}

	wcfg, err := config.LoadWorkerConfigFile()
	if err != nil {
		return nil, err
	}

	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" {
		dataDir = strings.TrimSpace(wcfg.DataDir)
	}
	if dataDir == "" {
		dataDir, err = config.BaseDir()
		if err != nil {
			return nil, err
		}
	}
	toolsRoot := filepath.Join(dataDir, "tools")
	packBin := PackBinDir(dataDir)
	if err := os.MkdirAll(toolsRoot, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(packBin, 0o755); err != nil {
		return nil, err
	}

	hc := opts.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Minute}
	}
	logOut := opts.LogWriter
	if logOut == nil {
		logOut = io.Discard
	}

	// Stage desired symlinks in a map, then reconcile pack-bin cleanly without stale tool links.
	desiredLinks := make(map[string]string)
	installedVersions := make(map[string]string)

	for _, tool := range spec.Tools {
		fmt.Fprintf(logOut, "[pack:%s] ensuring %s@%s...\n", spec.Name, tool.Name, tool.Version)
		bins, detectedVer, err := provisionTool(ctx, hc, toolsRoot, tool, opts.DownloadBase)
		if err != nil {
			return nil, fmt.Errorf("provision %s@%s: %w", tool.Name, tool.Version, err)
		}
		for binName, targetPath := range bins {
			desiredLinks[binName] = targetPath
		}
		installedVersions[tool.Name] = detectedVer
	}

	// Reconcile pack-bin symlinks: atomically swap desired symlinks via rename, then remove stale links.
	for binName, target := range desiredLinks {
		linkPath := filepath.Join(packBin, binName)
		tmpLink := linkPath + ".tmp"
		_ = os.Remove(tmpLink)
		if err := os.Symlink(target, tmpLink); err != nil {
			return nil, fmt.Errorf("symlink %s -> %s: %w", linkPath, target, err)
		}
		if err := os.Rename(tmpLink, linkPath); err != nil {
			_ = os.Remove(tmpLink)
			return nil, fmt.Errorf("replace symlink %s -> %s: %w", linkPath, target, err)
		}
	}
	if existingEntries, err := os.ReadDir(packBin); err == nil {
		for _, e := range existingEntries {
			if _, keep := desiredLinks[e.Name()]; !keep {
				_ = os.Remove(filepath.Join(packBin, e.Name()))
			}
		}
	}

	// Run verification checks BEFORE persisting pack state so verification status is recorded accurately.
	verifiedMap := make(map[string]string)
	var warnings []string
	allVerified := true
	if !opts.SkipVerify {
		childEnv := BuildPackChildEnv(os.Environ(), dataDir, spec.Env)
		for _, checkCmd := range spec.Verify {
			trimmed := strings.TrimSpace(checkCmd)
			if trimmed == "" {
				continue
			}
			vctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			cmd := exec.CommandContext(vctx, "sh", "-c", trimmed)
			cmd.Env = childEnv
			out, verr := cmd.CombinedOutput()
			cancel()
			line := firstNonEmptyLine(string(out))
			if verr != nil {
				allVerified = false
				warnings = append(warnings, fmt.Sprintf("verify %q failed: %s (%v)", trimmed, line, verr))
			} else {
				verifiedMap[trimmed] = line
			}
		}
	}

	// Persist worker.json cleanly (loaded from disk without env overrides).
	provisionedBins := make([]string, 0, len(desiredLinks))
	for binName := range desiredLinks {
		provisionedBins = append(provisionedBins, binName)
	}
	sort.Strings(provisionedBins)

	packState := types.PackState{
		Name:      spec.Name,
		Digest:    spec.Digest(),
		AppliedAt: time.Now().UTC(),
		Tools:     installedVersions,
		Bins:      provisionedBins,
		Verified:  config.BoolPtr(allVerified),
	}
	wcfg.Pack = &packState
	wcfg.PackEnv = cloneStringMap(spec.Env)
	if spec.MaxJobs > 0 {
		wcfg.MaxConcurrentJobs = spec.MaxJobs
	}
	if spec.MaxBundleMB > 0 {
		wcfg.MaxBundleMB = spec.MaxBundleMB
	}
	wcfg.Tags = mergePackTags(wcfg.Tags, spec.Name, spec.Tags)
	if err := config.SaveWorkerConfig(wcfg); err != nil {
		return nil, fmt.Errorf("save worker.json: %w", err)
	}

	return &ApplyResult{
		Pack:       packState,
		PackBinDir: packBin,
		Verified:   verifiedMap,
		Warnings:   warnings,
	}, nil
}

// BuildPackChildEnv prepends <dataDir>/pack-bin to PATH and applies pack env vars (plus RUSTUP_HOME/CARGO_HOME if present).
func BuildPackChildEnv(baseEnv []string, dataDir string, packEnv map[string]string) []string {
	envMap := make(map[string]string, len(baseEnv)+len(packEnv)+4)
	var keys []string
	setKV := func(k, v string) {
		if _, exists := envMap[k]; !exists {
			keys = append(keys, k)
		}
		envMap[k] = v
	}
	for _, entry := range baseEnv {
		if idx := strings.IndexByte(entry, '='); idx > 0 {
			setKV(entry[:idx], entry[idx+1:])
		}
	}
	for k, v := range packEnv {
		if envKeyRe.MatchString(k) && !blockedEnvKeys[strings.ToUpper(k)] {
			setKV(k, v)
		}
	}
	if dataDir != "" {
		packBin := PackBinDir(dataDir)
		curPath := envMap["PATH"]
		if curPath == "" {
			curPath = "/usr/local/bin:/usr/bin:/bin"
		}
		if !strings.HasPrefix(curPath, packBin+string(os.PathListSeparator)) {
			setKV("PATH", packBin+string(os.PathListSeparator)+curPath)
		}
		rustupDir := filepath.Join(dataDir, "tools", "rustup")
		cargoDir := filepath.Join(dataDir, "tools", "cargo")
		if _, err := os.Stat(rustupDir); err == nil {
			setKV("RUSTUP_HOME", rustupDir)
		}
		if _, err := os.Stat(cargoDir); err == nil {
			setKV("CARGO_HOME", cargoDir)
		}
	}
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+envMap[k])
	}
	return out
}

func provisionTool(ctx context.Context, hc *http.Client, toolsRoot string, tool ToolSpec, downloadOverrides map[string]string) (map[string]string, string, error) {
	switch tool.Name {
	case "node":
		return provisionNode(ctx, hc, toolsRoot, tool.Version, downloadOverrides["node"])
	case "go":
		return provisionGo(ctx, hc, toolsRoot, tool.Version, downloadOverrides["go"])
	case "uv":
		return provisionUV(ctx, hc, toolsRoot, tool.Version, downloadOverrides["uv"])
	case "gh":
		return provisionGH(ctx, hc, toolsRoot, tool.Version, downloadOverrides["gh"])
	case "jq":
		return provisionJQ(ctx, hc, toolsRoot, tool.Version, downloadOverrides["jq"])
	case "rust":
		return provisionRust(ctx, toolsRoot, tool.Version)
	default:
		return nil, "", fmt.Errorf("unsupported tool %q", tool.Name)
	}
}

func provisionNode(ctx context.Context, hc *http.Client, toolsRoot, ver, overrideURL string) (map[string]string, string, error) {
	nodeArch := runtime.GOARCH
	if nodeArch == "amd64" {
		nodeArch = "x64"
	}
	installDir := filepath.Join(toolsRoot, "node-v"+ver)
	nodeBin := filepath.Join(installDir, "bin", "node")
	if _, err := os.Stat(nodeBin); err != nil {
		url := overrideURL
		if url == "" {
			url = fmt.Sprintf("https://nodejs.org/dist/v%s/node-v%s-%s-%s.tar.gz", ver, ver, runtime.GOOS, nodeArch)
		}
		if err := downloadAndExtractTarGz(ctx, hc, url, installDir, 1); err != nil {
			return nil, "", err
		}
	}
	bins := map[string]string{}
	for _, name := range []string{"node", "npm", "npx", "corepack"} {
		p := filepath.Join(installDir, "bin", name)
		if _, err := os.Stat(p); err == nil {
			bins[name] = p
		}
	}
	if bins["node"] == "" {
		return nil, "", fmt.Errorf("node binary missing in %s", installDir)
	}
	return bins, "v" + ver, nil
}

func provisionGo(ctx context.Context, hc *http.Client, toolsRoot, ver, overrideURL string) (map[string]string, string, error) {
	installDir := filepath.Join(toolsRoot, "go-"+ver)
	goBin := filepath.Join(installDir, "bin", "go")
	if _, err := os.Stat(goBin); err != nil {
		url := overrideURL
		if url == "" {
			url = fmt.Sprintf("https://go.dev/dl/go%s.%s-%s.tar.gz", ver, runtime.GOOS, runtime.GOARCH)
		}
		if err := downloadAndExtractTarGz(ctx, hc, url, installDir, 1); err != nil {
			return nil, "", err
		}
	}
	bins := map[string]string{}
	for _, name := range []string{"go", "gofmt"} {
		p := filepath.Join(installDir, "bin", name)
		if _, err := os.Stat(p); err == nil {
			bins[name] = p
		}
	}
	if bins["go"] == "" {
		return nil, "", fmt.Errorf("go binary missing in %s", installDir)
	}
	return bins, "go" + ver, nil
}

func provisionUV(ctx context.Context, hc *http.Client, toolsRoot, ver, overrideURL string) (map[string]string, string, error) {
	triple, err := rustTargetTriple(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return nil, "", err
	}
	installDir := filepath.Join(toolsRoot, "uv-"+ver)
	uvBin := filepath.Join(installDir, "uv")
	if _, err := os.Stat(uvBin); err != nil {
		url := overrideURL
		if url == "" {
			if strings.EqualFold(ver, "latest") {
				url = fmt.Sprintf("https://github.com/astral-sh/uv/releases/latest/download/uv-%s.tar.gz", triple)
			} else {
				url = fmt.Sprintf("https://github.com/astral-sh/uv/releases/download/%s/uv-%s.tar.gz", ver, triple)
			}
		}
		if err := downloadAndExtractTarGz(ctx, hc, url, installDir, 1); err != nil {
			return nil, "", err
		}
	}
	bins := map[string]string{}
	for _, name := range []string{"uv", "uvx"} {
		p := filepath.Join(installDir, name)
		if _, err := os.Stat(p); err == nil {
			bins[name] = p
		}
	}
	if bins["uv"] == "" {
		return nil, "", fmt.Errorf("uv binary missing in %s", installDir)
	}
	return bins, ver, nil
}

func provisionGH(ctx context.Context, hc *http.Client, toolsRoot, ver, overrideURL string) (map[string]string, string, error) {
	ghOS := runtime.GOOS
	if ghOS == "darwin" {
		ghOS = "macOS"
	}
	installDir := filepath.Join(toolsRoot, "gh-"+ver)
	ghBin := filepath.Join(installDir, "bin", "gh")
	if _, err := os.Stat(ghBin); err != nil {
		url := overrideURL
		if url == "" {
			ext := "tar.gz"
			if ghOS == "macOS" {
				return nil, "", errors.New("gh macOS releases are .zip; install gh via brew or use a Linux worker")
			}
			url = fmt.Sprintf("https://github.com/cli/cli/releases/download/v%s/gh_%s_%s_%s.%s", ver, ver, ghOS, runtime.GOARCH, ext)
		}
		if err := downloadAndExtractTarGz(ctx, hc, url, installDir, 1); err != nil {
			return nil, "", err
		}
	}
	return map[string]string{"gh": ghBin}, "v" + ver, nil
}

func provisionJQ(ctx context.Context, hc *http.Client, toolsRoot, ver, overrideURL string) (map[string]string, string, error) {
	jqOS := runtime.GOOS
	if jqOS == "darwin" {
		jqOS = "macos"
	}
	installDir := filepath.Join(toolsRoot, "jq-"+ver)
	jqBin := filepath.Join(installDir, "jq")
	if _, err := os.Stat(jqBin); err != nil {
		url := overrideURL
		if url == "" {
			url = fmt.Sprintf("https://github.com/jqlang/jq/releases/download/jq-%s/jq-%s-%s", ver, jqOS, runtime.GOARCH)
		}
		if err := downloadSingleBinary(ctx, hc, url, jqBin); err != nil {
			return nil, "", err
		}
	}
	return map[string]string{"jq": jqBin}, ver, nil
}

func provisionRust(ctx context.Context, toolsRoot, channel string) (map[string]string, string, error) {
	rustupHome := filepath.Join(toolsRoot, "rustup")
	cargoHome := filepath.Join(toolsRoot, "cargo")
	cargoBin := filepath.Join(cargoHome, "bin", "cargo")
	rustcBin := filepath.Join(cargoHome, "bin", "rustc")
	if _, err := os.Stat(rustcBin); err != nil {
		cmd := exec.CommandContext(ctx, "sh", "-c", "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain \"$1\"", "sh", channel)
		cmd.Env = append(os.Environ(), "RUSTUP_HOME="+rustupHome, "CARGO_HOME="+cargoHome)
		if out, err := cmd.CombinedOutput(); err != nil {
			return nil, "", fmt.Errorf("rustup install failed: %s (%w)", firstNonEmptyLine(string(out)), err)
		}
	} else {
		rustupBin := filepath.Join(cargoHome, "bin", "rustup")
		if _, rerr := os.Stat(rustupBin); rerr == nil {
			cmd := exec.CommandContext(ctx, rustupBin, "toolchain", "install", channel, "--profile", "minimal")
			cmd.Env = append(os.Environ(), "RUSTUP_HOME="+rustupHome, "CARGO_HOME="+cargoHome)
			_, _ = cmd.CombinedOutput()
			cmdDef := exec.CommandContext(ctx, rustupBin, "default", channel)
			cmdDef.Env = append(os.Environ(), "RUSTUP_HOME="+rustupHome, "CARGO_HOME="+cargoHome)
			_, _ = cmdDef.CombinedOutput()
		}
	}
	bins := map[string]string{}
	for _, name := range []string{"cargo", "rustc", "rustfmt", "rustup", "clippy-driver"} {
		p := filepath.Join(cargoHome, "bin", name)
		if _, err := os.Stat(p); err == nil {
			bins[name] = p
		}
	}
	if bins["cargo"] == "" || bins["rustc"] == "" {
		return nil, "", fmt.Errorf("cargo/rustc missing under %s", cargoBin)
	}
	return bins, channel, nil
}

func downloadSingleBinary(ctx context.Context, hc *http.Client, url, destPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", url, resp.StatusCode)
	}
	if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
		return err
	}
	tmp := destPath + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, destPath)
}

func downloadAndExtractTarGz(ctx context.Context, hc *http.Client, url, destDir string, stripComponents int) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", url, resp.StatusCode)
	}

	tmpDir, err := os.MkdirTemp(filepath.Dir(destDir), ".pack-extract-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)

	realRoot, err := filepath.EvalSymlinks(tmpDir)
	if err != nil {
		return fmt.Errorf("resolve extraction root: %w", err)
	}

	gz, err := gzip.NewReader(resp.Body)
	if err != nil {
		return fmt.Errorf("gzip reader %s: %w", url, err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read tar %s: %w", url, err)
		}
		rel := stripTarPath(hdr.Name, stripComponents)
		if rel == "" {
			continue
		}
		target, err := types.SafeSubpath(realRoot, rel)
		if err != nil {
			return fmt.Errorf("unsafe tar entry %q: %w", hdr.Name, err)
		}
		// Reject any path traversing an existing symlink (prevents chained symlink escapes like d->. + d/l->../outside).
		if err := ensureNoSymlinkInPath(realRoot, target); err != nil {
			return fmt.Errorf("unsafe tar path %q: %w", hdr.Name, err)
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, os.FileMode(hdr.Mode)&0o777|0o700); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			if err := verifyParentInsideRoot(realRoot, target); err != nil {
				return fmt.Errorf("unsafe tar parent for %q: %w", hdr.Name, err)
			}
			if fi, lerr := os.Lstat(target); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("refusing to write tar file %q through existing symlink", hdr.Name)
			}
			mode := os.FileMode(hdr.Mode) & 0o777
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, tr); err != nil {
				_ = out.Close()
				return err
			}
			if err := out.Close(); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			if err := verifyParentInsideRoot(realRoot, target); err != nil {
				return fmt.Errorf("unsafe tar symlink parent for %q: %w", hdr.Name, err)
			}
			realParent, perr := filepath.EvalSymlinks(filepath.Dir(target))
			if perr != nil {
				return perr
			}
			if err := validateRelativeSymlinkTarget(realRoot, realParent, hdr.Name, hdr.Linkname); err != nil {
				return err
			}
			_ = os.Remove(target)
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return err
			}
		}
	}

	_ = os.RemoveAll(destDir)
	return os.Rename(tmpDir, destDir)
}

// validateRelativeSymlinkTarget ensures a tarball symlink target is strictly relative, stays inside
// realRoot at every traversal step, never uses '..' after a non-'..' segment (preventing reverse-order
// symlink collapse), never points to realRoot or realParent (preventing d->. chains), and never
// traverses an existing symlink.
func validateRelativeSymlinkTarget(realRoot, realParent, entryName, linkname string) error {
	if strings.TrimSpace(linkname) == "" || filepath.IsAbs(linkname) || strings.HasPrefix(linkname, "/") || strings.HasPrefix(linkname, "\\") {
		return fmt.Errorf("refusing absolute or empty symlink %q -> %q in tarball", entryName, linkname)
	}
	parts := strings.Split(filepath.ToSlash(linkname), "/")
	cur := realParent
	seenNonDotDot := false
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			if seenNonDotDot {
				return fmt.Errorf("refusing non-normalized '..' symlink %q -> %q in tarball", entryName, linkname)
			}
			if cur == realRoot {
				return fmt.Errorf("refusing escaping symlink %q -> %q in tarball", entryName, linkname)
			}
			cur = filepath.Dir(cur)
			if cur != realRoot && !strings.HasPrefix(cur, realRoot+string(os.PathSeparator)) {
				return fmt.Errorf("refusing escaping symlink %q -> %q in tarball", entryName, linkname)
			}
			continue
		}
		seenNonDotDot = true
		cur = filepath.Join(cur, part)
		if fi, lerr := os.Lstat(cur); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing chained symlink %q -> %q (hits existing symlink %q)", entryName, linkname, cur)
		}
	}
	resolved := filepath.Clean(cur)
	if resolved != realRoot && !strings.HasPrefix(resolved, realRoot+string(os.PathSeparator)) {
		return fmt.Errorf("refusing escaping symlink %q -> %q in tarball", entryName, linkname)
	}
	if resolved == realRoot || resolved == realParent {
		return fmt.Errorf("refusing self/root symlink %q -> %q in tarball", entryName, linkname)
	}
	if err := ensureNoSymlinkInPath(realRoot, resolved); err != nil {
		return fmt.Errorf("refusing chained symlink %q -> %q: %w", entryName, linkname, err)
	}
	return nil
}

// ensureNoSymlinkInPath walks every existing path component between rootDir and targetPath
// and returns an error if any component is a symlink.
func ensureNoSymlinkInPath(rootDir, targetPath string) error {
	rel, err := filepath.Rel(rootDir, targetPath)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return fmt.Errorf("path %q escapes root %q", targetPath, rootDir)
	}
	cur := rootDir
	for _, part := range strings.Split(rel, string(os.PathSeparator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		fi, lerr := os.Lstat(cur)
		if errors.Is(lerr, os.ErrNotExist) {
			break
		}
		if lerr != nil {
			return lerr
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("component %q is a symlink", cur)
		}
	}
	return nil
}

func verifyParentInsideRoot(realRoot, targetPath string) error {
	realParent, err := filepath.EvalSymlinks(filepath.Dir(targetPath))
	if err != nil {
		return err
	}
	if realParent != realRoot && !strings.HasPrefix(realParent, realRoot+string(os.PathSeparator)) {
		return fmt.Errorf("resolved parent %q escapes root %q", realParent, realRoot)
	}
	return nil
}

func stripTarPath(raw string, strip int) string {
	clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(raw)), "./")
	clean = strings.TrimLeft(clean, "/")
	if clean == "" || clean == "." {
		return ""
	}
	parts := strings.Split(clean, "/")
	if len(parts) <= strip {
		return ""
	}
	return filepath.FromSlash(strings.Join(parts[strip:], "/"))
}

func rustTargetTriple(goos, goarch string) (string, error) {
	switch goos + "/" + goarch {
	case "linux/amd64":
		return "x86_64-unknown-linux-gnu", nil
	case "linux/arm64":
		return "aarch64-unknown-linux-gnu", nil
	case "darwin/amd64":
		return "x86_64-apple-darwin", nil
	case "darwin/arm64":
		return "aarch64-apple-darwin", nil
	default:
		return "", fmt.Errorf("unsupported platform %s/%s", goos, goarch)
	}
}

func mergePackTags(existing []string, packName string, packTags []string) []string {
	seen := make(map[string]bool)
	var out []string
	add := func(t string) {
		t = strings.TrimSpace(t)
		key := strings.ToLower(t)
		if t == "" || seen[key] {
			return
		}
		seen[key] = true
		out = append(out, t)
	}
	for _, t := range existing {
		// Replace any prior pack:* tag with the newly applied pack.
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(t)), "pack:") {
			continue
		}
		add(t)
	}
	for _, t := range packTags {
		add(t)
	}
	add("pack:" + packName)
	return out
}

func normalizeLowerSorted(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		n := strings.ToLower(strings.TrimSpace(s))
		if n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

func cloneStringMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func firstNonEmptyLine(s string) string {
	for _, line := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		if t := strings.TrimSpace(line); t != "" {
			return t
		}
	}
	return ""
}
