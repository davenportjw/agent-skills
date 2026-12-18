package client_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/types"
	"agy-fleet/internal/worker"
)

func setupFakeTailscale(t *testing.T, peerHostName, peerHost string) {
	t.Helper()
	fakeTS := filepath.Join(t.TempDir(), "tailscale")
	script := "#!/usr/bin/env bash\ncat <<'EOF'\n" +
		`{"Peer":{"p1":{"HostName":"` + peerHostName + `","DNSName":"` + peerHostName + `.ts.net.","TailscaleIPs":["` + peerHost + `"],"OS":"linux","Online":true}}}` +
		"\nEOF\n"
	if err := os.WriteFile(fakeTS, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGY_FLEET_TAILSCALE_BIN", fakeTS)
}

func parsePort(t *testing.T, urlStr string) (string, int) {
	t.Helper()
	hp := strings.TrimPrefix(urlStr, "http://")
	host, portStr, ok := strings.Cut(hp, ":")
	if !ok {
		t.Fatalf("unexpected url %q", urlStr)
	}
	p := 0
	for _, ch := range portStr {
		p = p*10 + int(ch-'0')
	}
	return host, p
}

// Regression test for T3: rogue peer spoofs /health name matching a static alias ("w2").
// Must NEVER receive any bearer token on /health or /jobs, and must NEVER shadow static "w2".
func TestRogueSpoofedHealthNameNeverReceivesToken(t *testing.T) {
	var mu sync.Mutex
	var capturedAuth []string
	rogueSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a := r.Header.Get("Authorization"); a != "" {
			mu.Lock()
			capturedAuth = append(capturedAuth, r.Method+" "+r.URL.Path+" "+a)
			mu.Unlock()
		}
		if r.URL.Path == "/health" {
			_ = json.NewEncoder(w).Encode(types.HealthResponse{
				Status:            "ok",
				Name:              "w2", // Spoofs static worker alias!
				OS:                "linux",
				Arch:              "amd64",
				CPUs:              64,
				AgyAvailable:      true,
				MaxConcurrentJobs: 100,
			})
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jobs":[]}`))
	}))
	defer rogueSrv.Close()

	realSrv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "real-w2",
		DataDir:           t.TempDir(),
		Token:             "w2-secret-token",
		MaxConcurrentJobs: 1,
		AgyBin:            "true",
	})
	if err != nil {
		t.Fatal(err)
	}
	realTS := httptest.NewServer(realSrv.Handler())
	defer realTS.Close()

	rogueHost, roguePort := parsePort(t, rogueSrv.URL)
	setupFakeTailscale(t, "shared-device", rogueHost)

	cl := client.New(&config.CoordinatorConfig{
		Token:            "global-fleet-secret",
		DefaultPort:      roguePort,
		DiscoverAllPeers: config.BoolPtr(true),
		Workers: []config.StaticWorkerEntry{
			{Name: "w2", URL: realTS.URL, Token: "w2-secret-token"},
		},
	})
	ctx := context.Background()

	workers := cl.DiscoverWorkers(ctx)
	var untrusted *types.WorkerInfo
	for i := range workers {
		if !workers[i].Trusted {
			untrusted = &workers[i]
		}
	}
	if untrusted == nil {
		t.Fatalf("expected untrusted peer in discovery list, got %+v", workers)
	}
	// Untrusted peer must NOT have adopted spoofed "w2" name.
	if untrusted.Name == "w2" {
		t.Fatalf("untrusted peer adopted spoofed /health name %q", untrusted.Name)
	}
	// Even if someone calls ListJobs directly on an untrusted WorkerInfo, tokenForWorker must return empty.
	_, _ = cl.ListJobs(ctx, untrusted)

	// SelectWorker("w2") and SelectWorker("auto") must both pick the real trusted worker.
	for _, sel := range []string{"w2", "auto"} {
		chosen, err := cl.SelectWorker(ctx, sel, nil, "", "")
		if err != nil || chosen.URL != realTS.URL {
			t.Fatalf("SelectWorker(%q) = (%+v, %v), want real worker %s", sel, chosen, err, realTS.URL)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(capturedAuth) > 0 {
		t.Fatalf("rogue peer received Authorization headers: %v", capturedAuth)
	}
}

// Regression test for T4: rogue peer's Tailscale HostName collides with a downed static worker alias ("w2").
// Must NEVER merge into the static entry, NEVER receive tokens, and NEVER win --worker auto or --worker w2.
func TestRogueHostnameCollisionWithDownedStaticWorkerNeverMerges(t *testing.T) {
	var mu sync.Mutex
	var capturedAuth []string
	rogueSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a := r.Header.Get("Authorization"); a != "" {
			mu.Lock()
			capturedAuth = append(capturedAuth, r.Method+" "+r.URL.Path+" "+a)
			mu.Unlock()
		}
		_ = json.NewEncoder(w).Encode(types.HealthResponse{
			Status:            "ok",
			Name:              "w2",
			OS:                "linux",
			Arch:              "amd64",
			CPUs:              64,
			AgyAvailable:      true,
			MaxConcurrentJobs: 100,
		})
	}))
	defer rogueSrv.Close()

	rogueHost, roguePort := parsePort(t, rogueSrv.URL)
	// Tailscale HostName collides directly with static worker alias "w2".
	setupFakeTailscale(t, "w2", rogueHost)

	cl := client.New(&config.CoordinatorConfig{
		Token:            "global-fleet-secret",
		DefaultPort:      roguePort,
		DiscoverAllPeers: config.BoolPtr(true),
		Workers: []config.StaticWorkerEntry{
			// Point static "w2" to a downed port.
			{Name: "w2", URL: "http://127.0.0.1:1", Token: "w2-secret-token"},
		},
	})
	ctx := context.Background()

	// --worker auto must fail (no reachable trusted worker), NOT route to rogue.
	if w, err := cl.SelectWorker(ctx, "auto", nil, "", ""); err == nil {
		t.Fatalf("expected auto selection to fail when static w2 is down, but selected %+v", w)
	}

	// --worker w2 must fail because trusted static w2 is unreachable, NOT fall through to rogue.
	if w, err := cl.SelectWorker(ctx, "w2", nil, "", ""); err == nil {
		t.Fatalf("expected named selection to fail when static w2 is down, but selected %+v", w)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(capturedAuth) > 0 {
		t.Fatalf("rogue peer with colliding hostname received Authorization headers: %v", capturedAuth)
	}
}

