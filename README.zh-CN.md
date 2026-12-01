# Rakazo

[English](./README.md) | [简体中文](./README.zh-CN.md)

**开源、自托管的 AI 队友与自动化研发工作台 —— 基于统一 Go Daemon 执行面与 Git Worktree 驱动的团队看板。**

让长期在线的 AI 队友拥有独立的记忆、技能、角色指令、工作目录和运行环境：无论是你的本机电脑、Docker / Kubernetes / E2B / Daytona 云沙箱，还是带浏览器桌面的 GUI 云电脑，均由同一套 Go Daemon 协议统一调度，全部使用你自己的模型密钥。

---

## 系统架构

Rakazo 采用单一、收敛的两层架构：**控制面（TypeScript / Hono / PostgreSQL）↔ 统一 Go Daemon 执行面（`rakazo-daemon`）**。

```mermaid
flowchart LR
  UI["Web / Desktop / Mobile\n单聊 · 群聊 · 团队看板 · 电脑设置"] --> API["API 控制面\nHono · oRPC · Better Auth · Graphile Worker"]
  API --> DB[("PostgreSQL + Prisma\nTicket · Run · DaemonMachine · DaemonCommand")]
  API --> MP["无状态模型代理\nAES-256-GCM 签名授权"]
  API <-->|"WebSocket + 持久化命令队列"| D1["本机 Go Daemon\nmacOS / Linux"]
  API <-->|"WebSocket + 鉴权 GUI 代理"| D2["云沙箱 / GUI 云电脑\nDocker · Kubernetes · E2B · Daytona"]
  D1 --> R1["本地 CLI 运行时\nclaude · codex · opencode · antigravity"]
  D2 --> R2["隔离容器环境\nopencode · /workspace 持久卷 · noVNC 桌面"]
  MP -.->|"容器内零明文 API Key"| D2
```

- **单一执行协议**：本机电脑、云端 CLI 沙箱、GUI 云电脑全部运行同一份 `rakazo-daemon` 二进制，通过 WebSocket 长连接与控制面通信。
- **旧执行面彻底退役**：历史遗留的 `LocalComputerHost`、`UserDeviceHub`、`CloudAgent` 等多套执行路径已从主运行时与 UI 全面摘除，统一收敛为 `DaemonMachine`（执行目标语义简化为 `"server" | "daemon" | "unavailable"`）。
- **无状态零密钥模型代理**：云沙箱内不落盘任何大模型明文 API Key，每次 Turn 由控制面签发短时 AES-256-GCM 授权令牌，通过 `/api/daemon/model-proxy/*` 安全转发模型请求。
- **持久化控制队列**：重新探测（`probe`）、Worktree Diff/Merge（`worktree_action`）与清理（`worktree_cleanup`）全部通过数据库表 `DaemonCommand` 持久下发与重试。

---

## 核心功能

### 1. 统一 Go Daemon 与可插拔云沙箱（`daemon/`）
- **多运行时自动发现**：自动探测并调度 `claude`、`codex`、`opencode`、`antigravity` 等 CLI Agent，支持会话断点续传与断线宽限期无损重连。
- **可插拔云沙箱驱动**：支持一键创建 **Docker**、**Kubernetes**、**E2B**、**Daytona** 云沙箱，并支持开启 **GUI 云电脑模式**（内置 Xvfb + Fluxbox + x11vnc + noVNC + Chromium，通过同源鉴权代理 `/api/machines/:id/gui/*` 安全查看与接管桌面）。
- **全生命周期管理**：支持按需自动唤醒、空闲休眠、实时容器日志查看，以及保留 `/workspace` 数据卷的一键**「升级重建」**。
- **个人 / 空间共享机器**：每台 `DaemonMachine` 可保持「仅自己可用」或一键切换为**「空间共享」**（`spaceId`），同 Space 团队成员可直接调度 Bot、查看日志、打开 GUI 桌面；移除、升级重建、修改共享状态等破坏性操作严格限制为 Owner 专属。

