package tailscale

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strings"
	"time"
)

// FindBinary locates the tailscale CLI even under minimal launchd/systemd PATHs.
// Set AGY_FLEET_TAILSCALE_BIN to override (or disable with a non-existent path in tests).
func FindBinary() string {
	if override := strings.TrimSpace(os.Getenv("AGY_FLEET_TAILSCALE_BIN")); override != "" {
		return override
	}
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p
	}
	candidates := []string{
		"/usr/local/bin/tailscale",
		"/opt/homebrew/bin/tailscale",
		"/usr/bin/tailscale",
		"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
	}
	for _, c := range candidates {
		if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
			return c
		}
	}
	return "tailscale"
}

// Peer represents a discovered Tailscale peer node.
type Peer struct {
	HostName     string   `json:"HostName"`
	DNSName      string   `json:"DNSName"`
	TailscaleIPs []string `json:"TailscaleIPs"`
	OS           string   `json:"OS"`
	Online       bool     `json:"Online"`
	Tags         []string `json:"Tags"`
	Active       bool     `json:"Active"`
}

// Status represents the subset of `tailscale status --json` we inspect.
type Status struct {
	BackendState   string          `json:"BackendState"`
	MagicDNSSuffix string          `json:"MagicDNSSuffix"`
	Self           *Peer           `json:"Self"`
	Peer           map[string]Peer `json:"Peer"`
}

func (p Peer) IPv4() string {
	for _, ip := range p.TailscaleIPs {
		parsed := net.ParseIP(ip)
		if parsed != nil && parsed.To4() != nil {
			return ip
		}
	}
	return ""
}

func (p Peer) CleanDNSName() string {
	return strings.TrimSuffix(strings.TrimSpace(p.DNSName), ".")
}

func (p Peer) HasTag(tag string) bool {
	if tag == "" {
		return true
	}
	if !strings.HasPrefix(tag, "tag:") {
		tag = "tag:" + tag
	}
	for _, t := range p.Tags {
		if strings.EqualFold(t, tag) {
			return true
		}
	}
	return false
}

// CapabilityTags returns normalized OS and ACL capability tags for the peer.
func (p Peer) CapabilityTags() []string {
	var tags []string
	if osName := strings.ToLower(strings.TrimSpace(p.OS)); osName != "" {
		if osName == "macos" {
			osName = "darwin"
		}
		tags = append(tags, osName)
	}
	for _, t := range p.Tags {
		if clean := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(t), "tag:")); clean != "" {
			tags = append(tags, clean)
		}
	}
	return tags
}

// GetStatus shells out to `tailscale status --json`.
func GetStatus(ctx context.Context) (*Status, error) {
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, FindBinary(), "status", "--json").Output()
	if err != nil {
		return nil, fmt.Errorf("tailscale status --json: %w", err)
	}
	var st Status
	if err := json.Unmarshal(out, &st); err != nil {
		return nil, fmt.Errorf("parse tailscale status: %w", err)
	}
	return &st, nil
}

// SelfIPv4 returns the local machine's Tailscale IPv4 address (100.x.y.z).
func SelfIPv4(ctx context.Context) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, FindBinary(), "ip", "-4").Output()
	if err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			ip := strings.TrimSpace(line)
			if parsed := net.ParseIP(ip); parsed != nil && parsed.To4() != nil {
				return ip, nil
			}
		}
	}
	st, err := GetStatus(ctx)
	if err != nil {
		return "", err
	}
	if st.Self != nil {
		if ip := st.Self.IPv4(); ip != "" {
			return ip, nil
		}
	}
	return "", fmt.Errorf("no Tailscale IPv4 address found")
}

// CandidateURLs returns the candidate worker daemon URLs for a peer:
// HTTPS via MagicDNS (if `tailscale serve` is used) and HTTP on the Tailscale IPv4 port.
func CandidateURLs(p Peer, port int) []string {
	var urls []string
	if ip := p.IPv4(); ip != "" {
		urls = append(urls, fmt.Sprintf("http://%s:%d", ip, port))
	}
	if dns := p.CleanDNSName(); dns != "" {
		urls = append(urls, fmt.Sprintf("https://%s", dns))
		urls = append(urls, fmt.Sprintf("http://%s:%d", dns, port))
	}
	return urls
}

// IsTailscaleIP reports whether ip falls inside CGNAT 100.64.0.0/10 or Tailscale ULA fd7a:115c:a1e0::/48.
func IsTailscaleIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		_, cgnat, _ := net.ParseCIDR("100.64.0.0/10")
		return cgnat.Contains(ip4)
	}
	_, ula, _ := net.ParseCIDR("fd7a:115c:a1e0::/48")
	return ula.Contains(ip)
}
