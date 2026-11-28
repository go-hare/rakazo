package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"syscall"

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
  rakazo-daemon start [--foreground]        连上云端，按 bot 拉起本机 agent
  rakazo-daemon status                      查看当前连接与运行状态
  rakazo-daemon stop                        停止后台 daemon
  rakazo-daemon probe                       探测本机已安装的 31+ Agent CLI 与版本`)
	os.Exit(1)
}
