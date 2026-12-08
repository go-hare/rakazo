import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  createDaemonMachineStore,
  expireLiveDaemonAsks,
  expireOverdueLiveDaemonAsks,
  runAsSystem,
  RunHistoryWriteError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RawData } from "ws";
import WebSocket, { WebSocketServer } from "ws";

export { WebSocket as DaemonWebSocket, WebSocketServer as DaemonWebSocketServer };

const LEASE_MS = 30_000;
const SCAN_MS = 1_000;
const DISCONNECT_GRACE_MS = 60_000;

export const SUPPORTED_DAEMON_AGENTS = [
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "copilot",
  "hermes",
  "pi",
  "omp",
  "kimi",
  "kiro",
  "codebuddy",
  "codearts",
  "deveco",
  "openclaw",
  "reasonix",
  "dsh",
  "antigravity",
  "qoder",
  "qoderclicn",
  "traecli",
  "qwen",
  "qwenpaw",
  "droid",
  "amp",
  "mcode",
  "muse",
  "dim",
  "devin",
  "zeroclaw",
  "museapp",
  "zcode",
] as const;

export type DaemonAgentId = (typeof SUPPORTED_DAEMON_AGENTS)[number];

const SUPPORTED_DAEMON_AGENT_SET: ReadonlySet<string> = new Set(SUPPORTED_DAEMON_AGENTS);

export function isSupportedDaemonAgent(value: unknown): value is DaemonAgentId {
  return typeof value === "string" && SUPPORTED_DAEMON_AGENT_SET.has(value);
}

export interface DaemonMachineAgent {
  id: string;
  command?: string;
  version?: string;
  model?: string;
}

export interface MachineTurn {
  botId: string;
  threadId: string;
  turnId: string;
  text: string;
  cwd: string;
  agent: string;
  permission: string;
  model?: string;
  effort?: string;
  system?: string;
  volatile?: string;
  mcp?: Record<string, unknown>;
  images?: Array<{ mime: string; data: string }>;
}

type Store = ReturnType<typeof createDaemonMachineStore>;
type RecordOfMachine = { id: string; userId: string; name: string; kind?: string };
type Turn = {
  threadId: string;
  text: string;
  done: boolean;
  ok: boolean;
  error?: string;
  runId?: string;
  attemptId?: string;
  fence?: number;
  spaceId?: string;
  botId?: string;
};
type LiveMachine = {
  socket: WebSocket;
  connectionId: string;
  turns: Map<string, Turn>;
  agents: DaemonMachineAgent[];
  cwd?: string;
};
type DisconnectedGrace = {
  connectionId: string;
  turns: Map<string, Turn>;
  timer: ReturnType<typeof setTimeout>;
  release: () => Promise<void>;
};

export interface WorktreeActionResult {
  requestId: string;
  action: "diff" | "merge";
  ok: boolean;
  error?: string;
  status?: string;
  diff?: string;
  targetBranch?: string;
  commitSha?: string;
  cleanedUp?: boolean;
}

