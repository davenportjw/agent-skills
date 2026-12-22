package pack_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"agy-fleet/internal/config"
	"agy-fleet/internal/pack"
)

func buildFakeTarGz(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, content := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o755,
			Size: int64(len(content)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPackValidationDigestAndSaveResolve(t *testing.T) {
	t.Setenv("AGY_FLEET_DIR", t.TempDir())

	// Built-ins must validate and produce stable digests.
	builtins := pack.BuiltinPacks()
	if len(builtins) < 3 {
		t.Fatalf("expected >= 3 built-in packs, got %d", len(builtins))
	}
	for _, bp := range builtins {
		if err := bp.Validate(); err != nil {
			t.Fatalf("builtin pack %q failed validation: %v", bp.Name, err)
		}
		if !strings.HasPrefix(bp.Digest(), "sha256:") || len(bp.Digest()) != len("sha256:")+12 {
			t.Fatalf("unexpected digest format for %q: %q", bp.Name, bp.Digest())
		}
	}

	// Digest must be order-insensitive on tags/tools and ignore description changes.
	p1 := pack.PackSpec{
		Name:        "custom-dev",
		Description: "desc A",
		Tags:        []string{"b", "a"},
		MaxBundleMB: 4096,
		Tools: []pack.ToolSpec{
			{Name: "uv", Version: "0.6.12"},
			{Name: "node", Version: "22.14.0"},
		},
	}
	p2 := pack.PackSpec{
		Name:        "custom-dev",
		Description: "desc B (should not affect digest)",
		Tags:        []string{"A", "B"},
		MaxBundleMB: 4096,
		Tools: []pack.ToolSpec{
			{Name: "node", Version: "v22.14.0"},
			{Name: "uv", Version: "0.6.12"},
		},
	}
	if p1.Digest() != p2.Digest() {
		t.Fatalf("expected identical digest for equivalent specs: %s vs %s", p1.Digest(), p2.Digest())
	}

	// Reject blocked env overrides and shell metacharacters in versions.
	badEnv := p1
	badEnv.Env = map[string]string{"LD_PRELOAD": "/tmp/evil.so"}
	if err := badEnv.Validate(); err == nil || !strings.Contains(err.Error(), "reserved") {
		t.Fatalf("expected blocked env error, got %v", err)
	}
	badVer := p1
	badVer.Tools = []pack.ToolSpec{{Name: "node", Version: "22.0.0;rm -rf /"}}
	if err := badVer.Validate(); err == nil {
		t.Fatalf("expected invalid version error, got nil")
	}

	// Save & Resolve round-trip.
	savedPath, err := pack.Save(&p1)
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	if _, err := os.Stat(savedPath); err != nil {
		t.Fatalf("saved pack missing: %v", err)
	}
	resolved, src, err := pack.Resolve("custom-dev")
	if err != nil || !strings.HasPrefix(src, "saved:") || resolved.Digest() != p1.Digest() {
		t.Fatalf("Resolve failed: spec=%+v src=%q err=%v", resolved, src, err)
	}
}

func TestPackApplyLocalProvisionsToolsUpdatesWorkerConfigAndReconcilesSymlinks(t *testing.T) {
	fleetDir := t.TempDir()
	t.Setenv("AGY_FLEET_DIR", fleetDir)

	// Seed existing worker.json to prove ApplyLocal preserves token/name/bind while applying pack settings.
	if err := config.SaveWorkerConfig(&config.WorkerConfig{
		Name:              "test-worker",
		Bind:              "100.64.0.10:7420",
		Port:              7420,
		Token:             "agyf_keep_secret_token",
		Tags:              []string{"linux", "pack:old-pack"},
		MaxConcurrentJobs: 1,
		MaxBundleMB:       512,
	}); err != nil {
		t.Fatal(err)
	}

	nodeTar := buildFakeTarGz(t, map[string]string{
		"node-v22.14.0/bin/node": "#!/bin/sh\necho v22.14.0\n",
		"node-v22.14.0/bin/npm":  "#!/bin/sh\necho 10.9.2\n",
	})
	uvTar := buildFakeTarGz(t, map[string]string{
		"uv-pkg/uv": "#!/bin/sh\necho uv 0.6.12\n",
	})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/node.tar.gz":
			_, _ = w.Write(nodeTar)
		case "/uv.tar.gz":
			_, _ = w.Write(uvTar)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	spec := &pack.PackSpec{
		Name:        "unit-pack",
		OS:          []string{runtime.GOOS},
		MaxJobs:     3,
		MaxBundleMB: 4096,
		Tags:        []string{"web"},
		Tools: []pack.ToolSpec{
			{Name: "node", Version: "22.14.0"},
			{Name: "uv", Version: "0.6.12"},
		},
		Env:    map[string]string{"FOO_PACK_VAR": "consistent"},
		Verify: []string{"node -v", "uv --version"},
	}

	res, err := pack.ApplyLocal(context.Background(), spec, pack.ApplyOptions{
		DataDir:    fleetDir,
		HTTPClient: ts.Client(),
		DownloadBase: map[string]string{
			"node": ts.URL + "/node.tar.gz",
			"uv":   ts.URL + "/uv.tar.gz",
		},
	})
	if err != nil {
		t.Fatalf("ApplyLocal failed: %v", err)
	}
	if res.Pack.Name != "unit-pack" || res.Pack.Digest != spec.Digest() {
		t.Fatalf("unexpected pack state: %+v", res.Pack)
	}
	if res.Verified["node -v"] != "v22.14.0" || res.Verified["uv --version"] != "uv 0.6.12" {
		t.Fatalf("unexpected verify output: %+v warnings=%v", res.Verified, res.Warnings)
	}

	// Check worker.json preserved auth token & bind, replaced old pack:* tag, and bumped limits.
	wcfg, err := config.LoadWorkerConfig()
	if err != nil {
		t.Fatal(err)
	}
	if wcfg.Token != "agyf_keep_secret_token" || wcfg.Name != "test-worker" || wcfg.Bind != "100.64.0.10:7420" {
		t.Fatalf("worker auth/identity not preserved: %+v", wcfg)
	}
	if wcfg.MaxConcurrentJobs != 3 || wcfg.MaxBundleMB != 4096 {
		t.Fatalf("expected updated limits 3/4096, got %d/%d", wcfg.MaxConcurrentJobs, wcfg.MaxBundleMB)
	}
	if wcfg.Pack == nil || wcfg.Pack.Digest != spec.Digest() {
		t.Fatalf("expected persisted Pack state, got %+v", wcfg.Pack)
	}
	joinedTags := strings.Join(wcfg.Tags, ",")
	if strings.Contains(joinedTags, "pack:old-pack") || !strings.Contains(joinedTags, "pack:unit-pack") {
		t.Fatalf("expected pack tag replacement, got tags=%v", wcfg.Tags)
	}

	// Re-apply a slimmer pack without uv -> stale uv symlink must be removed from pack-bin!
	slim := &pack.PackSpec{
		Name:  "slim-pack",
		OS:    []string{runtime.GOOS},
		Tools: []pack.ToolSpec{{Name: "node", Version: "22.14.0"}},
	}
	if _, err := pack.ApplyLocal(context.Background(), slim, pack.ApplyOptions{
		DataDir:    fleetDir,
		HTTPClient: ts.Client(),
		DownloadBase: map[string]string{
			"node": ts.URL + "/node.tar.gz",
		},
		SkipVerify: true,
	}); err != nil {
		t.Fatalf("slim ApplyLocal failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pack.PackBinDir(fleetDir), "uv")); !os.IsNotExist(err) {
		t.Fatalf("expected stale uv symlink to be removed from pack-bin, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(pack.PackBinDir(fleetDir), "node")); err != nil {
		t.Fatalf("expected node symlink to remain in pack-bin, err=%v", err)
	}
}

type tarEntry struct {
	name     string
	typeflag byte
	linkname string
	content  string
}

func buildCustomTarGz(t *testing.T, entries []tarEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		tf := e.typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		hdr := &tar.Header{
			Name:     e.name,
			Typeflag: tf,
			Linkname: e.linkname,
			Mode:     0o755,
			Size:     int64(len(e.content)),
		}
		if tf != tar.TypeReg {
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if tf == tar.TypeReg && len(e.content) > 0 {
			if _, err := tw.Write([]byte(e.content)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPackTarSymlinkChainEscapeBlockedAndLegitSymlinkAllowed(t *testing.T) {
	// 1. Reproduce chained symlink escape: top/d -> ., top/d/l -> ../escaped, top/d/l/pwned.txt.
	chainEscapeTar := buildCustomTarGz(t, []tarEntry{
		{name: "top/d", typeflag: tar.TypeSymlink, linkname: "."},
		{name: "top/d/l", typeflag: tar.TypeSymlink, linkname: "../escaped"},
		{name: "top/d/l/pwned.txt", typeflag: tar.TypeReg, content: "pwned\n"},
	})
	// 2. Reproduce non-normalized '..' after non-'..' symlink target escape.
	collapseEscapeTar := buildCustomTarGz(t, []tarEntry{
		{name: "top/a/b/c/l", typeflag: tar.TypeSymlink, linkname: "../.."},
		{name: "top/x/y", typeflag: tar.TypeSymlink, linkname: "../a/b/c/l/../../escaped"},
	})
	// 3. Legitimate Node-style relative symlink (bin/npm -> ../lib/npm-cli.js) must succeed.
	legitTar := buildCustomTarGz(t, []tarEntry{
		{name: "node-v22.14.0/bin/node", typeflag: tar.TypeReg, content: "#!/bin/sh\necho v22.14.0\n"},
		{name: "node-v22.14.0/lib/npm-cli.js", typeflag: tar.TypeReg, content: "#!/bin/sh\necho 10.9.2\n"},
		{name: "node-v22.14.0/bin/npm", typeflag: tar.TypeSymlink, linkname: "../lib/npm-cli.js"},
	})

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/chain.tar.gz":
			_, _ = w.Write(chainEscapeTar)
		case "/collapse.tar.gz":
			_, _ = w.Write(collapseEscapeTar)
		case "/legit.tar.gz":
			_, _ = w.Write(legitTar)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	fleetDir := t.TempDir()
	t.Setenv("AGY_FLEET_DIR", fleetDir)
	spec := &pack.PackSpec{
		Name:  "sec-test",
		OS:    []string{runtime.GOOS},
		Tools: []pack.ToolSpec{{Name: "node", Version: "22.14.0"}},
	}

	if _, err := pack.ApplyLocal(context.Background(), spec, pack.ApplyOptions{
		DataDir:      fleetDir,
		HTTPClient:   ts.Client(),
		DownloadBase: map[string]string{"node": ts.URL + "/chain.tar.gz"},
		SkipVerify:   true,
	}); err == nil {
		t.Fatalf("expected chained symlink escape tarball to fail, got nil")
	}
	if _, err := os.Stat(filepath.Join(fleetDir, "tools", "escaped", "pwned.txt")); !os.IsNotExist(err) {
		t.Fatalf("escape file was written outside extraction root!")
	}

	if _, err := pack.ApplyLocal(context.Background(), spec, pack.ApplyOptions{
		DataDir:      fleetDir,
		HTTPClient:   ts.Client(),
		DownloadBase: map[string]string{"node": ts.URL + "/collapse.tar.gz"},
		SkipVerify:   true,
	}); err == nil {
		t.Fatalf("expected non-normalized '..' symlink tarball to fail, got nil")
	}

	res, err := pack.ApplyLocal(context.Background(), spec, pack.ApplyOptions{
		DataDir:      fleetDir,
		HTTPClient:   ts.Client(),
		DownloadBase: map[string]string{"node": ts.URL + "/legit.tar.gz"},
		SkipVerify:   true,
	})
	if err != nil {
		t.Fatalf("expected legitimate Node symlink tarball to succeed, got %v", err)
	}
	if res.Pack.Name != "sec-test" {
		t.Fatalf("unexpected pack result: %+v", res.Pack)
	}
}

func TestPackApplyLocalRecordsUnverifiedHonorsDataDirAndNeverPersistsEnvSecrets(t *testing.T) {
	fleetDir := t.TempDir()
	customDataDir := filepath.Join(t.TempDir(), "custom-worker-data")
	t.Setenv("AGY_FLEET_DIR", fleetDir)
	t.Setenv("AGY_FLEET_TOKEN", "agyf_transient_env_secret_must_not_persist")
	t.Setenv("AGY_BIN", "/transient/env/agy")

	if err := config.SaveWorkerConfig(&config.WorkerConfig{
		Name:    "env-test-worker",
		Bind:    "127.0.0.1:7420",
		Port:    7420,
		DataDir: customDataDir,
		Token:   "agyf_disk_token",
	}); err != nil {
		t.Fatal(err)
	}

	uvTar := buildFakeTarGz(t, map[string]string{
		"uv-pkg/uv": "#!/bin/sh\necho uv 0.6.12\n",
	})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(uvTar)
	}))
	defer ts.Close()

	spec := &pack.PackSpec{
		Name:   "verify-fail-pack",
		OS:     []string{runtime.GOOS},
		Tools:  []pack.ToolSpec{{Name: "uv", Version: "0.6.12"}},
		Verify: []string{"uv --version", "false"},
	}

	// Leave opts.DataDir empty so ApplyLocal must pick up customDataDir from worker.json.
	res, err := pack.ApplyLocal(context.Background(), spec, pack.ApplyOptions{
		HTTPClient:   ts.Client(),
		DownloadBase: map[string]string{"uv": ts.URL + "/uv.tar.gz"},
	})
	if err != nil {
		t.Fatalf("ApplyLocal failed: %v", err)
	}
	if res.PackBinDir != pack.PackBinDir(customDataDir) {
		t.Fatalf("expected custom data_dir pack-bin %q, got %q", pack.PackBinDir(customDataDir), res.PackBinDir)
	}
	if res.Pack.Verified == nil || *res.Pack.Verified {
		t.Fatalf("expected Pack.Verified=false when verify command fails, got %v", res.Pack.Verified)
	}
	if len(res.Warnings) == 0 {
		t.Fatalf("expected verification failure warning, got none")
	}

	// Reload from disk without env overrides: disk token must stay untouched and env secret must NOT be persisted.
	diskCfg, err := config.LoadWorkerConfigFile()
	if err != nil {
		t.Fatal(err)
	}
	if diskCfg.Token != "agyf_disk_token" {
		t.Fatalf("env token leaked into worker.json: got %q", diskCfg.Token)
	}
	if diskCfg.AgyBin == "/transient/env/agy" {
		t.Fatalf("env AGY_BIN leaked into worker.json: got %q", diskCfg.AgyBin)
	}
	if diskCfg.Pack == nil || diskCfg.Pack.Verified == nil || *diskCfg.Pack.Verified {
		t.Fatalf("expected persisted Pack.Verified=false, got %+v", diskCfg.Pack)
	}
}
