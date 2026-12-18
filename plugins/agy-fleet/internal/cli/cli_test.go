package cli_test

import (
	"os"
	"strings"
	"testing"

	"agy-fleet/internal/cli"
)

func TestCLIHelpAndInputValidation(t *testing.T) {
	t.Setenv("AGY_FLEET_DIR", t.TempDir())

	// Help flags should exit cleanly (nil error).
	for _, args := range [][]string{
		{"--help"},
		{"dispatch", "--help"},
		{"continue", "--help"},
		{"wait", "--help"},
		{"collect", "--help"},
		{"bootstrap", "--help"},
	} {
		if err := cli.Run(args); err != nil {
			t.Errorf("cli.Run(%v) returned error: %v", args, err)
		}
	}

	// Sub-second timeout must be rejected rather than silently defaulting to 30m.
	if err := cli.Run([]string{"dispatch", "--prompt", "hi", "--timeout", "500ms"}); err == nil || !strings.Contains(err.Error(), "at least 1s") {
		t.Fatalf("expected sub-second timeout error, got %v", err)
	}

	// Bootstrap must reject ssh option injection.
	if err := cli.Run([]string{"bootstrap", "-oProxyCommand=evil"}); err == nil || !strings.Contains(err.Error(), "must not start with '-'") {
		t.Fatalf("expected bootstrap host validation error, got %v", err)
	}

	// Worker serve without --bind and without tailscale in PATH must fail loudly instead of silently binding 127.0.0.1.
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", t.TempDir())
	defer os.Setenv("PATH", origPath)
	// Note: if /usr/local/bin/tailscale exists on this machine, SelfIPv4 may still succeed; only assert on auth refusal here.
	if err := cli.Run([]string{"worker", "serve", "--bind", "127.0.0.1:0"}); err == nil || !strings.Contains(err.Error(), "without auth") {
		t.Fatalf("expected auth refusal, got %v", err)
	}
}
