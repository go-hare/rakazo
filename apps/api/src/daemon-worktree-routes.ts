import type { MachineHub } from "@rakazo/adapters";
import { clearTicketWorktreeMetadata } from "@rakazo/adapters";
import type { BoardEvents, PrismaClient } from "@rakazo/db";
import { runAsSystem, runAsTenant } from "@rakazo/db";
import type { Hono } from "hono";
import type { DaemonSessionReader } from "./daemon-bot-skills-routes.js";

export interface TicketWorktreeRecord {
  id: string;
  spaceId: string;
  number?: number;
  title?: string;
  board?: { ticketPrefix: string } | null;
  worktreeBranch?: string | null;
  worktreePath?: string | null;
  worktreeMachineId?: string | null;
  customProperties?: unknown;
}

export async function resolveTicketWorktreeTarget(
  prisma: PrismaClient,
  ticket: TicketWorktreeRecord,
): Promise<{ machineId: string; branch: string; path: string; ticketRef?: string } | null> {
  const props =
    ticket.customProperties &&
    typeof ticket.customProperties === "object" &&
    !Array.isArray(ticket.customProperties)
      ? (ticket.customProperties as Record<string, unknown>)
      : {};
  const branch =
    (typeof ticket.worktreeBranch === "string" ? ticket.worktreeBranch.trim() : "") ||
    (typeof props._worktreeBranch === "string" ? props._worktreeBranch.trim() : "");
  const path =
    (typeof ticket.worktreePath === "string" ? ticket.worktreePath.trim() : "") ||
    (typeof props._worktreePath === "string" ? props._worktreePath.trim() : "");
  if (!branch && !path) return null;

  let machineId =
    (typeof ticket.worktreeMachineId === "string" ? ticket.worktreeMachineId.trim() : "") ||
    (typeof props._worktreeMachineId === "string" ? props._worktreeMachineId.trim() : "");
  if (!machineId && typeof prisma.run?.findFirst === "function") {
    const lastRun = await prisma.run
      .findFirst({
        where: { spaceId: ticket.spaceId, ticketId: ticket.id, deviceId: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { deviceId: true },
      })
      .catch(() => null);
    machineId = lastRun?.deviceId ?? "";
  }
  if (!machineId) return null;

  const ticketRef =
    ticket.board?.ticketPrefix && typeof ticket.number === "number"
      ? `${ticket.board.ticketPrefix}-${ticket.number}`
      : undefined;
  return { machineId, branch, path, ticketRef };
}

/**
 * Durably enqueues a `worktree_cleanup` control command (falling back to direct push)
 * so multi-replica API deployments and briefly reconnecting daemons all deliver it reliably.
 */
export async function dispatchTicketWorktreeCleanup(
  prisma: PrismaClient,
  ticket: TicketWorktreeRecord,
  machines: MachineHub | null,
): Promise<boolean> {
  if (!machines) return false;
  const target = await resolveTicketWorktreeTarget(prisma, ticket);
  if (!target) return false;
  const payload = {
    ...(target.path ? { path: target.path } : {}),
    ...(target.branch ? { branch: target.branch } : {}),
    ...(target.ticketRef ? { ticketRef: target.ticketRef } : {}),
  };
  if (typeof machines.enqueueControl === "function") {
    return machines.enqueueControl(target.machineId, ticket.spaceId, "worktree_cleanup", payload);
  }
  return machines.push(target.machineId, { type: "worktree_cleanup", ...payload });
}

/**
 * Mounts Issue Git Worktree inspection, merge, and cleanup routes:
 * - `GET  /api/tickets/:ticketId/worktree/diff`
 * - `POST /api/tickets/:ticketId/worktree/merge`
 * - `POST /api/tickets/:ticketId/worktree/cleanup`
 */
export function mountDaemonWorktreeRoutes(
  app: Hono,
  deps: {
    machines: MachineHub;
    session: DaemonSessionReader;
    prisma: PrismaClient;
    boardEvents?: BoardEvents;
  },
) {
  const { machines, session, prisma, boardEvents } = deps;

  async function loadOwnedTicket(ticketId: string, userId: string) {
    return runAsSystem("resolve ticket for worktree action", () =>
      prisma.ticket.findFirst({
        where: {
          id: ticketId,
          space: { memberships: { some: { userId } } },
        },
        select: {
          id: true,
          spaceId: true,
          number: true,
          title: true,
          worktreeBranch: true,
          worktreePath: true,
          worktreeMachineId: true,
          customProperties: true,
          board: { select: { ticketPrefix: true } },
        },
      }),
    );
  }

  app.get("/api/tickets/:ticketId/worktree/diff", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const ticket = await loadOwnedTicket(c.req.param("ticketId"), user.userId);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);
    const target = await runAsSystem("resolve worktree target for diff", () =>
      resolveTicketWorktreeTarget(prisma, ticket),
    );
    if (!target) return c.json({ error: "当前工单没有关联的隔离 Worktree" }, 404);

    const res = await runAsSystem("request worktree diff from daemon", () =>
      machines.requestWorktreeAction(target.machineId, ticket.spaceId, {
        action: "diff",
        path: target.path,
        branch: target.branch,
        ticketRef: target.ticketRef,
      }),
    );
    if (!res.ok) {
      return c.json({ error: res.error || "获取 Worktree Diff 失败" }, 502);
    }
    return c.json({
      ok: true,
      branch: target.branch,
      path: target.path,
      status: res.status ?? "",
      diff: res.diff ?? "",
    });
  });

  app.post("/api/tickets/:ticketId/worktree/merge", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const ticket = await loadOwnedTicket(c.req.param("ticketId"), user.userId);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);
    const activeRun = await runAsSystem("check active ticket runs before worktree merge", () =>
      prisma.run.findFirst({
        where: { spaceId: ticket.spaceId, ticketId: ticket.id, status: { in: ["queued", "running"] } },
        select: { id: true },
      }),
    );
    if (activeRun) {
      return c.json({ error: "工单正在执行中，请先停止执行后再合并分支。" }, 409);
    }
    const target = await runAsSystem("resolve worktree target for merge", () =>
      resolveTicketWorktreeTarget(prisma, ticket),
    );
    if (!target) return c.json({ error: "当前工单没有关联的隔离 Worktree" }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      commitMessage?: unknown;
      cleanupAfterMerge?: unknown;
    } | null;
    const defaultMsg = target.ticketRef
      ? `feat(${target.ticketRef}): ${ticket.title || target.ticketRef}`
      : `feat: merge ${target.branch}`;
    const commitMessage =
      typeof body?.commitMessage === "string" && body.commitMessage.trim()
        ? body.commitMessage.trim().slice(0, 200)
        : defaultMsg;
    const cleanupAfterMerge = body?.cleanupAfterMerge !== false;

    const res = await runAsSystem("request worktree merge from daemon", () =>
      machines.requestWorktreeAction(
        target.machineId,
        ticket.spaceId,
        {
          action: "merge",
          path: target.path,
          branch: target.branch,
          ticketRef: target.ticketRef,
          commitMessage,
          cleanupAfterMerge,
        },
        25_000,
      ),
    );
    if (!res.ok) {
      return c.json({ error: res.error || "合并 Worktree 分支失败" }, 409);
    }
    if (res.cleanedUp) {
      await runAsTenant({ spaceId: ticket.spaceId, userId: user.userId }, () =>
        clearTicketWorktreeMetadata({ prisma, boardEvents }, { spaceId: ticket.spaceId, ticketId: ticket.id }),
      );
    }
    return c.json({
      ok: true,
      targetBranch: res.targetBranch,
      commitSha: res.commitSha,
      cleanedUp: Boolean(res.cleanedUp),
    });
  });

  app.post("/api/tickets/:ticketId/worktree/cleanup", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const ticket = await loadOwnedTicket(c.req.param("ticketId"), user.userId);
    if (!ticket) return c.json({ error: "Ticket not found" }, 404);
    const activeRun = await runAsSystem("check active ticket runs before worktree cleanup", () =>
      prisma.run.findFirst({
        where: { spaceId: ticket.spaceId, ticketId: ticket.id, status: { in: ["queued", "running"] } },
        select: { id: true },
      }),
    );
    if (activeRun) {
      return c.json({ error: "工单正在执行中，请先停止执行后再清理 Worktree。" }, 409);
    }
    const dispatched = await runAsSystem("dispatch ticket worktree cleanup to daemon", () =>
      dispatchTicketWorktreeCleanup(prisma, ticket, machines),
    );
    await runAsTenant({ spaceId: ticket.spaceId, userId: user.userId }, () =>
      clearTicketWorktreeMetadata({ prisma, boardEvents }, { spaceId: ticket.spaceId, ticketId: ticket.id }),
    );
    return c.json({ ok: true, dispatched });
  });
}
