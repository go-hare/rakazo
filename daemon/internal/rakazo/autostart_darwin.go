//go:build darwin

package rakazo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const launchAgentLabel = "com.rakazo.daemon"

func launchAgentPlistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", launchAgentLabel+".plist"), nil
}

func renderLaunchAgentPlist(exePath, logPath, daemonHome string) string {
	var envBlock string
	if strings.TrimSpace(daemonHome) != "" {
		envBlock = fmt.Sprintf(`  <key>EnvironmentVariables</key>
  <dict>
    <key>RAKAZO_DAEMON_HOME</key>
    <string>%s</string>
  </dict>
`, xmlEscape(daemonHome))
	}
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>start</string>
    <string>--foreground</string>
  </array>
%s  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, launchAgentLabel, xmlEscape(exePath), envBlock, xmlEscape(logPath), xmlEscape(logPath))
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
	return r.Replace(s)
}

func InstallAutoStart() error {
	cfg, err := ReadConfig()
	if err != nil {
		return err
	}
	if cfg == nil {
		return fmt.Errorf("还没登录。先运行：rakazo-daemon login <云端地址>")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	plistPath, err := launchAgentPlistPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(StateDir(), 0o700); err != nil {
		return err
	}
	content := renderLaunchAgentPlist(exe, LogFile(), os.Getenv("RAKAZO_DAEMON_HOME"))
	if err := os.WriteFile(plistPath, []byte(content), 0o644); err != nil {
		return err
	}

	// Stop any manually detached daemon before handing lifecycle to launchd.
	_ = Stop()

	domain := "gui/" + strconv.Itoa(os.Getuid())
	_ = exec.Command("launchctl", "bootout", domain, plistPath).Run()
	if out, err := exec.Command("launchctl", "bootstrap", domain, plistPath).CombinedOutput(); err != nil {
		// Fallback for older macOS launchctl environments.
		if out2, err2 := exec.Command("launchctl", "load", "-w", plistPath).CombinedOutput(); err2 != nil {
			return fmt.Errorf("launchctl 注册失败：%v (%s / %s)", err2, strings.TrimSpace(string(out)), strings.TrimSpace(string(out2)))
		}
	}
	fmt.Println("已注册 macOS LaunchAgent 开机自启：", plistPath)
	return nil
}

func UninstallAutoStart() error {
	plistPath, err := launchAgentPlistPath()
	if err != nil {
		return err
	}
	domain := "gui/" + strconv.Itoa(os.Getuid())
	_ = exec.Command("launchctl", "bootout", domain, plistPath).Run()
	_ = exec.Command("launchctl", "unload", "-w", plistPath).Run()
	if err := os.Remove(plistPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	fmt.Println("已卸载 macOS LaunchAgent 开机自启")
	return nil
}

func AutoStartStatus() string {
	plistPath, err := launchAgentPlistPath()
	if err != nil {
		return "未知"
	}
	if _, err := os.Stat(plistPath); err != nil {
		return "未安装（可运行 rakazo-daemon install 注册开机自启）"
	}
	return "已安装 LaunchAgent (" + plistPath + ")"
}
