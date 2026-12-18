package config_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agy-fleet/internal/config"
)

func TestCoordinatorConfigDefaultsAndPersistence(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGY_FLEET_DIR", dir)
	t.Setenv("AGY_FLEET_TOKEN", "")
	t.Setenv("AGY_FLEET_TAILSCALE_TAG", "")

	// Default config: discover_all_peers defaults to false (secure by default).
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ShouldDiscoverAllPeers() {
		t.Fatal("expected ShouldDiscoverAllPeers() to default to false")
	}

	tok, saved, err := config.EnsureCoordinatorToken()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(tok, "agyf_") || len(tok) < 40 {
		t.Fatalf("unexpected generated token format: %q", tok)
	}
	if saved.Token != tok {
		t.Fatal("EnsureCoordinatorToken did not persist token")
	}

	// Verify 0600 permissions.
	info, err := os.Stat(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 mode, got %o", info.Mode().Perm())
	}

	// Explicit false and true round-trip cleanly.
	saved.DiscoverAllPeers = config.BoolPtr(true)
	if err := config.SaveCoordinatorConfig(saved); err != nil {
		t.Fatal(err)
	}
	reloaded, err := config.LoadCoordinatorConfig()
	if err != nil || !reloaded.ShouldDiscoverAllPeers() {
		t.Fatalf("expected DiscoverAllPeers=true after reload, got err=%v val=%v", err, reloaded.ShouldDiscoverAllPeers())
	}
	reloaded.DiscoverAllPeers = config.BoolPtr(false)
	if err := config.SaveCoordinatorConfig(reloaded); err != nil {
		t.Fatal(err)
	}
	reloaded2, err := config.LoadCoordinatorConfig()
	if err != nil || reloaded2.ShouldDiscoverAllPeers() {
		t.Fatalf("expected DiscoverAllPeers=false after reload, got err=%v val=%v", err, reloaded2.ShouldDiscoverAllPeers())
	}
}
