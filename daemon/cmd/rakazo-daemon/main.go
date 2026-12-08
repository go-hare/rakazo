package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"github.com/go-hare/rakazo/daemon/internal/daemon/execenv"
	"github.com/go-hare/rakazo/daemon/internal/probe"
	"github.com/go-hare/rakazo/daemon/internal/rakazo"
	"github.com/go-hare/rakazo/daemon/pkg/agent"
)

func main() {
	if err := agent.ApplyTaskEnvFileOverlay(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	args := os.Args[1:]
	if len(args) == 0 {
		usage()
	}

	switch args[0] {
	case execenv.PreparationHelperArg:
		logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
		if err := execenv.RunPreparationHelper(os.Stdin, os.Stdout, logger); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	case agent.CursorHookHelperArg:
		agent.RunCursorHookRelay(os.Stdin, os.Stdout, os.Getenv)
		return
	case agent.AntigravityHookHelperArg:
		agent.RunAntigravityHookRelay(os.Stdin, os.Stdout, os.Getenv)
		return
	case "--permission-proxy":
		addr := ""
		if len(args) >= 2 {
			addr = args[1]
		}
		if err := rakazo.RunPermissionProxy(addr, os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	case "login":
		if len(args) < 2 {
			usage()
		}
		name, _ := os.Hostname()
		if len(args) >= 3 && args[2] != "" {
			name = args[2]
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := rakazo.Login(ctx, args[1], name); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "start":
		var foreground, configStdin bool
		for _, f := range args[1:] {
			switch f {
			case "--foreground":
				foreground = true
			case "--config-stdin":
				configStdin = true
			}
		}
		if err := rakazo.Start(foreground, configStdin); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "status":
		if err := rakazo.Status(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "stop":
		if err := rakazo.Stop(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "restart":
		if err := rakazo.Restart(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "logout":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := rakazo.Logout(ctx); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "logs":
		lines := 100
		follow := false
		for i := 1; i < len(args); i++ {
			switch args[i] {
			case "-f", "--follow":
				follow = true
			case "-n", "--lines":
				if i+1 < len(args) {
					if n, err := strconv.Atoi(args[i+1]); err == nil && n > 0 {
						lines = n
					}
					i++
				}
			}
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := rakazo.ShowLogs(ctx, lines, follow, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "doctor":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := rakazo.Doctor(ctx, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "install":
		if err := rakazo.InstallAutoStart(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "uninstall":
		if err := rakazo.UninstallAutoStart(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "probe":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		entries := probe.DiscoverWithVersions(ctx)
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(entries)
	default:
		usage()
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `用法：
  rakazo-daemon login <云端地址> [机器名]   把这台电脑连到账号
  rakazo-daemon logout                      吊销云端凭证并清理本地登录状态
  rakazo-daemon start [--foreground]        连上云端，按 bot 拉起本机 agent
  rakazo-daemon restart                     重启后台 daemon
  rakazo-daemon status                      查看当前连接与运行状态
  rakazo-daemon stop                        停止后台 daemon
  rakazo-daemon logs [-n 100] [-f]          查看或跟踪 daemon 运行日志
  rakazo-daemon doctor                      自检配置、网络、本机 CLI 与队列健康状态
  rakazo-daemon install                     注册系统开机自启（macOS launchd / Linux systemd）
  rakazo-daemon uninstall                   卸载系统开机自启
  rakazo-daemon probe                       探测本机已安装的 31+ Agent CLI 与版本`)
	os.Exit(1)
}
