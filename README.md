# Rakazo

[English](./README.md) | [简体中文](./README.zh-CN.md)

**Self-hosted AI teammates & autonomous engineering workspace — powered by a Unified Go Daemon execution plane and an issue-driven Team Kanban Board.**

Run persistent AI teammates with their own memory, skills, routines, and computers across your local machine, Docker/Kubernetes/E2B/Daytona cloud sandboxes, and full GUI cloud desktops — with your own model keys and zero vendor lock-in.

---

## Architecture

Rakazo uses a single, unified execution architecture: **Control Plane (TypeScript / Hono / PostgreSQL) ↔ Unified Go Daemon (`rakazo-daemon`)**.

```mermaid
flowchart LR
  UI["Web / Desktop / Mobile\nChat · Group · Kanban Board · Settings"] --> API["API Control Plane\nHono · oRPC · Better Auth · Graphile Worker"]
  API --> DB[("PostgreSQL + Prisma\nTickets · Runs · DaemonMachine · DaemonCommand")]
  API --> MP["Stateless Model Proxy\nAES-256-GCM Signed Grants"]
  API <-->|"WebSocket + Durable Command Queue"| D1["Local Go Daemon\nmacOS / Linux"]
  API <-->|"WebSocket + Authenticated GUI Proxy"| D2["Cloud Sandbox / GUI Desktop\nDocker · Kubernetes · E2B · Daytona"]
  D1 --> R1["CLI Runtimes\nclaude · codex · opencode · antigravity"]
  D2 --> R2["Isolated Container\nopencode · /workspace · noVNC GUI"]
  MP -.->|"Zero-secret LLM Proxy"| D2
```

- **One execution protocol everywhere**: Local laptops, headless cloud sandboxes, and noVNC GUI cloud computers all run the exact same `rakazo-daemon` binary over WebSocket.
- **No legacy split execution planes**: Legacy `LocalComputerHost`, `UserDeviceHub`, and `CloudAgent` runtime paths have been retired in favor of the unified `DaemonMachine` model (`"server" | "daemon" | "unavailable"`).
- **Stateless zero-secret model proxy**: Cloud sandboxes receive short-lived, per-turn AES-256-GCM signed grants and call LLMs through `/api/daemon/model-proxy/*` instead of holding plaintext provider API keys.
- **Durable control queue**: Control actions (`probe`, `worktree_action`, `worktree_cleanup`) are persisted in `DaemonCommand` with lease & retry semantics rather than fire-and-forget socket pushes.

---

## Core Capabilities

### 1. Unified Go Daemon & Pluggable Cloud Sandboxes (`daemon/`)
- **Multi-runtime discovery**: Auto-detects and runs `claude`, `codex`, `opencode`, and `antigravity` CLI agents with session resume and grace-period WebSocket reconnect.
- **Pluggable cloud drivers**: Launch on-demand cloud sandboxes or full GUI cloud computers (Xvfb + Fluxbox + x11vnc + noVNC + Chromium) backed by **Docker**, **Kubernetes**, **E2B**, or **Daytona**.
- **Lossless upgrade & lifecycle**: Sleep/wake on demand, inspect live container logs, and one-click **Upgrade & Recreate** (`recreate`) to roll to a newer image while preserving the persistent `/workspace` volume.
- **Private or Team Space sharing**: Keep a `DaemonMachine` private to yourself or toggle **Space Sharing** (`spaceId`) so teammates in the same Space can dispatch runs, bind bots, view logs, and open the authenticated GUI desktop—while destructive operations (Remove, Recreate, Sharing toggle) remain Owner-only.

