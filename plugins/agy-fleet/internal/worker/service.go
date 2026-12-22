package worker

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	launchdLabel = "com.agy-fleet.worker"
	systemdUnit  = "agy-fleet-worker.service"
)

func launchdPlistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", launchdLabel+".plist"), nil
}

func systemdUnitPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "systemd", "user", systemdUnit), nil
}

// InstallService registers and starts agy-fleet worker serve as a persistent user service.
func InstallService(binPath string) (string, error) {
	absBin, err := filepath.Abs(binPath)
	if err != nil {
		return "", err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	logDir := filepath.Join(home, ".agy-fleet", "logs")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return "", err
	}
	servicePath := buildServicePath(home)

	switch runtime.GOOS {
	case "darwin":
		plistPath, err := launchdPlistPath()
		if err != nil {
			return "", err
		}
		if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
			return "", err
		}
		plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>worker</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>%s</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, launchdLabel, xmlEscape(absBin), xmlEscape(servicePath), xmlEscape(filepath.Join(logDir, "worker.out.log")), xmlEscape(filepath.Join(logDir, "worker.err.log")))
		if err := os.WriteFile(plistPath, []byte(plist), 0o644); err != nil {
			return "", err
		}
		uid := fmt.Sprintf("gui/%d", os.Getuid())
		_ = exec.Command("launchctl", "bootout", uid, plistPath).Run()
		if out, err := exec.Command("launchctl", "bootstrap", uid, plistPath).CombinedOutput(); err != nil {
			return "", fmt.Errorf("launchctl bootstrap failed: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		return fmt.Sprintf("installed and started launchd agent %s", plistPath), nil

	case "linux":
		unitPath, err := systemdUnitPath()
		if err != nil {
			return "", err
		}
		if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
			return "", err
		}
		unit := fmt.Sprintf(`[Unit]
Description=Antigravity Fleet Worker Daemon
After=network-online.target tailscaled.service

[Service]
Type=simple
Environment="PATH=%s"
ExecStart=%q worker serve
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`, servicePath, absBin)
		if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
			return "", err
		}
		if out, err := exec.Command("systemctl", "--user", "daemon-reload").CombinedOutput(); err != nil {
			return "", fmt.Errorf("systemctl daemon-reload: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		if out, err := exec.Command("systemctl", "--user", "enable", systemdUnit).CombinedOutput(); err != nil {
			return "", fmt.Errorf("systemctl enable: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		if out, err := exec.Command("systemctl", "--user", "restart", systemdUnit).CombinedOutput(); err != nil {
			return "", fmt.Errorf("systemctl restart: %s (%w)", strings.TrimSpace(string(out)), err)
		}
		return fmt.Sprintf("installed and started systemd user unit %s", unitPath), nil

	default:
		return "", fmt.Errorf("service installation is supported on macOS and Linux (current OS: %s); run `agy-fleet worker serve` directly", runtime.GOOS)
	}
}

func StopService() (string, error) {
	switch runtime.GOOS {
	case "darwin":
		plistPath, err := launchdPlistPath()
		if err != nil {
			return "", err
		}
		uid := fmt.Sprintf("gui/%d", os.Getuid())
		_ = exec.Command("launchctl", "bootout", uid, plistPath).Run()
		_ = os.Remove(plistPath)
		return "stopped and removed launchd agent", nil
	case "linux":
		unitPath, err := systemdUnitPath()
		if err != nil {
			return "", err
		}
		_ = exec.Command("systemctl", "--user", "disable", "--now", systemdUnit).Run()
		_ = os.Remove(unitPath)
		_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
		return "stopped and removed systemd user unit", nil
	default:
		return "", fmt.Errorf("unsupported OS %s", runtime.GOOS)
	}
}

func ServiceStatus() string {
	switch runtime.GOOS {
	case "darwin":
		out, err := exec.Command("launchctl", "list", launchdLabel).CombinedOutput()
		if err != nil {
			return "not running (" + strings.TrimSpace(string(out)) + ")"
		}
		return strings.TrimSpace(string(out))
	case "linux":
		out, err := exec.Command("systemctl", "--user", "status", systemdUnit, "--no-pager").CombinedOutput()
		if err != nil {
			return "not running (" + strings.TrimSpace(string(out)) + ")"
		}
		return strings.TrimSpace(string(out))
	default:
		return "unsupported OS: " + runtime.GOOS
	}
}

func buildServicePath(home string) string {
	defaults := []string{
		filepath.Join(home, ".agy-fleet", "pack-bin"),
		filepath.Join(home, ".local", "bin"),
		filepath.Join(home, ".agy-fleet", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	}
	seen := make(map[string]bool)
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p != "" && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	for _, p := range defaults {
		add(p)
	}
	for _, p := range strings.Split(os.Getenv("PATH"), string(os.PathListSeparator)) {
		add(p)
	}
	return strings.Join(out, string(os.PathListSeparator))
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
	return r.Replace(s)
}