export interface MachineHub {
  store: Store;
  loginPage(callback: string, name: string): string;
  issue(name: string, userId: string, sessionId?: string): ReturnType<Store["issue"]>;
  isOnline(machineId: string): boolean;
  list(userId: string): Promise<
    Array<{
      id: string;
      name: string;
      kind: "local" | "cloud";
      spaceId?: string | null;
      shared?: boolean;
      isOwner?: boolean;
      sandboxProvider?: string | null;
      guiEnabled?: boolean;
      guiUrl?: string | null;
      status: "running" | "starting" | "sleeping" | "error";
      online: boolean;
      cwd: string;
      agents?: DaemonMachineAgent[];
    }>
  >;
  pin(
    botId: string,
    machineId: string,
    cwd: string,
    agent: string | undefined,
    userId: string,
    permission?: string,
    useRakazoModel?: boolean | null,
  ): Promise<boolean>;
  unpin(botId: string, userId: string): Promise<boolean>;
  pinned(botId: string): ReturnType<Store["pinned"]>;
  assignments(userId: string): Promise<
    Record<
      string,
      {
        machineId: string;
        cwd: string;
        agent?: string;
        permission?: string;
        useRakazoModel?: boolean | null;
      }
    >
  >;
  online(machineId: string): Promise<boolean>;
  push(machineId: string, frame: Record<string, unknown>): boolean;
  enqueueControl(
    machineId: string,
    spaceId: string,
    type: "probe" | "worktree_cleanup" | "worktree_action",
    payload: Record<string, unknown>,
    ttlMs?: number,
  ): Promise<boolean>;
  requestWorktreeAction(
    machineId: string,
    spaceId: string,
    payload: {
      action: "diff" | "merge";
      path?: string;
      branch?: string;
      ticketRef?: string;
      commitMessage?: string;
      cleanupAfterMerge?: boolean;
    },
    timeoutMs?: number,
  ): Promise<WorktreeActionResult>;
  send(machineId: string, spaceId: string, turn: MachineTurn): Promise<void>;
  cancel(machineId: string, threadId: string, turnId: string): Promise<boolean>;
  text(turnId: string): Turn | null;
  accept(req: IncomingMessage, socket: Socket, head: Buffer): void;
}

