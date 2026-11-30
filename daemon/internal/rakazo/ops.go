package rakazo

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/go-hare/rakazo/daemon/internal/probe"
)

// Logout revokes the machine token on the cloud server (best-effort), stops any
// running background daemon, and removes the local config file.
func Logout(ctx context.Context) error {
	cfg, err := ReadConfig()
	if err != nil {
		return err
	}
	if cfg != nil && cfg.Server != "" && cfg.Token != "" {
		reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		endpoint := strings.TrimRight(cfg.Server, "/") + "/api/machines/self"
		if req, err := http.NewRequestWithContext(reqCtx, http.MethodDelete, endpoint, nil); err == nil {
			req.Header.Set("Authorization", "Bearer "+cfg.Token)
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				_ = resp.Body.Close()
			} else {
				fmt.Fprintf(os.Stderr, "警告：无法通知云端吊销凭证（%v），将继续清理本地配置。\n", err)
			}
		}
	}
	_ = Stop()
	if err := os.Remove(ConfigFile()); err != nil && !os.IsNotExist(err) {
		return err
	}
	fmt.Println("已退出登录并清理本地凭证")
	return nil
}

// Restart stops any running daemon process and starts a fresh background daemon.
func Restart() error {
	if err := Stop(); err != nil {
		return err
	}
	return Start(false, false)
}

// ShowLogs prints the last N lines of the daemon log and optionally follows new output.
func ShowLogs(ctx context.Context, lines int, follow bool, out io.Writer) error {
	if lines <= 0 {
		lines = 100
	}
	if out == nil {
		out = os.Stdout
	}
	path := LogFile()
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			fmt.Fprintln(out, "暂无日志文件：", path)
			return nil
		}
		return err
	}
	defer f.Close()

	ring := make([]string, 0, lines)
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		if len(ring) == lines {
			copy(ring, ring[1:])
			ring[len(ring)-1] = scanner.Text()
		} else {
			ring = append(ring, scanner.Text())
		}
	}
	for _, line := range ring {
		fmt.Fprintln(out, line)
	}
	if !follow {
		return nil
	}

	offset, _ := f.Seek(0, io.SeekCurrent)
	ticker := time.NewTicker(300 * time.Millisecond)
	defer ticker.Stop()
	buf := make([]byte, 32*1024)
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			info, statErr := os.Stat(path)
			if statErr != nil {
				continue
			}
			// Re-open if the log rotated or truncated.
			if info.Size() < offset {
				_ = f.Close()
				nf, openErr := os.Open(path)
				if openErr != nil {
					continue
				}
				f = nf
				offset = 0
			}
			if info.Size() == offset {
				continue
			}
			for {
				n, readErr := f.Read(buf)
				if n > 0 {
					_, _ = out.Write(buf[:n])
					offset += int64(n)
				}
				if readErr != nil || n == 0 {
					break
				}
			}
		}
	}
}

// Doctor checks local daemon health: config, process, cloud connectivity,
// installed Agent CLIs, log size, pending reports, and auto-start status.
func Doctor(ctx context.Context, out io.Writer) error {
	if out == nil {
		out = os.Stdout
	}
	fmt.Fprintln(out, "Rakazo Daemon 自检报告")
	fmt.Fprintln(out, "----------------------")

	cfg, err := ReadConfig()
	if err != nil {
		fmt.Fprintf(out, "[FAIL] 读取配置失败：%v\n", err)
	} else if cfg == nil {
		fmt.Fprintln(out, "[WARN] 尚未登录（运行 rakazo-daemon login <云端地址>）")
	} else {
		fmt.Fprintf(out, "[ OK ] 配置正常：机器=%s 云端=%s\n", cfg.Name, cfg.Server)
	}

	if pid, ok := readPID(); ok && processAlive(pid) {
		fmt.Fprintf(out, "[ OK ] 后台进程运行中：pid=%d\n", pid)
	} else {
		fmt.Fprintln(out, "[WARN] 后台进程未运行（运行 rakazo-daemon start 启动）")
	}

	if cfg != nil && cfg.Server != "" {
		checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		req, _ := http.NewRequestWithContext(checkCtx, http.MethodGet, strings.TrimRight(cfg.Server, "/")+"/health", nil)
		resp, reqErr := http.DefaultClient.Do(req)
		if reqErr != nil {
			// Fall back to checking root origin if /health is not mounted.
			req2, _ := http.NewRequestWithContext(checkCtx, http.MethodHead, cfg.Server, nil)
			resp2, err2 := http.DefaultClient.Do(req2)
			if err2 != nil {
				fmt.Fprintf(out, "[FAIL] 云端不可达：%v\n", reqErr)
			} else {
				_ = resp2.Body.Close()
				fmt.Fprintf(out, "[ OK ] 云端可达（HTTP %d）\n", resp2.StatusCode)
			}
		} else {
			_ = resp.Body.Close()
			fmt.Fprintf(out, "[ OK ] 云端可达（HTTP %d）\n", resp.StatusCode)
		}
	}

	probeCtx, cancelProbe := context.WithTimeout(ctx, 10*time.Second)
	defer cancelProbe()
	agents := probe.DiscoverWithVersions(probeCtx)
	if len(agents) == 0 {
		fmt.Fprintln(out, "[WARN] 未探测到本机 Agent CLI（如 claude / codex / opencode）")
	} else {
		names := make([]string, 0, len(agents))
		for _, a := range agents {
			if a.Version != "" {
				names = append(names, fmt.Sprintf("%s(%s)", a.ID, a.Version))
			} else {
				names = append(names, a.ID)
			}
		}
		fmt.Fprintf(out, "[ OK ] 已探测 %d 个 Agent CLI：%s\n", len(agents), strings.Join(names, ", "))
	}

	if info, statErr := os.Stat(LogFile()); statErr == nil {
		fmt.Fprintf(out, "[ OK ] 日志文件：%s（%.1f KB）\n", LogFile(), float64(info.Size())/1024.0)
	} else {
		fmt.Fprintf(out, "[INFO] 日志文件尚未创建：%s\n", LogFile())
	}

	pendingReports := NewReportQueue("").PendingTurnIDs()
	if len(pendingReports) == 0 {
		fmt.Fprintln(out, "[ OK ] 离线发件箱：0 条待确认报告")
	} else {
		fmt.Fprintf(out, "[WARN] 离线发件箱：%d 条待确认报告（连上云端后自动补发）\n", len(pendingReports))
	}

	fmt.Fprintf(out, "[INFO] 最大并发 Turn 上限：%d（可通过 RAKAZO_DAEMON_MAX_CONCURRENT_TURNS 调整）\n", resolveMaxConcurrentTurns())
	fmt.Fprintf(out, "[INFO] 开机自启：%s\n", AutoStartStatus())
	return nil
}
