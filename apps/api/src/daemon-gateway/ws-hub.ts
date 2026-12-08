import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { DaemonWebSocket as WebSocket, DaemonWebSocketServer as WebSocketServer } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { type AuthenticatedDaemonPrincipal, authenticateDaemonBearer } from "./auth.js";
import {
  TEAM_CAPABILITY_RPC_V1,
  TEAM_WS_EVENTS,
  type TeamHeartbeatAck,
  type TeamHeartbeatRequest,
  type TeamWsEnvelope,
  type TeamWsRPCRequest,
  type TeamWsRPCResponse,
} from "./types.js";

const PONG_WAIT_MS = 60_000;
const PING_PERIOD_MS = 54_000;
const MAX_IN_FLIGHT_RPC_PER_CLIENT = 8;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const SERVER_READ_LIMIT_BYTES = 64 * 1024;
const LEASE_DB_FLUSH_INTERVAL_MS = 30_000;

export interface TeamRuntimeLease {
  spaceId: string;
  status: string;
  lastDbFlushAt: number;
}

export interface TeamWsClientIdentity {
  principal: AuthenticatedDaemonPrincipal;
  runtimeIds: string[];
  spaceIds: string[];
  runtimeLeases: Map<string, TeamRuntimeLease>;
  clientVersion: string;
  capabilities: string;
}

export type TeamWsHeartbeatHandler = (
  identity: TeamWsClientIdentity,
  runtimeId: string,
  req: TeamHeartbeatRequest,
) => Promise<TeamHeartbeatAck | null>;

export type TeamWsRPCHandler = (
  identity: TeamWsClientIdentity,
  method: string,
  body: unknown,
  signal: AbortSignal,
) => Promise<{ status: number; body?: unknown; error?: string }>;

interface LiveWsClient {
  socket: WebSocket;
  identity: TeamWsClientIdentity;
  runtimes: Set<string>;
  spaces: Set<string>;
  abortController: AbortController;
  rpcInFlight: number;
  pongTimer: ReturnType<typeof setTimeout> | null;
  pingInterval: ReturnType<typeof setInterval> | null;
  closed: boolean;
}

export interface TeamDaemonWsHub {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  notifyTaskAvailable(runtimeId: string, taskId?: string): boolean;
  notifyTaskSupplementAvailable(runtimeId: string, taskId: string): boolean;
  notifyPendingWork(runtimeId: string, kind: string): boolean;
  notifyRuntimeProfilesChanged(spaceId: string, profileId?: string): boolean;
  notifyWorkspacesChanged(userId: string): boolean;
  notifyRuntimeGone(runtimeId: string): boolean;
  isRuntimeConnected(runtimeId: string): boolean;
  isMachineConnected(machineId: string): boolean;
  connectedRuntimeCount(runtimeId: string): number;
  close(): void;
}

function parseQueryRuntimeIds(urlStr: string): string[] {
  const u = new URL(urlStr, "http://daemon.local");
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string) => {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  };
  for (const v of u.searchParams.getAll("runtime_id")) add(v);
  for (const v of u.searchParams.getAll("runtime_ids")) add(v);
  return out;
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const body = JSON.stringify({ error: message });
  const statusText =
    status === 401
      ? "Unauthorized"
      : status === 404
        ? "Not Found"
        : status === 400
          ? "Bad Request"
          : "Internal Server Error";
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.end();
}

