//go:build !darwin && !linux

package rakazo

import "fmt"

func InstallAutoStart() error {
	return fmt.Errorf("当前操作系统暂不支持 install 自动注册开机自启，请使用桌面端或计划任务启动 rakazo-daemon start --foreground")
}

func UninstallAutoStart() error {
	return fmt.Errorf("当前操作系统暂不支持 uninstall 命令")
}

func AutoStartStatus() string {
	return "当前平台暂不支持 CLI 自动注册"
}