### 2. Team Kanban Board & Git Worktree Automation (`/app/board`)
- **Full engineering board**: Columns (`Backlog`, `Todo`, `In Progress`, `In Review`, `Done`, `Blocked`, `Cancelled`), column jump bar, hide-empty-columns toggle, custom labels/properties, quick actions, and dynamic ticket prefix (`RAK-x` auto-linked inside chat).
- **Chat-to-Issue & autonomous dispatch**: Create issues directly from chat threads (stored in first-class `Ticket.sourceThreadId`). Assigning a Bot automatically dispatches the run, streams execution activity, posts completion summaries back to the originating chat thread, and cascades parent-ticket aggregation.
- **Per-ticket Git Worktree isolation**: When a Bot's `cwd` is a Git repository, `rakazo-daemon` automatically isolates each ticket into its own worktree (`.rakazo-worktrees/<KEY>`), tracking branch/changed-file metadata in first-class `Ticket` columns (`worktreeBranch`, `worktreePath`, `worktreeMachineId`, `worktreeChangedFiles`, `worktreeSummary`).
- **Live Diff, Merge & Safe Cleanup**: Inspect full git diffs right inside the ticket detail view, merge into the base branch, or clean up worktrees with dirty-state confirmation.

### 3. Bot Fleet, Skills & Collaboration Suite
- **Multi-bot groups & MCP Team Bridge**: Put multiple Bots in a group chat with `@mention` routing and let CLI agents collaborate via built-in MCP team tools (`list_fleet`, `message_bot`, `handoff_to_bot`, `board_tickets`, `ticket_get`, `ticket_create`, `ticket_update`, `ticket_comment`).
- **Bot customization**: Role templates, System Instructions injection (including mid-session updates), per-Bot Skills syncing (`~/.claude/skills`), and scoped sidebar working indicators.
- **Full collaboration stack**: Persistent Memory, Routines, shareable live Pages/dashboards, Voice/Calls, Meetings, Email, Billing/Wallet, Messaging channels, and MCP / OpenAPI / Composio / Pipedream integrations.

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js** `24.15.0+` (24.x) or `26+` (Node 25.x is not supported)
- **pnpm** `12.x`
- **Go** `1.26+` (for building `rakazo-daemon`)
- **PostgreSQL 16+** & **Docker** (Docker Desktop / OrbStack / Docker Engine)

### 1. Clone, configure, and start Web + API

```bash
git clone https://github.com/go-hare/rakazo.git
cd rakazo
cp .env.example .env
pnpm install
pnpm db:generate
pnpm db:migrate
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173), create an account, and configure a model provider under **Settings → Models**.

> When `DATABASE_URL` is not already reachable, `pnpm dev` can automatically spin up a local `rakazo-dev-postgres` container and apply migrations. You can also run API (`apps/api`) and Web (`apps/web`) separately via `tsx src/index.ts` and `vite`.

### 2. Build & pair the local Go Daemon (`rakazo-daemon`)

```bash
cd daemon
go build -o ./bin/rakazo-daemon ./cmd/rakazo-daemon

# Pair this computer with your Rakazo server (opens browser OAuth/session approval)
./bin/rakazo-daemon login http://127.0.0.1:5173

# Start the daemon in foreground (or omit --foreground for background)
./bin/rakazo-daemon start --foreground
```

Once connected, open **Settings → Computers** (`/app/board?settings=computer`) to see your machine online with all discovered CLI runtimes (`claude`, `codex`, `opencode`, `antigravity`), bind them to Bots, or toggle **Space Sharing**.

### 3. Build Cloud Sandbox & GUI Cloud Computer images (Docker)

```bash
cd daemon
ARCH=$(uname -m | sed 's/aarch64/arm64/; s/x86_64/amd64/')
CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" go build -ldflags="-s -w" -o ./bin/rakazo-daemon-linux ./cmd/rakazo-daemon

# Headless CLI cloud sandbox (Node 22 + OpenCode + rakazo-daemon)
docker build -f Dockerfile.sandbox -t rakazo-sandbox:latest .