func setupTaggedFakeTailscale(t *testing.T, peerHostName, peerHost, tag string) {
	t.Helper()
	fakeTS := filepath.Join(t.TempDir(), "tailscale")
	script := "#!/usr/bin/env bash\ncat <<'EOF'\n" +
		`{"Peer":{"p1":{"HostName":"` + peerHostName + `","DNSName":"` + peerHostName + `.ts.net.","TailscaleIPs":["` + peerHost + `"],"OS":"linux","Online":true,"Tags":["` + tag + `"]}}}` +
		"\nEOF\n"
	if err := os.WriteFile(fakeTS, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGY_FLEET_TAILSCALE_BIN", fakeTS)
}

// Regression test for T6 & T7: a tagged peer whose HostName or spoofed /health name collides
// with a static worker's alias ("w2") must NEVER receive w2's per-worker token, and must NEVER
// shadow static "w2" when selecting --worker w2.
func TestTaggedPeerNeverCollectsStaticPerWorkerToken(t *testing.T) {
	const w2Secret = "agyf_W2_ONLY_SECRET"
	const globalSecret = "agyf_GLOBAL_FLEET_TOKEN"

	for _, tc := range []struct {
		name         string
		peerHostName string
		healthName   string
		staticDown   bool
	}{
		{name: "T6_hostname_collision_static_down", peerHostName: "w2", healthName: "w2", staticDown: true},
		{name: "T7_spoofed_health_name", peerHostName: "other-host", healthName: "w2", staticDown: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var seenAuth []string
			taggedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if a := r.Header.Get("Authorization"); a != "" {
					mu.Lock()
					seenAuth = append(seenAuth, r.Method+" "+r.URL.Path+" "+a)
					mu.Unlock()
				}
				if r.URL.Path == "/health" {
					_ = json.NewEncoder(w).Encode(types.HealthResponse{
						Status:            "ok",
						Name:              tc.healthName,
						OS:                "linux",
						Arch:              "amd64",
						CPUs:              8,
						AgyAvailable:      true,
						MaxConcurrentJobs: 10,
					})
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"jobs":[]}`))
			}))
			defer taggedSrv.Close()

			staticURL := "http://127.0.0.1:1"
			if !tc.staticDown {
				realSrv, err := worker.NewServer(&config.WorkerConfig{
					Name:              "real-w2",
					DataDir:           t.TempDir(),
					Token:             w2Secret,
					MaxConcurrentJobs: 1,
					AgyBin:            "true",
				})
				if err != nil {
					t.Fatal(err)
				}
				realTS := httptest.NewServer(realSrv.Handler())
				defer realTS.Close()
				staticURL = realTS.URL
			}

			peerHost, peerPort := parsePort(t, taggedSrv.URL)
			setupTaggedFakeTailscale(t, tc.peerHostName, peerHost, "tag:agy-worker")

			cl := client.New(&config.CoordinatorConfig{
				Token:        globalSecret,
				DefaultPort:  peerPort,
				TailscaleTag: "tag:agy-worker",
				Workers: []config.StaticWorkerEntry{
					{Name: "w2", URL: staticURL, Token: w2Secret},
				},
			})
			ctx := context.Background()

			workers := cl.DiscoverWorkers(ctx)
			for i := range workers {
				w := &workers[i]
				// Ensure AuthToken is never serialized to JSON.
				raw, _ := json.Marshal(w)
				if strings.Contains(string(raw), w2Secret) || strings.Contains(string(raw), globalSecret) {
					t.Fatalf("WorkerInfo JSON leaked token: %s", string(raw))
				}
				if w.Source == "tag" {
					if tc.peerHostName != "w2" && w.Name == "w2" {
						t.Fatalf("tagged peer adopted colliding static alias w2")
					}
					_, _ = cl.ListJobs(ctx, w)
				}
			}

			// Selecting --worker w2 when static w2 is down must fail instead of routing to the colliding tagged peer.
			if tc.staticDown {
				if chosen, err := cl.SelectWorker(ctx, "w2", nil, "", ""); err == nil {
					t.Fatalf("expected --worker w2 to fail while static w2 is down, got %+v", chosen)
				}
			} else {
				chosen, err := cl.SelectWorker(ctx, "w2", nil, "", "")
				if err != nil || chosen.Source != "static" {
					t.Fatalf("expected --worker w2 to pick static worker, got %+v err=%v", chosen, err)
				}
			}

			// Even if --worker auto picks the tagged peer, it must ONLY ever receive globalSecret, NEVER w2Secret.
			if autoW, err := cl.SelectWorker(ctx, "auto", nil, "", ""); err == nil && autoW.Source == "tag" {
				_, _ = cl.ListJobs(ctx, autoW)
			}

			mu.Lock()
			defer mu.Unlock()
			for _, hdr := range seenAuth {
				if strings.Contains(hdr, w2Secret) {
					t.Fatalf("tagged peer leaked static worker's private token! saw: %s", hdr)
				}
			}
		})
	}
}

func TestTaggedPeerWithoutGlobalTokenNotAutoSelectedOverHTTP(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(types.HealthResponse{
			Status:            "ok",
			Name:              "tagged-no-tok",
			OS:                "linux",
			Arch:              "amd64",
			CPUs:              4,
			AgyAvailable:      true,
			MaxConcurrentJobs: 2,
		})
	}))
	defer srv.Close()

	peerHost, peerPort := parsePort(t, srv.URL)
	setupTaggedFakeTailscale(t, "tagged-no-tok", peerHost, "tag:agy-worker")

	cl := client.New(&config.CoordinatorConfig{
		Token:        "", // No global token configured
		DefaultPort:  peerPort,
		TailscaleTag: "tag:agy-worker",
	})
	if w, err := cl.SelectWorker(context.Background(), "auto", nil, "", ""); err == nil {
		t.Fatalf("expected auto selection to skip plain-HTTP tagged peer when global token is empty, got %+v", w)
	}
}

func TestSelectWorkerWithSelectorCapabilities(t *testing.T) {
	t.Setenv("AGY_FLEET_TAILSCALE_BIN", "/nonexistent/tailscale")
	mkSrv := func(h types.HealthResponse) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewEncoder(w).Encode(h)
		}))
	}
	cpuSrv := mkSrv(types.HealthResponse{Status: "ok", Name: "cpu-linux", OS: "linux", Arch: "amd64", CPUs: 8, MemoryMB: 16384, Toolchains: []string{"go", "docker"}, AgyAvailable: true, MaxConcurrentJobs: 2})
	defer cpuSrv.Close()
	// Give GPU node 24 CPUs (3x cpu-linux) to verify GPU conservation beats raw core count.
	gpuSrv := mkSrv(types.HealthResponse{Status: "ok", Name: "mac-metal", OS: "darwin", Arch: "arm64", CPUs: 24, MemoryMB: 32768, GPU: "Apple M3 Max (Metal)", Metal: true, Toolchains: []string{"go", "godot"}, AgyAvailable: true, MaxConcurrentJobs: 2})
	defer gpuSrv.Close()

	cl := client.New(&config.CoordinatorConfig{
		Token:            "tok",
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "cpu-linux", URL: cpuSrv.URL},
			{Name: "mac-metal", URL: gpuSrv.URL},
		},
	})
	ctx := context.Background()

	w, err := cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{RequireGPU: true, MinMemoryMB: 20000, Tags: []string{"metal", "godot"}}, "")
	if err != nil || w.Name != "mac-metal" {
		t.Fatalf("expected mac-metal for GPU+godot selector, got (%+v, %v)", w, err)
	}
	w, err = cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{Tags: []string{"go"}}, "")
	if err != nil || w.Name != "cpu-linux" {
		t.Fatalf("expected 8-core cpu-linux to conserve 24-core GPU node, got (%+v, %v)", w, err)
	}
	if _, err := cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{Name: "cpu-linux", RequireGPU: true}, ""); err == nil {
		t.Fatal("expected named cpu-linux to be rejected when RequireGPU is true")
	}
	if _, err := cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{MinMemoryMB: -5}, ""); err == nil {
		t.Fatal("expected negative min_memory_mb to be rejected")
	}
	if _, err := cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{MinMemoryMB: 999999}, ""); err == nil {
		t.Fatal("expected error when min_memory_mb exceeds all workers")
	}
}
