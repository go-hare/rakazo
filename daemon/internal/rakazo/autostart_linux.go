//go:build linux

package rakazo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const systemdUnitName = "rakazo-daemon.service"

func systemdUnitPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "systemd", "user", systemdUnitName), nil
}

func renderSystemdUnit(exePath, daemonHome string) string {
	var envLine string
	if strings.TrimSpace(daemonHome) != "" {
		envLine = fmt.Sprintf("Environment=RAKAZO_DAEMON_HOME=%s\n", daemonHome)
	}
	return fmt.Sprintf(`[Unit]
Description=Rakazo Local Agent Daemon
After=network-online.target

[Service]
Type=simple
%sExecStart=%q start --foreground
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`, envLine, exePath)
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
	unitPath, err := systemdUnitPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(unitPath, []byte(renderSystemdUnit(exe, os.Getenv("RAKAZO_DAEMON_HOME"))), 0o644); err != nil {
		return err
	}
	_ = Stop()
	_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
	if out, err := exec.Command("systemctl", "--user", "enable", "--now", systemdUnitName).CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl enable 失败：%v (%s)", err, strings.TrimSpace(string(out)))
	}
	fmt.Println("已注册 systemd 用户开机自启：", unitPath)
	return nil
}

func UninstallAutoStart() error {
	unitPath, err := systemdUnitPath()
	if err != nil {
		return err
	}
	_ = exec.Command("systemctl", "--user", "disable", "--now", systemdUnitName).Run()
	if err := os.Remove(unitPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
	fmt.Println("已卸载 systemd 用户开机自启")
	return nil
}

func AutoStartStatus() string {
	unitPath, err := systemdUnitPath()
	if err != nil {
		return "未知"
	}
	if _, err := os.Stat(unitPath); err != nil {
		return "未安装（可运行 rakazo-daemon install 注册开机自启）"
	}
	return "已安装 systemd user unit (" + unitPath + ")"
}
