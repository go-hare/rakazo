import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

export function hashDaemonToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function extractBearerToken(authorizationHeader: string | undefined | null): string | null {
  if (!authorizationHeader) return null;
  const trimmed = authorizationHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const token = trimmed.slice(7).trim();
  return token || null;
}

export interface AuthenticatedDaemonPrincipal {
  machineId: string;
  userId: string;
  daemonId: string | null;
  spaceId: string | null;
  name: string;
  kind: string;
  tokenHash: string;
  userName?: string | null;
  userEmail?: string | null;
}

export interface AuthenticatedTaskPrincipal {
  runId: string;
  spaceId: string;
  botId: string;
  threadId: string;
  userId: string;
  ticketId: string | null;
  runtimeId: string | null;
  machineId: string | null;
  tokenKind: "mat" | "mdt";
}

/**
 * Authenticates a daemon HTTP or WebSocket request carrying a `Bearer <token>` header.
 * Accepts `mul_` PATs, `mdt_` daemon tokens, and legacy 64-hex Rakazo machine tokens
 * stored by SHA-256 hash in `daemon_machines.tokenHash`.
 */
export async function authenticateDaemonBearer(
  prisma: PrismaClient,
  authorizationHeader: string | undefined | null,
): Promise<AuthenticatedDaemonPrincipal | null> {
  const token = extractBearerToken(authorizationHeader);
  if (!token) return null;
  const tokenHash = hashDaemonToken(token);
  const machine = await runAsSystem("authenticate team daemon bearer token", () =>
    prisma.daemonMachine.findFirst({
      where: { tokenHash, revokedAt: null },
      select: {
        id: true,
        userId: true,
        daemonId: true,
        spaceId: true,
        name: true,
        kind: true,
        sessionId: true,
        user: { select: { name: true, email: true, deactivatedAt: true } },
      },
    }),
  );
  if (!machine || machine.user?.deactivatedAt) return null;
  if (machine.sessionId) {
    const validSession = await runAsSystem("verify desktop daemon session validity", () =>
      prisma.session.findFirst({
        where: {
          id: machine.sessionId!,
          userId: machine.userId,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      }),
    );
    if (!validSession) return null;
  }
  return {
    machineId: machine.id,
    userId: machine.userId,
    daemonId: machine.daemonId,
    spaceId: machine.spaceId,
    name: machine.name,
    kind: machine.kind,
    tokenHash,
    userName: machine.user?.name ?? null,
    userEmail: machine.user?.email ?? null,
  };
}

/**
 * Authenticates a task-scoped callback (`POST /api/daemon/tasks/:id/plugin-hooks` or
 * `GET /api/daemon/tasks/:id/{remote-mcp|plugin-mcp}/:cid/credential`) using either
 * the per-task `mdt_` (`daemonMcpTokenHash`) or `mat_` (`daemonAuthTokenHash`) token.
 */
export async function authenticateTaskCallbackBearer(
  prisma: PrismaClient,
  taskId: string,
  authorizationHeader: string | undefined | null,
): Promise<AuthenticatedTaskPrincipal | null> {
  const token = extractBearerToken(authorizationHeader);
  if (!token || !taskId) return null;
  const tokenHash = hashDaemonToken(token);
  const run = await runAsSystem("authenticate daemon task callback token", () =>
    prisma.run.findFirst({
      where: {
        id: taskId,
        OR: [{ daemonMcpTokenHash: tokenHash }, { daemonAuthTokenHash: tokenHash }],
      },
      select: {
        id: true,
        spaceId: true,
        botId: true,
        threadId: true,
        userId: true,
        ticketId: true,
        daemonRuntimeId: true,
        deviceId: true,
        daemonMcpTokenHash: true,
      },
    }),
  );
  if (!run) return null;
  return {
    runId: run.id,
    spaceId: run.spaceId,
    botId: run.botId,
    threadId: run.threadId,
    userId: run.userId,
    ticketId: run.ticketId,
    runtimeId: run.daemonRuntimeId,
    machineId: run.deviceId,
    tokenKind: run.daemonMcpTokenHash === tokenHash ? "mdt" : "mat",
  };
}

/**
 * Issues a new `mul_`-prefixed daemon token (compatible with both `multica login --token`
 * and `rakazo-daemon login`) backed by a `DaemonMachine` row.
 */
export async function issueTeamDaemonToken(
  prisma: PrismaClient,
  input: {
    userId: string;
    name: string;
    daemonId?: string;
    sessionId?: string;
    spaceId?: string | null;
    kind?: "local" | "cloud";
  },
): Promise<{ id: string; token: string; userId: string; name: string }> {
  const token = `mul_${randomBytes(32).toString("hex")}`;
  const id = randomUUID();
  await runAsSystem("issue team daemon mul_ token", () =>
    prisma.daemonMachine.create({
      data: {
        id,
        userId: input.userId,
        name: input.name.trim() || "电脑",
        daemonId: input.daemonId ?? null,
        spaceId: input.spaceId ?? null,
        sessionId: input.sessionId ?? null,
        kind: input.kind ?? "local",
        tokenHash: hashDaemonToken(token),
      },
    }),
  );
  return { id, token, userId: input.userId, name: input.name };
}

export function mintTaskTokens(): {
  authToken: string;
  authTokenHash: string;
  mcpToken: string;
  mcpTokenHash: string;
} {
  const authToken = `mat_${randomBytes(24).toString("hex")}`;
  const mcpToken = `mdt_${randomBytes(24).toString("hex")}`;
  return {
    authToken,
    authTokenHash: hashDaemonToken(authToken),
    mcpToken,
    mcpTokenHash: hashDaemonToken(mcpToken),
  };
}
