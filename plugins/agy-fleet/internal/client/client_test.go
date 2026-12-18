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
