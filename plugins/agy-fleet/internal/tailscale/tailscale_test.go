package tailscale_test

import (
	"net"
	"testing"

	"agy-fleet/internal/tailscale"
)

func TestTailscaleHelpers(t *testing.T) {
	p := tailscale.Peer{
		HostName:     "linux-gpu",
		DNSName:      "linux-gpu.tail1234.ts.net.",
		TailscaleIPs: []string{"fd7a:115c:a1e0::1", "100.88.1.5"},
		OS:           "Linux",
		Tags:         []string{"tag:agy-worker", "tag:gpu"},
		Online:       true,
	}
	if caps := p.CapabilityTags(); len(caps) != 3 || caps[0] != "linux" || caps[1] != "agy-worker" || caps[2] != "gpu" {
		t.Fatalf("unexpected CapabilityTags(): %v", caps)
	}
	if got := p.IPv4(); got != "100.88.1.5" {
		t.Fatalf("IPv4() = %q, want 100.88.1.5", got)
	}
	if got := p.CleanDNSName(); got != "linux-gpu.tail1234.ts.net" {
		t.Fatalf("CleanDNSName() = %q", got)
	}
	if !p.HasTag("agy-worker") || !p.HasTag("tag:agy-worker") || p.HasTag("tag:other") {
		t.Fatal("HasTag() mismatch")
	}
	urls := tailscale.CandidateURLs(p, 7420)
	if len(urls) < 2 || urls[0] != "http://100.88.1.5:7420" || urls[1] != "https://linux-gpu.tail1234.ts.net" {
		t.Fatalf("unexpected CandidateURLs: %v", urls)
	}

	if !tailscale.IsTailscaleIP(net.ParseIP("100.64.0.1")) {
		t.Fatal("expected 100.64.0.1 to be Tailscale IP")
	}
	if !tailscale.IsTailscaleIP(net.ParseIP("fd7a:115c:a1e0::42")) {
		t.Fatal("expected fd7a:115c:a1e0::42 to be Tailscale IP")
	}
	if tailscale.IsTailscaleIP(net.ParseIP("8.8.8.8")) || tailscale.IsTailscaleIP(net.ParseIP("192.168.1.1")) {
		t.Fatal("non-Tailscale IP matched IsTailscaleIP")
	}
}