# Full GUI cloud computer (adds Xvfb + Fluxbox + x11vnc + noVNC + Chromium)
docker build -f Dockerfile.sandbox-gui -t rakazo-sandbox-gui:latest .
```

Then in **Settings → Computers**, select the **Docker** provider, optionally enable **GUI 云电脑** or enter a Git repo URL, and click **Create Cloud Sandbox / Computer**.

### Optional Cloud Sandbox Drivers

| Driver | Required Env Vars | Notes |
| --- | --- | --- |
| `docker` | Local Docker Engine / OrbStack | Default; hardened containers (`--cap-drop=ALL`, `no-new-privileges`, memory/CPU/PID limits) + persistent `/workspace` volumes |
| `kubernetes` | `KUBECONFIG` / in-cluster SA, `K8S_SANDBOX_NAMESPACE` | Provisions isolated Pods + PVCs + egress `NetworkPolicy` |
| `e2b` | `E2B_API_KEY` | Serverless microVM sandboxes via E2B |
| `daytona` | `DAYTONA_API_KEY` | Managed cloud workspaces via Daytona |

---

## Cloud Control Plane Deployment (Production Linux VPS)

Deploy the full production control plane (**PostgreSQL + Prisma Migrate + API + Worker + Web + Caddy automatic HTTPS**) on any Linux server with Docker Compose:

```bash
git clone https://github.com/go-hare/rakazo.git
cd rakazo
bash infra/compose/deploy-cloud.sh rakazo.yourdomain.com
```

`deploy-cloud.sh` creates `.env.cloud` from [`infra/compose/.env.cloud.example`](./infra/compose/.env.cloud.example), generates independent random secrets, builds the local production image, runs database migrations, and brings up `postgres`, `api`, `worker`, `web`, and `caddy` (automatic Let's Encrypt TLS + WebSocket proxy).

After deployment:
- Configure optional cloud sandbox keys (`E2B_API_KEY`, `DAYTONA_API_KEY`, or Kubernetes credentials) in `.env.cloud` and re-run `deploy-cloud.sh`.
- Pair any local laptop/workstation with `rakazo-daemon login https://rakazo.yourdomain.com && rakazo-daemon start`.
- Connect the desktop app via **Existing instance** → `https://rakazo.yourdomain.com`.

---

## Repository Layout

```text
apps/
  api/        Hono + oRPC control plane, daemon WS hub, run gateway, model proxy, cloud sandbox drivers
  web/        React 19 + Vite + Tailwind CSS app (Chat, Groups, Kanban Board, Settings)
  worker/     Background job worker (Graphile Worker)
  desktop/    Electron desktop client
  mobile/     Expo iOS / Android client
  www/        Public website
daemon/       Unified Go Daemon (CLI, WebSocket client, ACP/CLI runners, Git worktree manager, sandbox Dockerfiles)
packages/
  contracts/  Shared Zod schemas & oRPC contracts (Tickets, Boards, Bots, Daemon, etc.)
  db/         Prisma schema, migrations, RLS helpers, DaemonMachine & Board stores
  adapters/   Runtime adapters, ticket automation, daemon hub, billing, integrations
  ui-web/     Shared React UI primitives
infra/        Docker Compose, Railway, Render, and deployment manifests
docs/         Self-hosting, configuration, security, and operations guides
```

---

## Development & Verification

```bash
# Typecheck web & api
(cd apps/web && ../../node_modules/.bin/tsc --noEmit)
(cd apps/api && ../../node_modules/.bin/tsc --noEmit)

# Lint & formatting (Biome)
pnpm lint

# TypeScript / React unit & component tests (Vitest)
pnpm test

# Go Daemon tests
(cd daemon && go test -count=1 ./internal/rakazo/... ./internal/processtree/... ./internal/selfexec/...)
```

---

## Tech Stack

- **Control Plane**: TypeScript, Hono, oRPC, Better Auth, Graphile Worker
- **Database**: PostgreSQL 16+ with Row-Level Security, Prisma 7
- **Execution Plane**: Go 1.26 (`rakazo-daemon`), WebSocket + ACP, Git Worktree
- **Frontend & Clients**: React 19, Vite, Tailwind CSS, TanStack Query, Lingui (16 languages), Electron, Expo
- **Sandboxes & Integrations**: Docker, Kubernetes, E2B, Daytona, noVNC, MCP, OpenAPI, Composio, Pipedream Connect

---

## Documentation & License

- Self-hosting & operations guides live under [`docs/`](./docs/) (including [Chinese self-host docs](./docs/zh-CN/self-host.md)).
- Based on upstream [elie222/rakazo](https://github.com/elie222/rakazo) and licensed under the [Apache License 2.0](./LICENSE).