export function createMachines(
  prisma: PrismaClient,
  onFrame: (frame: Record<string, unknown>) => Promise<void>,
  onFailedTurn: (machineId: string, turnId: string) => Promise<void>,
): MachineHub {
  const store = createDaemonMachineStore(prisma);
  const live = new Map<string, LiveMachine>();
  const gracefulDisconnects = new Map<string, DisconnectedGrace>();
  const server = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const report = (error: unknown) => getLogger().error("daemon machine", error);
  const failing = new Map<string, Map<string, Promise<void>>>();
  const worktreeActionWaiters = new Map<
    string,
    { resolve: (res: WorktreeActionResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const failTurns = async (machineId: string, turns: string[]) => {
    await Promise.all(
      turns.map((turnId) => {
        let machineTurns = failing.get(machineId);
        if (!machineTurns) {
          machineTurns = new Map();
          failing.set(machineId, machineTurns);
        }
        const existing = machineTurns.get(turnId);
        if (existing) return existing;
        const pending = (async () => {
          await expireLiveDaemonAsks(prisma, { machineId, turnIds: [turnId] });
          try {
            await onFailedTurn(machineId, turnId);
          } catch (error) {
            if (error instanceof RunHistoryWriteError) {
              getLogger().debug("daemon failed turn already settled or lease stale", {
                machineId,
                turnId,
              });
            } else {
              throw error;
            }
          }
          await store.settleFailedTurn(machineId, turnId);
        })()
          .catch(report)
          .finally(() => {
            machineTurns.delete(turnId);
            if (!machineTurns.size) failing.delete(machineId);
          });
        machineTurns.set(turnId, pending);
        return pending;
      }),
    );
  };
  const releasing = new Set<string>();
  const readingTurns = new Set<string>();
  const recovery = setInterval(() => {
    void store
      .expiredConnections()
      .then((connections) => {
        for (const { id, connectionId } of connections) {
          if (releasing.has(id)) continue;
          releasing.add(id);
          void store
            .releaseConnection(id, connectionId, true)
            .catch(report)
            .finally(() => {
              releasing.delete(id);
            });
        }
      })
      .catch(report);
    void expireOverdueLiveDaemonAsks(prisma).catch(report);
    void store
      .machinesWithFailedTurns()
      .then((machines) => {
        for (const { machineId } of machines) {
          if (readingTurns.has(machineId)) continue;
          readingTurns.add(machineId);
          void store
            .failedTurns(machineId)
            .then((turns) => {
              void failTurns(machineId, turns);
            })
            .catch(report)
            .finally(() => {
              readingTurns.delete(machineId);
            });
        }
      })
      .catch(report);
  }, 5_000);
  recovery.unref();

  const connected = (client: WebSocket, record: RecordOfMachine) => {
    const connectionId = randomUUID();
    let active = false;
    let closed = false;
    let busy = false;
    let lastRenew = 0;
    let sequence = Promise.resolve();
    const turns = new Map<string, Turn>();
    const awaitingAck = new Map<string, number>();
    const helloTimeout = setTimeout(() => client.terminate(), 10_000);
    helloTimeout.unref();
    const releaseNow = () =>
      runAsSystem("release a daemon connection and recover its turns", async () => {
        if (!active) return;
        active = false;
        if (live.get(record.id)?.connectionId === connectionId) live.delete(record.id);
        await failTurns(record.id, await store.releaseConnection(record.id, connectionId));
      });
    const scheduleReleaseOrGrace = () =>
      runAsSystem("hold or release a disconnected daemon connection", async () => {
        if (!active) return;
        if (live.get(record.id)?.connectionId === connectionId) live.delete(record.id);
        const liveTurnEntries = [...turns.entries()].filter(([, t]) => !t.done);
        if (!liveTurnEntries.length) {
          await releaseNow();
          return;
        }
        const held =
          typeof store.holdConnectionForGrace === "function"
            ? await store.holdConnectionForGrace(record.id, connectionId, DISCONNECT_GRACE_MS)
            : false;
        if (!held) {
          await releaseNow();
          return;
        }
        const preserved = new Map<string, Turn>(liveTurnEntries);
        const graceTimer = setTimeout(() => {
          const current = gracefulDisconnects.get(record.id);
          if (current?.connectionId !== connectionId) return;
          gracefulDisconnects.delete(record.id);
          void releaseNow().catch(report);
        }, DISCONNECT_GRACE_MS);
        graceTimer.unref();
        gracefulDisconnects.set(record.id, {
          connectionId,
          turns: preserved,
          timer: graceTimer,
          release: releaseNow,
        });
      });
    const pump = () =>
      runAsSystem("dispatch commands to an authenticated daemon", async () => {
        if (!active || closed || busy) return;
        busy = true;
        try {
          if ([...awaitingAck.values()].some((sentAt) => Date.now() - sentAt > 15_000)) {
            client.terminate();
            return;
          }
          if (Date.now() - lastRenew >= LEASE_MS / 3) {
            if (!(await store.renewConnection(record.id, connectionId, LEASE_MS))) {
              client.terminate();
              return;
            }
            lastRenew = Date.now();
            client.send(JSON.stringify({ type: "lease_heartbeat" }));
          }
          while (active && !closed && client.readyState === 1) {
            const command = await store.claimNext(record.id, connectionId);
            if (!command) break;
            const payload = command.payload;
            if (!payload || typeof payload !== "object" || Array.isArray(payload))
              throw new Error("Invalid daemon command payload");
            if (command.type === "turn") {
              const run = await prisma.run.findFirst({
                where: {
                  deviceId: record.id,
                  deviceTurnId: command.turnId,
                  threadId: command.threadId,
                  status: "running",
                },
                select: {
                  id: true,
                  spaceId: true,
                  botId: true,
                  leaseFence: true,
                  attempts: {
                    where: { status: "running" },
                    select: { id: true, fence: true },
                    take: 1,
                  },
                },
              });
              const attempt =
                run?.attempts.find((item) => item.fence === run.leaseFence) ?? run?.attempts[0];
              if (!run || !attempt) {
                await store.reject(record.id, connectionId, command.id);
                continue;
              }
              turns.set(command.turnId, {
                threadId: command.threadId,
                text: "",
                done: false,
                ok: true,
                runId: run.id,
                attemptId: attempt.id,
                fence: attempt.fence,
                spaceId: run.spaceId,
                botId: run.botId,
              });
            }
            awaitingAck.set(command.id, Date.now());
            client.send(JSON.stringify({ ...payload, type: command.type, commandId: command.id }));
          }
        } catch (error) {
          report(error);
          client.terminate();
        } finally {
          busy = false;
        }
      });
    const timer = setInterval(() => void pump(), SCAN_MS);
    timer.unref();
    client.on("message", (raw) => {
      sequence = sequence
        .then(() =>
          runAsSystem("process an authenticated daemon frame", async () => {
            if (closed) return;
            const frame = parse(String(raw));
            if (!frame) return;
            if (!active) {
              if (
                frame.type !== "hello" ||
                typeof frame.protocolVersion !== "number" ||
                frame.protocolVersion < 2 ||
                typeof frame.name !== "string" ||
                !frame.name
              ) {
                client.terminate();
                return;
              }
              const reportedAgents = parseReportedAgents(frame.agents);
              const reportedActiveTurnIds = parseStringList(frame.activeTurnIds);
              const pendingGrace = gracefulDisconnects.get(record.id);
              let oldTurns: string[] | null;
              if (pendingGrace && typeof store.reattachConnection === "function") {
                clearTimeout(pendingGrace.timer);
                gracefulDisconnects.delete(record.id);
                const keepTurnIds = reportedActiveTurnIds.filter((id) =>
                  pendingGrace.turns.has(id),
                );
                oldTurns = await store.reattachConnection(
                  record.id,
                  pendingGrace.connectionId,
                  connectionId,
                  LEASE_MS,
                  keepTurnIds,
                );
                if (oldTurns !== null && !closed) {
                  for (const id of keepTurnIds) {
                    const preserved = pendingGrace.turns.get(id);
                    if (preserved) turns.set(id, preserved);
                  }
                }
              } else {
                oldTurns = await store.acquireConnection(record.id, connectionId, LEASE_MS);
              }
              if (oldTurns === null || closed) {
                client.terminate();
                if (oldTurns !== null) await store.releaseConnection(record.id, connectionId);
                return;
              }
              clearTimeout(helloTimeout);
              active = true;
              lastRenew = Date.now();
              client.send(JSON.stringify({ type: "lease_heartbeat" }));
              const reportedCwd = typeof frame.cwd === "string" ? frame.cwd.trim() : "";
              live.set(record.id, {
                socket: client,
                connectionId,
                turns,
                agents: reportedAgents,
                ...(reportedCwd ? { cwd: reportedCwd } : {}),
              });
              if (record.kind === "cloud" && typeof store.updateCloudMachine === "function") {
                await store
                  .updateCloudMachine(record.id, { status: "running", lastActiveAt: new Date() })
                  .catch(() => undefined);
              }
              await failTurns(record.id, oldTurns);
              await pump();
              return;
            }
            if (!(await store.renewConnection(record.id, connectionId, LEASE_MS))) {
              client.terminate();
              return;
            }
            lastRenew = Date.now();
            client.send(JSON.stringify({ type: "lease_heartbeat" }));
            if (frame.type === "agents") {
              const current = live.get(record.id);
              if (current && current.connectionId === connectionId) {
                current.agents = parseReportedAgents(frame.agents);
              }
              return;
            }
            if (frame.type === "worktree_action_result" && typeof frame.requestId === "string") {
              const waiter = worktreeActionWaiters.get(frame.requestId);
              if (waiter) {
                clearTimeout(waiter.timer);
                worktreeActionWaiters.delete(frame.requestId);
                waiter.resolve({
                  requestId: frame.requestId,
                  action: frame.action === "merge" ? "merge" : "diff",
                  ok: Boolean(frame.ok),
                  ...(typeof frame.error === "string" ? { error: frame.error } : {}),
                  ...(typeof frame.status === "string" ? { status: frame.status } : {}),
                  ...(typeof frame.diff === "string" ? { diff: frame.diff } : {}),
                  ...(typeof frame.targetBranch === "string"
                    ? { targetBranch: frame.targetBranch }
                    : {}),
                  ...(typeof frame.commitSha === "string" ? { commitSha: frame.commitSha } : {}),
                  ...(typeof frame.cleanedUp === "boolean" ? { cleanedUp: frame.cleanedUp } : {}),
                });
              }
              return;
            }
            if (frame.type === "command_ack" || frame.type === "command_rejected") {
              if (typeof frame.commandId !== "string" || !awaitingAck.has(frame.commandId)) return;
              awaitingAck.delete(frame.commandId);
              const status = frame.type === "command_ack" ? "acknowledged" : "rejected";
              if (status === "acknowledged")
                await store.ack(record.id, connectionId, frame.commandId);
              else await store.reject(record.id, connectionId, frame.commandId);
              return;
            }
            const turnId = typeof frame.turnId === "string" ? frame.turnId : "";
            const turn = turns.get(turnId);
            if (!turn || turn.done || frame.threadId !== turn.threadId) {
              // Idempotently acknowledge replayed done frames for already-settled turns
              // so the daemon clears its durable outbox.
              if (frame.type === "done" && turnId && client.readyState === 1) {
                client.send(JSON.stringify({ type: "done_ack", turnId }));
              }
              return;
            }
            if (frame.type === "delta" && typeof frame.text === "string") turn.text += frame.text;
            if (frame.type === "done") {
              turn.done = true;
              turn.ok = frame.ok !== false;
              if (typeof frame.error === "string") turn.error = frame.error;
            }
            await onFrame({
              ...frame,
              machineId: record.id,
              connectionId,
              runId: turn.runId,
              attemptId: turn.attemptId,
              leaseFence: turn.fence,
              spaceId: turn.spaceId,
              botId: turn.botId,
            });
            if (frame.type === "done") {
              await store.finishTurn(record.id, connectionId, turnId);
              turns.delete(turnId);
              if (client.readyState === 1) {
                client.send(JSON.stringify({ type: "done_ack", turnId }));
              }
            }
          }),
        )
        .catch((error) => {
          report(error);
          client.terminate();
        });
    });
    client.on("close", () => {
      closed = true;
      clearTimeout(helloTimeout);
      clearInterval(timer);
      void sequence.then(scheduleReleaseOrGrace).catch(report);
    });
    client.on("error", report);
  };

  return {
    store,
    loginPage(callback, name) {
      const safeName = name.replace(/[<>"&]/g, "");
      return `<!doctype html><meta charset="utf-8"><title>连接这台电脑</title>
<body style="font-family:sans-serif;max-width:32rem;margin:4rem auto">
<h1>把「${safeName}」连到这个账号</h1><button id="connect">连接</button>
<script>document.getElementById("connect").onclick = async () => {
const response = await fetch("/daemon/login", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({callback:${scriptString(callback)},name:${scriptString(name)}})});
const result = await response.json(); if (result.callback) location.href = result.callback; else document.body.append(result.error || "连接失败");};</script>`;
    },
    issue: (name, userId, sessionId) => store.issue(userId, name, sessionId),
    isOnline(machineId: string) {
      const client = live.get(machineId);
      return Boolean(client && client.socket.readyState === client.socket.OPEN);
    },
    async list(userId) {
      const [machines, pins] = await Promise.all([store.list(userId), store.assignments(userId)]);
      return machines.map((machine) => {
        const entry = live.get(machine.id);
        const agents = entry?.agents;
        const online = !!machine.leaseExpiresAt && machine.leaseExpiresAt.getTime() > Date.now();
        const kind: "local" | "cloud" = machine.kind === "cloud" ? "cloud" : "local";
        const rawStatus = machine.status;
        const status: "running" | "starting" | "sleeping" | "error" =
          online
            ? "running"
            : rawStatus === "starting" || rawStatus === "sleeping" || rawStatus === "error"
              ? rawStatus
              : "sleeping";
        const proxiedGuiUrl =
          online && machine.guiEnabled && machine.guiUrl
            ? `/api/machines/${encodeURIComponent(machine.id)}/gui/vnc.html?autoconnect=true&resize=scale&path=api/machines/${encodeURIComponent(machine.id)}/gui/websockify`
            : null;
        const machineSpaceId =
          "spaceId" in machine && typeof machine.spaceId === "string" ? machine.spaceId : null;
        const ownerId =
          "userId" in machine && typeof machine.userId === "string" ? machine.userId : userId;
        return {
          id: machine.id,
          name: machine.name,
          kind,
          spaceId: machineSpaceId,
          shared: Boolean(machineSpaceId),
          isOwner: ownerId === userId,
          sandboxProvider: machine.sandboxProvider ?? null,
          guiEnabled: Boolean(machine.guiEnabled),
          guiUrl: proxiedGuiUrl,
          status,
          online,
          cwd:
            pins.find((pin) => pin.machineId === machine.id)?.cwd ||
            entry?.cwd ||
            machine.defaultCwd ||
            "",
          ...(agents?.length ? { agents } : {}),
        };
      });
    },
    pin: (
      botId: string,
      machineId: string,
      cwd: string,
      agent: string | undefined,
      userId: string,
      permission?: string,
      useRakazoModel?: boolean | null,
    ) =>
      useRakazoModel === undefined
        ? store.pin(userId, botId, machineId, cwd, agent, permission)
        : store.pin(userId, botId, machineId, cwd, agent, permission, useRakazoModel),
    unpin: (botId, userId) => store.unpin(userId, botId),
    pinned: (botId) => store.pinned(botId),
    async assignments(userId) {
      return Object.fromEntries(
        (await store.assignments(userId)).map(
          ({ botId, machineId, cwd, agent, permission, useRakazoModel }) => [
            botId,
            {
              machineId,
              cwd,
              ...(agent ? { agent } : {}),
              ...(permission ? { permission } : {}),
              ...(useRakazoModel !== undefined ? { useRakazoModel } : {}),
            },
          ],
        ),
      );
    },
    async online(machineId) {
      const machine = await prisma.daemonMachine.findUnique({
        where: { id: machineId },
        select: { leaseExpiresAt: true },
      });
      return !!machine?.leaseExpiresAt && machine.leaseExpiresAt.getTime() > Date.now();
    },
    push(machineId, frame) {
      const client = live.get(machineId);
      if (!client || client.socket.readyState !== client.socket.OPEN) return false;
      client.socket.send(JSON.stringify(frame));
      return true;
    },
    async enqueueControl(machineId, spaceId, type, payload, ttlMs = 60_000) {
      try {
        await store.enqueue({
          machineId,
          spaceId,
          threadId: "__control__",
          turnId: randomUUID(),
          type,
          payload: payload as Prisma.InputJsonValue,
          expiresAt: new Date(Date.now() + ttlMs),
        });
        return true;
      } catch {
        // Fallback to best-effort direct push if store encryption/enqueue is unavailable in tests.
        const client = live.get(machineId);
        if (!client || client.socket.readyState !== client.socket.OPEN) return false;
        client.socket.send(JSON.stringify({ ...payload, type }));
        return true;
      }
    },
    async requestWorktreeAction(machineId, spaceId, payload, timeoutMs = 15_000) {
      const requestId = randomUUID();
      const promise = new Promise<WorktreeActionResult>((resolve) => {
        const timer = setTimeout(() => {
          worktreeActionWaiters.delete(requestId);
          resolve({
            requestId,
            action: payload.action,
            ok: false,
            error: "等待 Daemon 响应超时（请确认对应机器在线）",
          });
        }, timeoutMs);
        timer.unref?.();
        worktreeActionWaiters.set(requestId, { resolve, timer });
      });

      const frame = { ...payload, requestId, type: "worktree_action" };
      const client = live.get(machineId);
      let dispatched = false;
      if (client && client.socket.readyState === client.socket.OPEN) {
        client.socket.send(JSON.stringify(frame));
        dispatched = true;
      } else {
        try {
          await store.enqueue({
            machineId,
            spaceId,
            threadId: "__control__",
            turnId: requestId,
            type: "worktree_action",
            payload: { ...payload, requestId } as Prisma.InputJsonValue,
            expiresAt: new Date(Date.now() + timeoutMs),
          });
          dispatched = true;
        } catch {
          dispatched = false;
        }
      }
      if (!dispatched) {
        const waiter = worktreeActionWaiters.get(requestId);
        if (waiter) {
          clearTimeout(waiter.timer);
          worktreeActionWaiters.delete(requestId);
        }
        return {
          requestId,
          action: payload.action,
          ok: false,
          error: "目标机器当前离线，无法执行 Worktree 操作",
        };
      }
      return promise;
    },
    async send(machineId, spaceId, turn) {
      await store.enqueue({
        machineId,
        spaceId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        type: "turn",
        payload: turn as unknown as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + 30_000),
      });
    },
    async cancel(machineId, threadId, turnId) {
      const run = await prisma.run.findFirst({
        where: { deviceId: machineId, deviceTurnId: turnId, threadId },
        select: { spaceId: true },
      });
      if (!run) return false;
      await store.enqueue({
        machineId,
        spaceId: run.spaceId,
        threadId,
        turnId,
        type: "cancel",
        payload: { threadId, turnId },
        expiresAt: new Date(Date.now() + 30_000),
      });
      return true;
    },
    text(turnId) {
      for (const current of live.values()) {
        const turn = current.turns.get(turnId);
        if (turn) return turn;
      }
      return null;
    },
    accept(req, clientSocket, head) {
      void (async () => {
        const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization ?? "")?.[1];
        const record = token ? await store.authenticate(token) : null;
        if (!record || typeof req.headers["sec-websocket-key"] !== "string") {
          clientSocket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          clientSocket.end();
          return;
        }
        server.handleUpgrade(req, clientSocket, head, (client) => connected(client, record));
      })().catch((error) => {
        report(error);
        clientSocket.destroy();
      });
    },
  };
}

function scriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}
function parse(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseReportedAgents(value: unknown): DaemonMachineAgent[] {
  if (!Array.isArray(value)) return [];
  const agents: DaemonMachineAgent[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (agents.length >= 64) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (!isSupportedDaemonAgent(record.id) || seen.has(record.id)) continue;
    seen.add(record.id);
    agents.push({
      id: record.id,
      ...(typeof record.command === "string" && record.command ? { command: record.command } : {}),
      ...(typeof record.version === "string" && record.version ? { version: record.version } : {}),
      ...(typeof record.model === "string" && record.model ? { model: record.model } : {}),
    });
  }
  return agents;
}

function parseStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .slice(0, 256);
}

const cloudGuiWss = new WebSocketServer({ noServer: true });

export function bridgeCloudGuiWebSocket(input: {
  request: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  upstreamWsUrl: string;
  machineId: string;
}): void {
  const requestedProtocols = input.request.headers["sec-websocket-protocol"]
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  cloudGuiWss.handleUpgrade(input.request, input.socket, input.head, (clientWs) => {
    const upstreamWs = requestedProtocols?.length
      ? new WebSocket(input.upstreamWsUrl, requestedProtocols)
      : new WebSocket(input.upstreamWsUrl);

    const pendingToUpstream: Array<{ data: RawData; isBinary: boolean }> = [];

    upstreamWs.on("open", () => {
      while (pendingToUpstream.length > 0) {
        const msg = pendingToUpstream.shift()!;
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(msg.data, { binary: msg.isBinary });
        }
      }
    });

    clientWs.on("message", (data, isBinary) => {
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary });
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        pendingToUpstream.push({ data, isBinary });
      }
    });

    upstreamWs.on("message", (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary });
      }
    });

    const closeBoth = () => {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
      if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
        upstreamWs.close();
      }
    };

    clientWs.on("close", closeBoth);
    upstreamWs.on("close", closeBoth);
    clientWs.on("error", closeBoth);
    upstreamWs.on("error", (err) => {
      getLogger().warn("cloud gui ws upstream error", { machineId: input.machineId, err });
      closeBoth();
    });
  });
}
