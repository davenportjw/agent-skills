package cli_test

import (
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
		{"fanout", "--help"},
		{"pack", "--help"},
		{"pack", "list"},
		{"pack", "show", "dev-standard"},
		{"continue", "--help"},
		{"wait", "--help"},
		{"collect", "--help"},
		{"bootstrap", "--help"},
	} {
		if err := cli.Run(args); err != nil {
			t.Errorf("cli.Run(%v) returned error: %v", args, err)
		}
	}

	// Pack subcommands missing required positional args must return errors (exit 1), while --help exits 0.
	for _, badArgs := range [][]string{
		{"pack", "init"},
		{"pack", "show"},
		{"pack", "apply"},
	} {
		if err := cli.Run(badArgs); err == nil {
			t.Errorf("expected error for %v, got nil", badArgs)
		}
	}
	for _, helpArgs := range [][]string{
		{"pack", "init", "--help"},
		{"pack", "show", "--help"},
		{"pack", "apply", "--help"},
	} {
		if err := cli.Run(helpArgs); err != nil {
			t.Errorf("expected nil for %v, got %v", helpArgs, err)
		}
	}

	// Pack init must save a valid pack manifest into AGY_FLEET_DIR/packs.
	if err := cli.Run([]string{"pack", "init", "my-custom", "--from", "web-node", "--max-bundle-mb", "4096"}); err != nil {
		t.Fatalf("pack init failed: %v", err)
	}
	if err := cli.Run([]string{"pack", "show", "my-custom", "--json"}); err != nil {
		t.Fatalf("pack show saved pack failed: %v", err)
	}

	// Fanout with no tasks must fail with clear usage guidance.
	if err := cli.Run([]string{"fanout"}); err == nil || !strings.Contains(err.Error(), "--file") {
		t.Fatalf("expected missing fanout tasks error, got %v", err)
	}
	if err := cli.Run([]string{"fanout", "--task", "hi", "--retries", "-1"}); err == nil || !strings.Contains(err.Error(), "--retries") {
		t.Fatalf("expected negative retries error, got %v", err)
	}

	// Sub-second timeout must be rejected rather than silently defaulting to 30m.
	if err := cli.Run([]string{"dispatch", "--prompt", "hi", "--timeout", "500ms"}); err == nil || !strings.Contains(err.Error(), "at least 1s") {
		t.Fatalf("expected sub-second timeout error, got %v", err)
	}

	// Bootstrap must reject ssh option injection.
	if err := cli.Run([]string{"bootstrap", "-oProxyCommand=evil"}); err == nil || !strings.Contains(err.Error(), "must not start with '-'") {
		t.Fatalf("expected bootstrap host validation error, got %v", err)
	}

	// Worker serve without --bind and without tailscale must fail loudly instead of silently binding 127.0.0.1.
	t.Setenv("AGY_FLEET_TAILSCALE_BIN", "/nonexistent/tailscale-binary")
	if err := cli.Run([]string{"worker", "serve", "--token", "test-tok"}); err == nil || !strings.Contains(err.Error(), "could not detect Tailscale IPv4") {
		t.Fatalf("expected loud Tailscale bind failure, got %v", err)
	}

	// Worker serve without auth must refuse to start.
	if err := cli.Run([]string{"worker", "serve", "--bind", "127.0.0.1:0"}); err == nil || !strings.Contains(err.Error(), "without auth") {
		t.Fatalf("expected auth refusal, got %v", err)
	}
}