### 2. 团队研发看板与 Git Worktree 自动化（`/app/board`）
- **完整研发看板**：支持 `待规划 / 待办 / 进行中 / 审核中 / 完成 / 阻塞 / 已取消` 多列管理、列快速跳转、隐藏空列、自定义标签/属性、快捷操作，以及动态工单前缀（聊天与侧边栏自动识别 `RAK-x` 为 SPA 链接）。
- **对话转工单与自动调度**：支持从对话一键创建 Issue（`Ticket.sourceThreadId` 一等列记录），指派 Bot 后自动触发 Daemon 执行，实时展示执行记录，完成后自动回传总结到源对话并级联聚合父工单状态。
- **按工单自动隔离 Git Worktree**：当 Bot 绑定的 `cwd` 是 Git 仓库时，Daemon 自动为每个工单派生独立 Worktree（`.rakazo-worktrees/<工单号>`），并将分支、路径、变更文件数与摘要写入 `Ticket` 一等列。
- **在线 Diff / 合并 / 安全清理**：在工单详情页直接查看实时代码 Diff、一键合并回主分支，以及带未提交变更二次确认的 Worktree 清理。

### 3. 多 Bot 协同、技能系统与协作套件
- **群聊与 MCP Team Bridge**：支持多 Bot 群聊 `@` 路由，并通过内置 MCP 工具（`list_fleet`、`message_bot`、`handoff_to_bot`、`board_tickets`、`ticket_get`、`ticket_create`、`ticket_update`、`ticket_comment`）让 CLI Agent 自主协同拆解与交付工单。
- **角色指令与技能注入**：内置工程师 / 审查员 / QA / 架构师角色模板，支持会话中途热更新 System Instructions，并支持按 Bot 挂载与同步本地 Skills（`~/.claude/skills`）。
- **完整协作生态**：保留记忆（Memory）、定时例行任务（Routines）、可分享实时页面（Pages）、语音与通话、会议、邮件、账单/钱包、消息通道以及 MCP / OpenAPI / Composio / Pipedream 集成。

---

## 快速开始（本地开发）

### 环境要求
- **Node.js**：`24.15.0+`（24.x）或 `26+`（不支持 25.x）
- **pnpm**：`12.x`
- **Go**：`1.26+`（用于编译 `rakazo-daemon`）
- **PostgreSQL 16+** 与 **Docker**（Docker Desktop / OrbStack / Docker Engine）

### 1. 启动控制面与前端

```bash
git clone https://github.com/go-hare/rakazo.git
cd rakazo
cp .env.example .env
pnpm install
pnpm db:generate
pnpm db:migrate
pnpm dev
```