export function createTeamDaemonWsHub(deps: {
  prisma: PrismaClient;
  onHeartbeat: TeamWsHeartbeatHandler;
  onRpc: TeamWsRPCHandler;
}): TeamDaemonWsHub {
  const { prisma, onHeartbeat, onRpc } = deps;
  const wss = new WebSocketServer({ noServer: true, maxPayload: SERVER_READ_LIMIT_BYTES });
  const logger = getLogger();

  const clients = new Set<LiveWsClient>();
  const byRuntime = new Map<string, Set<LiveWsClient>>();
  const byMachine = new Map<string, Set<LiveWsClient>>();
  const bySpace = new Map<string, Set<LiveWsClient>>();
  const byUser = new Map<string, Set<LiveWsClient>>();

  const addIndex = (map: Map<string, Set<LiveWsClient>>, key: string, client: LiveWsClient) => {
    if (!key) return;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(client);
  };

  const removeIndex = (map: Map<string, Set<LiveWsClient>>, key: string, client: LiveWsClient) => {
    const set = map.get(key);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) map.delete(key);
  };

  const register = (c: LiveWsClient) => {
    clients.add(c);
    addIndex(byMachine, c.identity.principal.machineId, c);
    addIndex(byUser, c.identity.principal.userId, c);
    for (const rid of c.runtimes) addIndex(byRuntime, rid, c);
    for (const sid of c.spaces) addIndex(bySpace, sid, c);
  };

  const unregister = (c: LiveWsClient) => {
    if (c.closed && !clients.has(c)) return;
    c.closed = true;
    c.abortController.abort();
    if (c.pongTimer) {
      clearTimeout(c.pongTimer);
      c.pongTimer = null;
    }
    if (c.pingInterval) {
      clearInterval(c.pingInterval);
      c.pingInterval = null;
    }
    clients.delete(c);
    removeIndex(byMachine, c.identity.principal.machineId, c);
    removeIndex(byUser, c.identity.principal.userId, c);
    for (const rid of c.runtimes) removeIndex(byRuntime, rid, c);
    for (const sid of c.spaces) removeIndex(bySpace, sid, c);
  };

  const trySend = (c: LiveWsClient, frame: TeamWsEnvelope): boolean => {
    if (c.closed || c.socket.readyState !== WebSocket.OPEN) return false;
    if (c.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      logger.warn("team daemon ws slow client evicted", {
        machineId: c.identity.principal.machineId,
        bufferedAmount: c.socket.bufferedAmount,
      });
      unregister(c);
      c.socket.terminate();
      return false;
    }
    try {
      c.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  };

  const broadcastToSet = (set: Set<LiveWsClient> | undefined, frame: TeamWsEnvelope): boolean => {
    if (!set || set.size === 0) return false;
    let delivered = false;
    for (const c of [...set]) {
      if (trySend(c, frame)) delivered = true;
    }
    return delivered;
  };

  const attachClient = (ws: WebSocket, identity: TeamWsClientIdentity) => {
    const client: LiveWsClient = {
      socket: ws,
      identity,
      runtimes: new Set(identity.runtimeIds),
      spaces: new Set(identity.spaceIds),
      abortController: new AbortController(),
      rpcInFlight: 0,
      pongTimer: null,
      pingInterval: null,
      closed: false,
    };

    const resetLiveness = () => {
      if (client.pongTimer) clearTimeout(client.pongTimer);
      client.pongTimer = setTimeout(() => {
        if (client.closed) return;
        logger.debug("team daemon ws pong timeout", {
          machineId: identity.principal.machineId,
        });
        unregister(client);
        ws.terminate();
      }, PONG_WAIT_MS);
      client.pongTimer.unref?.();
    };

    register(client);
    resetLiveness();

    client.pingInterval = setInterval(() => {
      if (client.closed || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.ping();
      } catch {
        unregister(client);
        ws.terminate();
      }
    }, PING_PERIOD_MS);
    client.pingInterval.unref?.();

    ws.on("pong", resetLiveness);
    ws.on("ping", () => {
      resetLiveness();
      if (!client.closed && ws.readyState === WebSocket.OPEN) {
        try {
          ws.pong();
        } catch {
          // ignore
        }
      }
    });

    ws.on("message", (raw) => {
      resetLiveness();
      let msg: TeamWsEnvelope;
      try {
        const parsed = JSON.parse(String(raw));
        if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return;
        msg = parsed as TeamWsEnvelope;
      } catch {
        return;
      }

      if (msg.type === TEAM_WS_EVENTS.HEARTBEAT) {
        const payload =
          msg.payload && typeof msg.payload === "object"
            ? (msg.payload as TeamHeartbeatRequest)
            : null;
        if (!payload?.runtime_id || !client.runtimes.has(payload.runtime_id)) return;
        void onHeartbeat(client.identity, payload.runtime_id, payload)
          .then((ack) => {
            if (!ack || client.closed) return;
            trySend(client, {
              type: TEAM_WS_EVENTS.HEARTBEAT_ACK,
              payload: {
                ...ack,
                server_capabilities: ack.server_capabilities ?? [TEAM_CAPABILITY_RPC_V1],
              },
            });
          })
          .catch((err) => {
            logger.warn("team daemon ws heartbeat failed", {
              machineId: identity.principal.machineId,
              runtimeId: payload.runtime_id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (msg.type === TEAM_WS_EVENTS.RPC_REQUEST) {
        const req =
          msg.payload && typeof msg.payload === "object"
            ? (msg.payload as TeamWsRPCRequest)
            : null;
        if (!req?.request_id || !req.method) return;
        if (client.rpcInFlight >= MAX_IN_FLIGHT_RPC_PER_CLIENT) {
          const resp: TeamWsRPCResponse = {
            request_id: req.request_id,
            status: 429,
            error: "too many in-flight rpc requests",
          };
          trySend(client, { type: TEAM_WS_EVENTS.RPC_RESPONSE, payload: resp });
          return;
        }
        client.rpcInFlight += 1;
        const rpcAbort = new AbortController();
        const onConnAbort = () => rpcAbort.abort();
        client.abortController.signal.addEventListener("abort", onConnAbort, { once: true });
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
        if (typeof req.timeout_ms === "number" && req.timeout_ms > 0) {
          timeoutTimer = setTimeout(() => rpcAbort.abort(), req.timeout_ms);
          timeoutTimer.unref?.();
        }
        void onRpc(client.identity, req.method, req.body, rpcAbort.signal)
          .then((result) => {
            if (client.closed) return;
            const resp: TeamWsRPCResponse = {
              request_id: req.request_id,
              status: result.status,
              ...(result.body !== undefined ? { body: result.body } : {}),
              ...(result.error ? { error: result.error } : {}),
            };
            trySend(client, { type: TEAM_WS_EVENTS.RPC_RESPONSE, payload: resp });
          })
          .catch((err) => {
            if (client.closed) return;
            const resp: TeamWsRPCResponse = {
              request_id: req.request_id,
              status: 500,
              error: err instanceof Error ? err.message : String(err),
            };
            trySend(client, { type: TEAM_WS_EVENTS.RPC_RESPONSE, payload: resp });
          })
          .finally(() => {
            client.rpcInFlight = Math.max(0, client.rpcInFlight - 1);
            if (timeoutTimer) clearTimeout(timeoutTimer);
            client.abortController.signal.removeEventListener("abort", onConnAbort);
          });
      }
    });

    ws.on("close", () => unregister(client));
    ws.on("error", (err) => {
      logger.debug("team daemon ws error", {
        machineId: identity.principal.machineId,
        error: err.message,
      });
      unregister(client);
    });
  };

  return {
    handleUpgrade(req, socket, head) {
      const path = new URL(req.url ?? "/", "http://daemon.local").pathname;
      if (path !== "/api/daemon/ws") return false;
      void (async () => {
        const principal = await authenticateDaemonBearer(prisma, req.headers.authorization);
        if (!principal) {
          rejectUpgrade(socket, 401, "unauthorized");
          return;
        }
        const runtimeIds = parseQueryRuntimeIds(req.url ?? "/");
        const runtimeLeases = new Map<string, TeamRuntimeLease>();
        const spaceIdSet = new Set<string>();

        if (runtimeIds.length > 0) {
          const rows = await runAsSystem("authorize team daemon ws runtimes", () =>
            prisma.daemonRuntime.findMany({
              where: {
                id: { in: runtimeIds },
                userId: principal.userId,
                machine: { revokedAt: null },
              },
              select: {
                id: true,
                spaceId: true,
                status: true,
                lastSeenAt: true,
              },
            }),
          );
          const byId = new Map(rows.map((r) => [r.id, r]));
          for (const rid of runtimeIds) {
            const row = byId.get(rid);
            if (!row) {
              rejectUpgrade(socket, 404, "runtime not found");
              return;
            }
            spaceIdSet.add(row.spaceId);
            runtimeLeases.set(rid, {
              spaceId: row.spaceId,
              status: row.status,
              lastDbFlushAt: row.lastSeenAt ? row.lastSeenAt.getTime() : 0,
            });
          }
        }

        const identity: TeamWsClientIdentity = {
          principal,
          runtimeIds,
          spaceIds: [...spaceIdSet],
          runtimeLeases,
          clientVersion: String(req.headers["x-client-version"] ?? ""),
          capabilities: String(req.headers["x-client-capabilities"] ?? ""),
        };

        wss.handleUpgrade(req, socket, head, (ws) => attachClient(ws, identity));
      })().catch((err) => {
        logger.error("team daemon ws upgrade failed", err);
        rejectUpgrade(socket, 500, "internal error");
      });
      return true;
    },

    notifyTaskAvailable(runtimeId, taskId) {
      return broadcastToSet(byRuntime.get(runtimeId), {
        type: TEAM_WS_EVENTS.TASK_AVAILABLE,
        payload: {
          runtime_id: runtimeId,
          ...(taskId ? { task_id: taskId } : {}),
        },
      });
    },

    notifyTaskSupplementAvailable(runtimeId, taskId) {
      return broadcastToSet(byRuntime.get(runtimeId), {
        type: TEAM_WS_EVENTS.TASK_SUPPLEMENT_AVAILABLE,
        payload: {
          runtime_id: runtimeId,
          task_id: taskId,
        },
      });
    },

    notifyPendingWork(runtimeId, kind) {
      return broadcastToSet(byRuntime.get(runtimeId), {
        type: TEAM_WS_EVENTS.PENDING_WORK,
        payload: {
          runtime_id: runtimeId,
          kind,
        },
      });
    },

    notifyRuntimeProfilesChanged(spaceId, profileId) {
      return broadcastToSet(bySpace.get(spaceId), {
        type: TEAM_WS_EVENTS.RUNTIME_PROFILES_CHANGED,
        payload: {
          workspace_id: spaceId,
          ...(profileId ? { runtime_profile_id: profileId } : {}),
        },
      });
    },

    notifyWorkspacesChanged(userId) {
      return broadcastToSet(byUser.get(userId), {
        type: TEAM_WS_EVENTS.WORKSPACES_CHANGED,
        payload: {},
      });
    },

    notifyRuntimeGone(runtimeId) {
      const set = byRuntime.get(runtimeId);
      if (!set || set.size === 0) return false;
      const targets = [...set];
      byRuntime.delete(runtimeId);
      let delivered = false;
      for (const c of targets) {
        c.runtimes.delete(runtimeId);
        if (
          trySend(c, {
            type: TEAM_WS_EVENTS.HEARTBEAT_ACK,
            payload: {
              runtime_id: runtimeId,
              status: "runtime_gone",
              runtime_gone: true,
            },
          })
        ) {
          delivered = true;
        }
      }
      return delivered;
    },

    isRuntimeConnected(runtimeId) {
      return (byRuntime.get(runtimeId)?.size ?? 0) > 0;
    },

    isMachineConnected(machineId) {
      return (byMachine.get(machineId)?.size ?? 0) > 0;
    },

    connectedRuntimeCount(runtimeId) {
      return byRuntime.get(runtimeId)?.size ?? 0;
    },

    close() {
      for (const c of [...clients]) {
        unregister(c);
        c.socket.close();
      }
      wss.close();
    },
  };
}

export function shouldFlushRuntimeLeaseDb(lease: TeamRuntimeLease | undefined, nowMs: number): boolean {
  if (!lease) return true;
  if (lease.status !== "online") return true;
  return nowMs - lease.lastDbFlushAt >= LEASE_DB_FLUSH_INTERVAL_MS;
}
