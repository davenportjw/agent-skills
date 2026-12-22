package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agy-fleet/internal/config"
	"agy-fleet/internal/mcp"
	"agy-fleet/internal/worker"
)

func TestMCPProtocolAndFleetWorkersTool(t *testing.T) {
	// Spin up an in-process worker and point AGY_FLEET_DIR to a temp config dir.
	wSrv, err := worker.NewServer(&config.WorkerConfig{
		Name:              "mcp-worker",
		DataDir:           t.TempDir(),
		Token:             "mcp-tok",
		MaxConcurrentJobs: 2,
		AgyBin:            "true",
		Tags:              []string{"darwin"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(wSrv.Handler())
	defer ts.Close()

	fleetDir := t.TempDir()
	t.Setenv("AGY_FLEET_DIR", fleetDir)
	if err := config.SaveCoordinatorConfig(&config.CoordinatorConfig{
		Token:            "mcp-tok",
		DiscoverAllPeers: config.BoolPtr(false),
		Workers: []config.StaticWorkerEntry{
			{Name: "mcp-worker", URL: ts.URL},
		},
	}); err != nil {
		t.Fatal(err)
	}

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"fleet_workers","arguments":{}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := mcp.NewServer(strings.NewReader(input), &out).Serve(context.Background()); err != nil {
		t.Fatalf("MCP serve failed: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 JSON-RPC responses (notification skipped), got %d:\n%s", len(lines), out.String())
	}

	// Verify initialize response.
	var r1 map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &r1); err != nil {
		t.Fatal(err)
	}
	if res := r1["result"].(map[string]any); res["protocolVersion"] != mcp.ProtocolVersion {
		t.Fatalf("unexpected protocolVersion: %v", res["protocolVersion"])
	}

	// Verify tools/list contains fleet_workers, fleet_dispatch, fleet_fanout, fleet_collect and capability selector params.
	if !strings.Contains(lines[1], `"fleet_workers"`) || !strings.Contains(lines[1], `"fleet_dispatch"`) || !strings.Contains(lines[1], `"fleet_fanout"`) || !strings.Contains(lines[1], `"fleet_collect"`) || !strings.Contains(lines[1], `"min_memory_mb"`) || !strings.Contains(lines[1], `"gpu"`) {
		t.Fatalf("tools/list missing expected tools/fields: %s", lines[1])
	}

	// Verify fleet_workers found mcp-worker as reachable and did not leak Tailscale peers.
	var r3 struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(lines[2]), &r3); err != nil {
		t.Fatal(err)
	}
	if r3.Result.IsError || len(r3.Result.Content) == 0 {
		t.Fatalf("unexpected tool result: %s", lines[2])
	}
	var payload struct {
		Workers []struct {
			Name      string `json:"name"`
			Reachable bool   `json:"reachable"`
		} `json:"workers"`
	}
	if err := json.Unmarshal([]byte(r3.Result.Content[0].Text), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Workers) != 1 || payload.Workers[0].Name != "mcp-worker" || !payload.Workers[0].Reachable {
		t.Fatalf("unexpected workers payload: %+v", payload.Workers)
	}

	// Confirm config file mode is 0600.
	info, err := os.Stat(filepath.Join(fleetDir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 config permissions, got %o", info.Mode().Perm())
	}
}

func TestMCPFleetFanoutToolValidation(t *testing.T) {
	t.Setenv("AGY_FLEET_DIR", t.TempDir())
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"fleet_fanout","arguments":{"tasks":[]}}}` + "\n"
	var out bytes.Buffer
	if err := mcp.NewServer(strings.NewReader(input), &out).Serve(context.Background()); err != nil {
		t.Fatalf("MCP serve failed: %v", err)
	}
	if !strings.Contains(out.String(), "tasks array is required") || !strings.Contains(out.String(), `"isError":true`) {
		t.Fatalf("expected validation error for empty fanout tasks, got: %s", out.String())
	}
}
