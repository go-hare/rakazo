package rakazo

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	teamdaemon "github.com/go-hare/rakazo/daemon/internal/daemon"
)

func Start(foreground, configStdin bool) error {
	if configStdin {
		if !foreground {
			return fmt.Errorf("--config-stdin requires --foreground")
		}
		cfg, err := ReadStdinConfig(os.Stdin)
		if err != nil {
			return err
		}
		return serve(*cfg, false)
	}

	if envCfg, err := ReadEnvConfig(); err != nil {
		return err
	} else if envCfg != nil {
		cwd := strings.TrimSpace(os.Getenv("RAKAZO_CWD"))
		if cwd != "" {
			_ = os.MkdirAll(cwd, 0o755)
			if repoURL := strings.TrimSpace(os.Getenv("RAKAZO_GIT_REPO_URL")); repoURL != "" {
				bootstrapWorkspaceRepo(cwd, repoURL)
			}
		}
		return serve(*envCfg, false)
	}

	cfg, err := ReadConfig()
	if err != nil {
		return err
	}
	if cfg == nil {
		return fmt.Errorf("还没登录。先运行：rakazo-daemon login <云端地址>")
	}

	if pid, ok := readPID(); ok && pid != os.Getpid() && processAlive(pid) {
		fmt.Println("已经在跑，pid", pid)
		return nil
	}

	if foreground {
		return serve(*cfg, true)
	}

	if err := os.MkdirAll(StateDir(), 0o700); err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if err := detachProcess(exe, []string{"start", "--foreground"}); err != nil {
		return err
	}
	pid, err := waitForChildPID()
	if err != nil {
		return err
	}
	fmt.Printf("rakazo-daemon 已在后台启动，pid %d 机器 %s\n", pid, cfg.Name)
	return nil
}

func bootstrapWorkspaceRepo(cwd, repoURL string) {
	if strings.HasPrefix(repoURL, "-") {
		return
	}
	if _, err := os.Stat(filepath.Join(cwd, ".git")); err == nil {
		return
	}
	entries, err := os.ReadDir(cwd)
	if err == nil && len(entries) > 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "clone", "--depth=1", "--", repoURL, cwd)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		fmt.Fprintf(os.Stderr, "warning: git clone %s failed: %v (%s)\n", repoURL, err, strings.TrimSpace(string(out)))
	}
}

func serve(cfg DaemonConfig, persistState bool) error {
	var logOut io.Writer = os.Stderr
	var logRotator *RotatingLogWriter
	if persistState {
		if err := os.MkdirAll(StateDir(), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(PIDFile(), []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
			return err
		}
		defer func() { _ = os.WriteFile(PIDFile(), nil, 0o600) }()

		if rw, err := OpenRotatingLog(LogFile(), defaultLogMaxBytes, defaultLogMaxBackups); err == nil {
			logRotator = rw
			defer logRotator.Close()
			logOut = io.MultiWriter(os.Stderr, logRotator)
		}
	}

	logger := slog.New(slog.NewTextHandler(logOut, &slog.HandlerOptions{Level: slog.LevelInfo}))
	logger.Info("rakazo-daemon starting", "pid", os.Getpid(), "machine", cfg.Name, "server", cfg.Server)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if os.Getenv("RAKAZO_LEGACY_WS") == "1" {
		runner := NewRunner(logger, NewSessionStore(SessionsFile()))
		defer runner.Close()
		return Connect(ctx, cfg, runner, logger)
	}

	_ = os.Setenv("RAKAZO_DAEMON_TOKEN", cfg.Token)
	if os.Getenv("RAKAZO_BOT_MODE") == "" {
		_ = os.Setenv("RAKAZO_BOT_MODE", "1")
	}
	wsRoot := strings.TrimSpace(os.Getenv("MULTICA_WORKSPACES_ROOT"))
	if wsRoot == "" {
		wsRoot = filepath.Join(StateDir(), "workspaces")
	}
	profile := strings.TrimSpace(os.Getenv("MULTICA_PROFILE"))
	if profile == "" {
		profile = "rakazo"
	}
	healthPort := 0
	if strings.TrimSpace(os.Getenv("MULTICA_HEALTH_PORT")) == "" {
		healthPort = 19614
	}
	teamCfg, err := teamdaemon.LoadConfig(teamdaemon.Overrides{
		ServerURL:         cfg.Server,
		WorkspacesRoot:    wsRoot,
		DeviceName:        cfg.Name,
		Profile:           profile,
		HealthPort:        healthPort,
		DisableAutoUpdate: true,
		DisableAutoReload: true,
	})
	if err != nil {
		return fmt.Errorf("load team daemon config: %w", err)
	}
	if teamCfg.CLIVersion == "" {
		teamCfg.CLIVersion = "rakazo-team-v1"
	}
	d := teamdaemon.New(teamCfg, logger)
	return d.Run(ctx)
}

func Status() error {
	cfg, _ := ReadConfig()
	pid, ok := readPID()
	if cfg != nil {
		fmt.Println("云端：", cfg.Server)
		fmt.Println("机器：", cfg.Name)
	} else {
		fmt.Println("云端：未登录")
		fmt.Println("机器：—")
	}
	if ok && processAlive(pid) {
		fmt.Printf("daemon：在跑（pid %d）\n", pid)
	} else {
		fmt.Println("daemon：没在跑")
	}
	return nil
}

func Stop() error {
	pid, ok := readPID()
	if !ok || !processAlive(pid) {
		fmt.Println("没在跑")
		_ = os.WriteFile(PIDFile(), nil, 0o600)
		return nil
	}
	if err := terminateProcess(pid); err != nil {
		return err
	}
	for i := 0; i < 30; i++ {
		if !processAlive(pid) {
			_ = os.WriteFile(PIDFile(), nil, 0o600)
			fmt.Println("已停止")
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	fmt.Println("已发出停止，进程还在", pid)
	return nil
}

func readPID() (int, bool) {
	raw, err := os.ReadFile(PIDFile())
	if err != nil {
		return 0, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0, false
	}
	return pid, true
}

func waitForChildPID() (int, error) {
	self := os.Getpid()
	for i := 0; i < 50; i++ {
		if pid, ok := readPID(); ok && pid != self && processAlive(pid) {
			return pid, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return 0, fmt.Errorf("后台进程没有写 pid")
}