打开 [http://127.0.0.1:5173](http://127.0.0.1:5173)，注册账号并在 **设置 → 模型** 中配置你的模型提供商。

> 如果 `DATABASE_URL` 尚未启动，本地 `pnpm dev` 会自动拉起 `rakazo-dev-postgres` 容器并执行迁移；也可以分别在 `apps/api` 与 `apps/web` 中单独启动。

### 2. 编译并配对本机 Go Daemon

```bash
cd daemon
go build -o ./bin/rakazo-daemon ./cmd/rakazo-daemon

# 绑定本机到 Rakazo 服务端（自动打开浏览器完成授权）
./bin/rakazo-daemon login http://127.0.0.1:5173

# 启动 Daemon（前台运行便于查看日志，去掉 --foreground 可后台运行）
./bin/rakazo-daemon start --foreground
```

连接成功后，打开 **设置 → 电脑**（`/app/board?settings=computer`）即可看到本机在线状态及探测到的 CLI 运行时，并在聊天页右侧 Bot 面板绑定运行时与工作目录。

### 3. 构建 Docker 云沙箱与 GUI 云电脑镜像

```bash
cd daemon
ARCH=$(uname -m | sed 's/aarch64/arm64/; s/x86_64/amd64/')
CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" go build -ldflags="-s -w" -o ./bin/rakazo-daemon-linux ./cmd/rakazo-daemon

# 命令行云沙箱镜像（Node 22 + OpenCode + rakazo-daemon）
docker build -f Dockerfile.sandbox -t rakazo-sandbox:latest .

# GUI 云电脑镜像（额外包含 Xvfb + Fluxbox + x11vnc + noVNC + Chromium）
docker build -f Dockerfile.sandbox-gui -t rakazo-sandbox-gui:latest .
```

随后在 **设置 → 电脑** 中选择 **Docker** 驱动，按需勾选 **GUI 云电脑** 或填入可选的 Git 仓库地址，点击「创建云沙箱 / 创建云电脑」即可。

### 云沙箱驱动配置说明

| 驱动 | 所需环境变量 | 说明 |
| --- | --- | --- |
| `docker` | 本机 Docker Engine / OrbStack | 默认驱动；开启 `--cap-drop=ALL`、`no-new-privileges`、CPU/内存/PID 限额及 `/workspace` 持久卷 |
| `kubernetes` | `KUBECONFIG` 或集群内 SA、`RAKAZO_K8S_NAMESPACE` | 自动创建隔离 Pod、PVC 与出口 `NetworkPolicy` |
| `e2b` | `E2B_API_KEY` | E2B Serverless 微虚拟机沙箱 |
| `daytona` | `DAYTONA_API_KEY` | Daytona 托管云端工作空间 |

---

## 云端控制面一键部署（Linux VPS 生产环境）

在任意装有 Docker Compose 的 Linux 服务器上，一行命令即可拉起完整云端控制面（**PostgreSQL + 自动迁移 + API + Worker + Web + Caddy 自动 HTTPS**）：

```bash
git clone https://github.com/go-hare/rakazo.git
cd rakazo
bash infra/compose/deploy-cloud.sh rakazo.yourdomain.com
```

脚本会自动基于 [`infra/compose/.env.cloud.example`](./infra/compose/.env.cloud.example) 生成 `.env.cloud` 与全部随机密钥、从源码构建生产镜像、执行数据库迁移，并启动 `postgres`、`api`、`worker`、`web` 和 `caddy`（自动签发 Let's Encrypt 证书并转发 WebSocket）。

部署完成后：
- 如需启用 Serverless / 集群云沙箱，在 `.env.cloud` 中填入 `E2B_API_KEY`、`DAYTONA_API_KEY` 或 Kubernetes 配置后重新运行 `deploy-cloud.sh` 即可。
- 任意本机电脑执行 `rakazo-daemon login https://rakazo.yourdomain.com && rakazo-daemon start` 即可接入云端控制面。
- 桌面端选 **Existing instance** 并填入 `https://rakazo.yourdomain.com`。

---

## 目录结构

```text
apps/
  api/        Hono + oRPC 控制面、Daemon WS 网关、模型代理、云沙箱驱动、GUI 鉴权代理
  web/        React 19 + Vite + Tailwind CSS 前端（对话、群聊、研发看板、电脑设置）
  worker/     后台任务工作进程（Graphile Worker）
  desktop/    Electron 桌面端
  mobile/     Expo iOS / Android 客户端
  www/        官网
daemon/       统一 Go Daemon（CLI、WebSocket 客户端、Agent Runner、Git Worktree 管理、沙箱 Dockerfile）
packages/
  contracts/  共享 Zod Schema 与 oRPC 契约（工单、看板、Bot、Daemon 等）
  db/         Prisma Schema、迁移脚本、行级安全（RLS）与持久化 Store
  adapters/   执行适配器、工单自动化、Daemon Hub、计费与集成
  ui-web/     共享 Web UI 基础组件
infra/        Docker Compose、Railway、Render 等部署编排
docs/         自托管、安全、备份与运维文档
```

---

## 开发与校验命令

```bash
# 前端 & 后端全量类型检查
(cd apps/web && ../../node_modules/.bin/tsc --noEmit)
(cd apps/api && ../../node_modules/.bin/tsc --noEmit)

# 代码检查与格式化（Biome）
pnpm lint

# TypeScript / React 单元测试（Vitest）
pnpm test

# Go Daemon 单元测试
(cd daemon && go test -count=1 ./internal/rakazo/... ./internal/processtree/... ./internal/selfexec/...)
```

---

## 技术栈

- **控制面**：TypeScript、Hono、oRPC、Better Auth、Graphile Worker
- **数据库**：PostgreSQL 16+（支持行级安全 RLS）、Prisma 7
- **执行面**：Go 1.26（`rakazo-daemon`）、WebSocket + ACP、Git Worktree
- **客户端**：React 19、Vite、Tailwind CSS、TanStack Query、Lingui（16 种语言）、Electron、Expo
- **沙箱与集成**：Docker、Kubernetes、E2B、Daytona、noVNC、MCP、OpenAPI、Composio、Pipedream Connect

---

## 文档与开源协议

- 更多自托管与运维文档见 [`docs/`](./docs/) 及[中文自托管文档](./docs/zh-CN/self-host.md)。
- 基于上游项目 [elie222/rakazo](https://github.com/elie222/rakazo) 演进，采用 [Apache License 2.0](./LICENSE) 开源协议。
