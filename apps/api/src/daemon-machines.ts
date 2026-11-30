import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { ArtifactStore, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import type { TicketChangeNotifier } from "@rakazo/adapters";
import {
  BUILTIN_AGENT_SKILLS,
  clearTicketWorktreeMetadata,
  createMachines,
  handleTicketRunCompleted,
  isSupportedDaemonAgent,
  markTicketDoingOnRunStart,
  notifyTicketChatBridge,
  recordTicketWorktreeMetadata,
  reportBotMessageWait,
  returnBotMessageOutcome,
  RunJobPublisher,
  stripNoResponseReply,
} from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import type { BoardEvents, FinalizeRunInput, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  createLiveDaemonAsk,
  finalizeRun,
  personalOrOrganizationItemIn,
  recordUsage,
  runAsSystem,
  runAsTenant,
  RunHistoryWriteError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import type { CloudSandboxManager } from "./cloud-sandbox-machines.js";
import { dockerReachableApiUrl, isCloudSandboxProviderId } from "./cloud-sandbox-machines.js";
import type { DaemonModelProxy } from "./daemon-model-proxy.js";
import { createDaemonPresentation } from "./daemon-presentation.js";
import { handleDaemonTeam } from "./daemon-team.js";
import { loadDaemonTurnContext } from "./daemon-turn-context.js";

const LEASE_OWNER = "daemon";
// Turns routed through `/api/daemon-model-proxy` already record exact provider/model
// token usage via SSE tap, so `completeDaemonTurn` skips duplicate `daemon/local-agent` billing.
const modelProxyTurns = new Set<string>();

export function startDaemonMachines(
  dataDir: string,
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "append" | "notify">,
  artifacts?: ArtifactStore,
  jobs?: JobPublisher,
  onTicketChange?: TicketChangeNotifier,
  boardEvents?: BoardEvents,
) {
  void dataDir;
  const turns = new Map<
    string,
    {
      text: string;
      reasoning: string;
      tools: Map<string, { label: string; phase: string; ok?: boolean }>;
      cards: MessageBlock[];
      seen: Set<string>;
      usage?: { input: number; output: number };
      calledTicketUpdate?: boolean;
      calledTicketComment?: boolean;
      hasPendingAsk?: boolean;
    }
  >();
  const blocksOf = (
    turn: NonNullable<ReturnType<typeof turns.get>>,
    streaming = false,
  ): MessageBlock[] => [
    ...(streaming && !turn.text && turn.reasoning.trim()
      ? [
          {
            kind: "progress" as const,
            text: turn.reasoning.trim().slice(-240),
            activity: true as const,
          },
        ]
      : []),
    ...(turn.tools.size
      ? [
          {
            kind: "steps" as const,
            steps: [...turn.tools.values()].map((tool) => ({
              label: tool.label,
              count: 1,
              ...(tool.phase === "started"
                ? { note: "Running" }
                : tool.ok === false
                  ? { note: "Failed" }
                  : {}),
            })),
          },
        ]
      : []),
    ...turn.cards,
    ...(turn.text ? [{ kind: "text" as const, text: turn.text }] : []),
  ];
  const machines = createMachines(
    prisma,
    async (frame) => {
      const threadId = typeof frame.threadId === "string" ? frame.threadId : "";
      const turnId = typeof frame.turnId === "string" ? frame.turnId : "";
      const machineId = typeof frame.machineId === "string" ? frame.machineId : "";
      if (!threadId || !turnId) return;
      if (frame.type === "team") {
        const activeTurn: NonNullable<ReturnType<typeof turns.get>> = turns.get(turnId) ?? {
          text: "",
          reasoning: "",
          tools: new Map(),
          cards: [],
          seen: new Set<string>(),
        };
        turns.set(turnId, activeTurn);
        await handleDaemonTeam({
          prisma,
          events,
          jobs,
          onTicketChange,
          onTicketToolCalled: (tool) => {
            if (tool === "ticket_update") activeTurn.calledTicketUpdate = true;
            if (tool === "ticket_comment") activeTurn.calledTicketComment = true;
          },
          push: (id, payload) => machines.push(id, payload),
          frame,
        });
        return;
      }
      if (frame.type === "worktree" && typeof frame.branch === "string") {
        const run = await prisma.run
          .findFirst({
            where: { deviceId: machineId, deviceTurnId: turnId, status: "running" },
            select: { spaceId: true, ticketId: true },
          })
          .catch(() => null);
        if (run?.ticketId) {
          await recordTicketWorktreeMetadata(
            { prisma, boardEvents },
            {
              spaceId: run.spaceId,
              ticketId: run.ticketId,
              branch: frame.branch,
              worktreePath: typeof frame.path === "string" ? frame.path : undefined,
              machineId,
              changedFiles:
                typeof frame.changedFiles === "number" && Number.isFinite(frame.changedFiles)
                  ? frame.changedFiles
                  : undefined,
              summary: typeof frame.summary === "string" ? frame.summary : undefined,
            },
          );
        }
        return;
      }
      const turn: NonNullable<ReturnType<typeof turns.get>> = turns.get(turnId) ?? {
        text: "",
        reasoning: "",
        tools: new Map(),
        cards: [],
        seen: new Set<string>(),
      };
      turns.set(turnId, turn);
      if (frame.type === "ask" && typeof frame.summary === "string") {
        turn.hasPendingAsk = true;
        await openDaemonAsk(prisma, events, frame, boardEvents, jobs);
        return;
      }
      if (frame.type === "usage") {
        const input = typeof frame.input === "number" && Number.isFinite(frame.input) ? Math.max(0, Math.round(frame.input)) : 0;
        const output = typeof frame.output === "number" && Number.isFinite(frame.output) ? Math.max(0, Math.round(frame.output)) : 0;
        if (input > 0 || output > 0) {
          turn.usage = {
            input: Math.max(turn.usage?.input ?? 0, input),
            output: Math.max(turn.usage?.output ?? 0, output),
          };
        }
        return;
      }
      if (frame.type === "done") {
        await completeDaemonTurn(
          prisma,
          machineId,
          turnId,
          {
            ok: frame.ok !== false,
            error: typeof frame.error === "string" ? frame.error : undefined,
            text: turn.text,
            blocks: blocksOf(turn, false),
            usage: turn.usage,
            calledTicketUpdate: Boolean(turn.calledTicketUpdate),
            calledTicketComment: Boolean(turn.calledTicketComment),
            hasPendingAsk: Boolean(turn.hasPendingAsk),
          },
          boardEvents,
          events,
          jobs,
          onTicketChange,
        );
        turns.delete(turnId);
        return;
      }
      if (frame.type === "delta" && typeof frame.text === "string") {
        if (frame.kind === "reasoning") {
          turn.reasoning = (turn.reasoning + frame.text).slice(-1000);
        } else {
          turn.text += frame.text;
        }
      } else if (
        frame.type === "tool" &&
        typeof frame.itemId === "string" &&
        typeof frame.title === "string" &&
        (frame.phase === "started" || frame.phase === "completed")
      ) {
        const prior = turn.tools.get(frame.itemId);
        if (prior?.phase === "completed" || prior?.phase === frame.phase) return;
        turn.tools.set(frame.itemId, {
          label: prior?.label ?? frame.title,
          phase: frame.phase,
          ...(typeof frame.ok === "boolean" ? { ok: frame.ok } : {}),
        });
      } else if (frame.type === "image" || frame.type === "presentation") {
        const key =
          typeof frame.itemId === "string"
            ? frame.itemId
            : JSON.stringify([frame.mime, frame.data]);
        if (turn.seen.has(key)) return;
        const run = await prisma.run.findFirst({
          where: { deviceId: machineId, deviceTurnId: turnId, status: "running" },
          select: { id: true, spaceId: true, threadId: true, userId: true, botId: true },
        });
        if (!run) return;
        try {
          if (!artifacts) throw new Error("Artifact storage is unavailable");
          turn.cards.push(
            await createDaemonPresentation(
              prisma,
              artifacts,
              run,
              frame.type === "image"
                ? {
                    kind: "image",
                    name: `image.${frame.mime === "image/jpeg" ? "jpg" : frame.mime === "image/gif" ? "gif" : frame.mime === "image/webp" ? "webp" : "png"}`,
                    mimeType: frame.mime,
                    data: frame.data,
                  }
                : frame.presentation,
            ),
          );
          turn.seen.add(key);
        } catch (error) {
          turn.cards.push({
            kind: "text",
            text: `Presentation failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      } else return;
      const run = await prisma.run.findFirst({
        where: { deviceId: machineId, deviceTurnId: turnId, status: "running" },
        select: { id: true, spaceId: true, threadId: true, botId: true },
      });
      if (run)
        await events.append({
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          runId: run.id,
          type: "thread.progress",
          payload: { blocks: blocksOf(turn, true), streaming: true },
        });
    },
    async (machineId, turnId) => {
      const turnState = turns.get(turnId);
      await completeDaemonTurn(
        prisma,
        machineId,
        turnId,
        {
          ok: false,
          error: "Connection lost before the turn completed.",
          text: turnState?.text ?? "",
          blocks: turnState ? blocksOf(turnState) : [],
          calledTicketUpdate: Boolean(turnState?.calledTicketUpdate),
          calledTicketComment: Boolean(turnState?.calledTicketComment),
          hasPendingAsk: Boolean(turnState?.hasPendingAsk),
        },
        boardEvents,
        events,
        jobs,
        onTicketChange,
      );
      turns.delete(turnId);
    },
  );
  return machines;
}

let boundMachines: ReturnType<typeof startDaemonMachines> | null = null;

export type DaemonRunStop = { deviceId: string; deviceTurnId: string; threadId: string };

export function bindDaemonMachines(machines: ReturnType<typeof startDaemonMachines>) {
  boundMachines = machines;
}

export function cancelDaemonTurn(run: DaemonRunStop) {
  void boundMachines
    ?.cancel(run.deviceId, run.threadId, run.deviceTurnId)
    .catch((error) => getLogger().error("cancel daemon turn", error));
}

export async function pushTicketWorktreeCleanup(
  prisma: PrismaClient,
  ticket: {
    id: string;
    spaceId: string;
    number?: number;
    board?: { ticketPrefix: string } | null;
    customProperties?: unknown;
  },
  machines: ReturnType<typeof startDaemonMachines> | null = boundMachines,
): Promise<boolean> {
  if (!machines) return false;
  const props =
    ticket.customProperties &&
    typeof ticket.customProperties === "object" &&
    !Array.isArray(ticket.customProperties)
      ? (ticket.customProperties as Record<string, unknown>)
      : {};
  const branch = typeof props._worktreeBranch === "string" ? props._worktreeBranch.trim() : "";
  const path = typeof props._worktreePath === "string" ? props._worktreePath.trim() : "";
  if (!branch && !path) return false;

  let machineId =
    typeof props._worktreeMachineId === "string" ? props._worktreeMachineId.trim() : "";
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
  if (!machineId) return false;

  const ticketRef =
    ticket.board?.ticketPrefix && typeof ticket.number === "number"
      ? `${ticket.board.ticketPrefix}-${ticket.number}`
      : undefined;
  return machines.push(machineId, {
    type: "worktree_cleanup",
    ...(path ? { path } : {}),
    ...(branch ? { branch } : {}),
    ...(ticketRef ? { ticketRef } : {}),
  });
}

export function mountDaemonMachines(
  app: Hono,
  machines: ReturnType<typeof startDaemonMachines>,
  session: (request: Request) => Promise<{ userId: string; sessionId?: string } | null>,
  prisma: PrismaClient,
  cloudSandboxes?: CloudSandboxManager,
  boardEvents?: BoardEvents,
) {
  app.get("/daemon/login", (c) => {
    const callback = c.req.query("callback") ?? "";
    const name = c.req.query("name") ?? "电脑";
    if (!validCallback(callback)) return c.text("callback 必须是本机", 400);
    return c.html(machines.loginPage(callback, name));
  });
  app.post("/daemon/login", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const body = (await c.req.json().catch(() => null)) as {
      callback?: unknown;
      name?: unknown;
      desktop?: unknown;
    } | null;
    const name = typeof body?.name === "string" ? body.name : "电脑";
    if (body?.desktop === true) {
      if (!user.sessionId) return c.json({ error: "sign in first" }, 401);
      try {
        const machine = await machines.issue(name, user.userId, user.sessionId);
        return c.json({ token: machine.token, userId: machine.userId, sessionId: user.sessionId });
      } catch {
        return c.json({ error: "sign in first" }, 401);
      }
    }
    const callback = typeof body?.callback === "string" ? body.callback : "";
    if (!validCallback(callback)) return c.json({ error: "callback 必须是本机" }, 400);
    const machine = await machines.issue(name, user.userId);
    const destination = new URL(callback);
    destination.searchParams.set("token", machine.token);
    return c.json({ callback: destination.toString() });
  });
  app.delete("/api/machines/self", async (c) => {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(c.req.header("authorization") ?? "")?.[1];
    if (!token) return c.json({ error: "sign in first" }, 401);
    if (!(await machines.store.revokeToken(token))) {
      return c.json({ error: "Machine not found" }, 404);
    }
    return c.json({ ok: true });
  });
  app.get("/api/machines", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const result = await runAsSystem(
      "list the signed-in account's machines and bot bindings",
      async () => ({
        machines: await machines.list(user.userId),
        pins: await machines.assignments(user.userId),
      }),
    );
    return c.json(result);
  });
  app.get("/api/machines/cloud/providers", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) return c.json({ providers: [] });
    const providers = await cloudSandboxes.listProviders();
    return c.json({ providers });
  });
  app.post("/api/machines/cloud", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) {
      return c.json({ error: "当前服务端未启用云沙箱托管。" }, 501);
    }
    const body = (await c.req.json().catch(() => null)) as {
      provider?: unknown;
      gui?: unknown;
      name?: unknown;
      repoUrl?: unknown;
      idleTimeoutSec?: unknown;
    } | null;
    if (body?.provider !== undefined && !isCloudSandboxProviderId(body.provider)) {
      return c.json({ error: "不支持的云沙箱驱动类型" }, 400);
    }
    try {
      const created = await runAsSystem("create cloud sandbox daemon machine", () =>
        cloudSandboxes.createCloudSandbox(user.userId, {
          provider: isCloudSandboxProviderId(body?.provider) ? body.provider : undefined,
          gui: body?.gui === true,
          name: typeof body?.name === "string" ? body.name : undefined,
          repoUrl: typeof body?.repoUrl === "string" ? body.repoUrl : undefined,
          idleTimeoutSec:
            typeof body?.idleTimeoutSec === "number" && body.idleTimeoutSec >= 60
              ? Math.floor(body.idleTimeoutSec)
              : undefined,
        }),
      );
      return c.json({ machine: created }, 201);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "创建云沙箱失败" },
        500,
      );
    }
  });
  app.get("/api/machines/:machineId/logs", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) return c.json({ error: "云沙箱未启用" }, 501);
    const machineId = c.req.param("machineId");
    const machine = await runAsSystem("verify cloud machine ownership for logs", () =>
      machines.store.getMachine(machineId),
    );
    if (!machine || machine.userId !== user.userId || machine.kind !== "cloud") {
      return c.json({ error: "Cloud machine not found" }, 404);
    }
    const tail = Number.parseInt(c.req.query("tail") ?? "200", 10) || 200;
    try {
      const logs = await runAsSystem("read cloud sandbox logs", () =>
        cloudSandboxes.getCloudSandboxLogs(machineId, tail),
      );
      return c.json({ logs });
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "读取日志失败" },
        500,
      );
    }
  });
  app.post("/api/machines/:machineId/wake", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) return c.json({ error: "云沙箱未启用" }, 501);
    const machineId = c.req.param("machineId");
    const machine = await runAsSystem("verify cloud machine ownership for wake", () =>
      machines.store.getMachine(machineId),
    );
    if (!machine || machine.userId !== user.userId || machine.kind !== "cloud") {
      return c.json({ error: "Cloud machine not found" }, 404);
    }
    const online = await runAsSystem("wake cloud sandbox machine", () =>
      cloudSandboxes.wakeCloudSandbox(machineId),
    );
    return c.json({ ok: online, online });
  });
  app.post("/api/machines/:machineId/sleep", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) return c.json({ error: "云沙箱未启用" }, 501);
    const machineId = c.req.param("machineId");
    const machine = await runAsSystem("verify cloud machine ownership for sleep", () =>
      machines.store.getMachine(machineId),
    );
    if (!machine || machine.userId !== user.userId || machine.kind !== "cloud") {
      return c.json({ error: "Cloud machine not found" }, 404);
    }
    const busy = await runAsSystem("check active turns before sleeping cloud sandbox", () =>
      machines.store.hasActiveTurns(machineId),
    );
    if (busy) {
      return c.json({ error: "当前云沙箱有正在执行的任务，请等待完成或停止后再休眠。" }, 409);
    }
    await runAsSystem("sleep cloud sandbox machine", () =>
      cloudSandboxes.sleepCloudSandbox(machineId),
    );
    return c.json({ ok: true });
  });
  app.post("/api/machines/:machineId/recreate", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) return c.json({ error: "云沙箱未启用" }, 501);
    const machineId = c.req.param("machineId");
    const machine = await runAsSystem("verify cloud machine ownership for recreate", () =>
      machines.store.getMachine(machineId),
    );
    if (!machine || machine.userId !== user.userId || machine.kind !== "cloud") {
      return c.json({ error: "Cloud machine not found" }, 404);
    }
    const busy = await runAsSystem("check active turns before recreating cloud sandbox", () =>
      machines.store.hasActiveTurns(machineId),
    );
    if (busy) {
      return c.json({ error: "当前云沙箱有正在执行的任务，请等待完成或停止后再重建。" }, 409);
    }
    try {
      const result = await runAsSystem("recreate cloud sandbox machine", () =>
        cloudSandboxes.recreateCloudSandbox(machineId),
      );
      return c.json(result);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "重建云沙箱失败" },
        500,
      );
    }
  });
  app.post("/api/tickets/:ticketId/worktree/cleanup", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const ticketId = c.req.param("ticketId");
    const ticket = await runAsSystem("resolve ticket for worktree cleanup", () =>
      prisma.ticket.findFirst({
        where: {
          id: ticketId,
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: {
          id: true,
          spaceId: true,
          number: true,
          customProperties: true,
          board: { select: { ticketPrefix: true } },
        },
      }),
    );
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
      pushTicketWorktreeCleanup(prisma, ticket, machines),
    );
    await runAsTenant({ spaceId: ticket.spaceId, userId: user.userId }, () =>
      clearTicketWorktreeMetadata({ prisma, boardEvents }, { spaceId: ticket.spaceId, ticketId: ticket.id }),
    );
    return c.json({ ok: true, dispatched });
  });
  app.delete("/api/machines/:machineId", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const machineId = c.req.param("machineId");
    const target = await runAsSystem("load machine before revoke", () =>
      machines.store.getMachine(machineId),
    );
    if (!(await machines.store.revoke(user.userId, machineId))) {
      return c.json({ error: "Machine not found" }, 404);
    }
    if (target && target.kind === "cloud" && cloudSandboxes) {
      await cloudSandboxes.cleanupCloudSandbox(target).catch(() => undefined);
    }
    return c.json({ ok: true });
  });
  app.post("/api/machines/:machineId/probe", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const machineId = c.req.param("machineId");
    const owned = await runAsSystem("verify machine ownership for probe", () =>
      machines.list(user.userId),
    );
    const target = owned.find((m) => m.id === machineId);
    if (!target) return c.json({ error: "Machine not found" }, 404);
    const sent = machines.push(machineId, { type: "probe" });
    return c.json({ ok: true, sent });
  });
  app.get("/api/bots/:botId/skills", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const bot = await runAsSystem("resolve bot for skills list", () =>
      prisma.bot.findFirst({
        where: {
          id: c.req.param("botId"),
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: { id: true, spaceId: true },
      }),
    );
    if (!bot) return c.json({ error: "没有这个 bot" }, 404);
    const [bindings, dbSkills] = await runAsTenant(
      { spaceId: bot.spaceId, userId: user.userId },
      () =>
        Promise.all([
          prisma.botSkill.findMany({
            where: { botId: bot.id, spaceId: bot.spaceId },
            orderBy: [{ createdAt: "asc" }],
            select: { skillId: true },
          }),
          prisma.agentSkill.findMany({
            where: personalOrOrganizationItemIn({ spaceId: bot.spaceId, userId: user.userId }),
            orderBy: [{ updatedAt: "desc" }],
            select: {
              id: true,
              name: true,
              description: true,
              content: true,
              source: true,
            },
          }),
        ]),
    );
    const dbNames = new Set(dbSkills.map((s) => s.name.trim().toLowerCase()));
    const builtinSkills = BUILTIN_AGENT_SKILLS.filter(
      (s) => !dbNames.has(s.name.trim().toLowerCase()),
    ).map((s) => ({
      id: `builtin:${s.name}`,
      name: s.name,
      description: s.description,
      content: s.content,
      source: "builtin" as const,
      readOnly: true,
    }));
    const catalog = [
      ...dbSkills.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        content: s.content,
        source: s.source === "plugin" || s.source === "builtin" ? s.source : ("user" as const),
        readOnly: s.source !== "user",
      })),
      ...builtinSkills,
    ];
    const validIds = new Set(catalog.map((s) => s.id));
    const skillIds = bindings.map((b) => b.skillId).filter((id) => validIds.has(id));
    return c.json({ skillIds, skills: catalog });
  });
  app.put("/api/bots/:botId/skills", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const bot = await runAsSystem("resolve bot for skills update", () =>
      prisma.bot.findFirst({
        where: {
          id: c.req.param("botId"),
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: { id: true, spaceId: true },
      }),
    );
    if (!bot) return c.json({ error: "没有这个 bot" }, 404);
    const body = (await c.req.json().catch(() => null)) as { skillIds?: unknown } | null;
    if (!Array.isArray(body?.skillIds)) {
      return c.json({ error: "skillIds must be an array" }, 400);
    }
    const requested = Array.from(
      new Set(
        body.skillIds
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ).slice(0, 50);

    const savedIds = await runAsTenant({ spaceId: bot.spaceId, userId: user.userId }, async () => {
      const dbSkills = await prisma.agentSkill.findMany({
        where: personalOrOrganizationItemIn({ spaceId: bot.spaceId, userId: user.userId }),
        select: { id: true },
      });
      const validIds = new Set<string>([
        ...dbSkills.map((s) => s.id),
        ...BUILTIN_AGENT_SKILLS.map((s) => `builtin:${s.name}`),
      ]);
      const validRequested = requested.filter((id) => validIds.has(id));
      await prisma.$transaction(async (tx) => {
        await tx.botSkill.deleteMany({ where: { botId: bot.id, spaceId: bot.spaceId } });
        if (validRequested.length > 0) {
          await tx.botSkill.createMany({
            data: validRequested.map((skillId) => ({
              botId: bot.id,
              skillId,
              spaceId: bot.spaceId,
              userId: user.userId,
            })),
            skipDuplicates: true,
          });
        }
      });
      return validRequested;
    });
    return c.json({ ok: true, skillIds: savedIds });
  });
  app.post("/api/bots/:botId/machine", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const bot = await runAsSystem("resolve a bot in the signed-in account's spaces", () =>
      prisma.bot.findFirst({
        where: {
          id: c.req.param("botId"),
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: { id: true, spaceId: true },
      }),
    );
    if (!bot) return c.json({ error: "没有这个 bot" }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      machineId?: unknown;
      cwd?: unknown;
      agent?: unknown;
      permission?: unknown;
      useRakazoModel?: unknown;
    } | null;
    if (body?.machineId === "") {
      await runAsTenant({ spaceId: bot.spaceId, userId: user.userId }, () =>
        machines.unpin(bot.id, user.userId),
      );
      return c.json({ ok: true });
    }
    const machineId = typeof body?.machineId === "string" ? body.machineId : "";
    const cwd = typeof body?.cwd === "string" ? body.cwd : "";
    const agent = typeof body?.agent === "string" && body.agent ? body.agent : undefined;
    const permission =
      typeof body?.permission === "string" &&
      (body.permission === "default" ||
        body.permission === "acceptEdits" ||
        body.permission === "bypassPermissions" ||
        body.permission === "plan")
        ? body.permission
        : undefined;
    const useRakazoModel =
      typeof body?.useRakazoModel === "boolean"
        ? body.useRakazoModel
        : body?.useRakazoModel === null
          ? null
          : undefined;
    if (agent !== undefined && !isSupportedDaemonAgent(agent)) {
      return c.json({ error: "不支持这个 agent" }, 400);
    }
    const pinned = await runAsTenant({ spaceId: bot.spaceId, userId: user.userId }, () =>
      machines.pin(bot.id, machineId, cwd, agent, user.userId, permission, useRakazoModel),
    );
    if (!pinned) {
      return c.json({ error: "没有这台机器，或者没给目录" }, 400);
    }
    return c.json({ ok: true });
  });
}

export function acceptDaemonUpgrade(
  machines: ReturnType<typeof startDaemonMachines>,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) {
  const path = new URL(request.url ?? "/", "http://daemon").pathname;
  if (path !== "/api/machines/connect") return false;
  machines.accept(request, socket as Socket, head);
  return true;
}

export function attachDaemonRuns(
  jobs: JobPublisher,
  prisma: PrismaClient,
  _machines: ReturnType<typeof startDaemonMachines>,
  events: Pick<ThreadEvents, "finalizeRun">,
) {
  if (!(jobs instanceof RunJobPublisher)) return;
  jobs.ownRun = async (runId) => {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: {
        id: true,
        status: true,
        spaceId: true,
        threadId: true,
        botId: true,
        taskId: true,
        leaseFence: true,
        leaseOwner: true,
        deviceId: true,
        deviceTurnId: true,
        attempts: { where: { status: "running" }, select: { id: true, fence: true } },
      },
    });
    if (!run) return false;
    let claim: { attemptId: string; fence: number } | null = null;
    if (run.status === "running" && run.leaseOwner === "daemon-unavailable") {
      const attempt = run.attempts.find((item) => item.fence === run.leaseFence);
      if (attempt) claim = { attemptId: attempt.id, fence: attempt.fence };
    } else {
      if (run.status !== "queued") {
        return run.leaseOwner === LEASE_OWNER || !!run.deviceId || !!run.deviceTurnId;
      }
      return false;
    }
    if (claim) {
      const result = await events.finalizeRun({
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        taskId: run.taskId,
        attemptId: claim.attemptId,
        leaseOwner: "daemon-unavailable",
        leaseFence: claim.fence,
        outcome: "failed",
        error: "Execution on this computer is temporarily unavailable.",
      });
      if (result !== false && result.continuationRunId) {
        await jobs.enqueue({ name: "run.continue", payload: { runId: result.continuationRunId } });
      }
    }
    return true;
  };
}

export function createDaemonRunGateway(
  machines: ReturnType<typeof startDaemonMachines>,
  prisma: PrismaClient,
  events?: Pick<ThreadEvents, "append">,
  options?: {
    artifacts?: ArtifactStore;
    secrets?: SecretStore;
    modelProxy?: DaemonModelProxy;
    cloudSandboxes?: CloudSandboxManager;
    boardEvents?: BoardEvents;
    apiBaseUrl?: string;
    requireDaemon?: boolean;
  },
) {
  async function failRunDirectly(
    input: {
      runId: string;
      attemptId: string;
      leaseOwner: string;
      leaseFence: number;
      botId: string;
      spaceId: string;
      threadId: string;
    },
    errorMessage: string,
  ) {
    const runRow = await prisma.run.findUnique({
      where: { id: input.runId },
      select: { taskId: true },
    });
    if (runRow) {
      await finalizeRun(
        prisma,
        failed(
          {
            id: input.runId,
            spaceId: input.spaceId,
            threadId: input.threadId,
            botId: input.botId,
            taskId: runRow.taskId,
          },
          input.attemptId,
          input.leaseOwner,
          input.leaseFence,
          errorMessage,
          "",
        ),
      );
    }
    return "handled" as const;
  }

  return {
    async run(input: {
      runId: string;
      attemptId: string;
      leaseOwner: string;
      leaseFence: number;
      botId: string;
      spaceId: string;
      threadId: string;
      userId: string;
      signal: AbortSignal;
    }) {
      const pin = await machines.pinned(input.botId);
      if (!pin) {
        if (options?.requireDaemon) {
          return failRunDirectly(
            input,
            "当前 Bot 未绑定运行时。请在右侧 Bot 面板或「设置 → 电脑」中选择本机或云沙箱运行时。",
          );
        }
        return "unassigned" as const;
      }

      const machine =
        typeof machines.store.getMachine === "function"
          ? await machines.store.getMachine(pin.machineId)
          : {
              id: pin.machineId,
              name: pin.machineId,
              kind: "local" as const,
              sandboxProvider: null,
            };
      if (!machine) {
        return failRunDirectly(
          input,
          "当前 Bot 绑定的运行节点已被移除，请在右侧 Bot 面板重新绑定运行时。",
        );
      }

      if (machine.kind === "cloud" && options?.cloudSandboxes) {
        if (!machines.isOnline(machine.id)) {
          const woke = await options.cloudSandboxes.wakeCloudSandbox(machine.id, 30_000);
          if (!woke) {
            return failRunDirectly(
              input,
              `云沙箱「${machine.name}」启动或唤醒失败，请在「设置 → 电脑」检查状态。`,
            );
          }
        }
        await machines.store.touchMachineActivity(machine.id).catch(() => undefined);
      }

      const agent = isSupportedDaemonAgent(pin.agent)
        ? pin.agent
        : machine.kind === "cloud"
          ? "opencode"
          : "claude";

      const effectiveUseRakazoModel =
        pin.useRakazoModel !== null && pin.useRakazoModel !== undefined
          ? pin.useRakazoModel
          : machine.kind === "cloud";

      let modelInjection:
        | {
            model: string;
            env: Record<string, string>;
            openCodeConfig?: Record<string, unknown>;
            revoke: () => void;
          }
        | undefined;

      if (effectiveUseRakazoModel && options?.modelProxy && options.secrets) {
        const localApiBase = options.apiBaseUrl || "http://127.0.0.1:3100";
        const proxyOrigin =
          machine.kind === "cloud" && machine.sandboxProvider === "docker"
            ? dockerReachableApiUrl(localApiBase)
            : localApiBase;
        const resolved = await options.modelProxy.resolveTurnModel(
          { prisma, secrets: options.secrets, proxyOrigin },
          {
            botId: input.botId,
            spaceId: input.spaceId,
            userId: input.userId,
            runId: input.runId,
            agent,
          },
        );
        if (!resolved.ok) {
          return failRunDirectly(input, resolved.error);
        }
        modelInjection = resolved;
      }

      try {
        const turnContext = await loadDaemonTurnContext(
          { prisma, artifacts: options?.artifacts, secrets: options?.secrets },
          {
            runId: input.runId,
            botId: input.botId,
            spaceId: input.spaceId,
            userId: input.userId,
            signal: input.signal,
          },
        );
        const runTicket = await prisma.run.findUnique({
          where: { id: input.runId },
          select: { ticketId: true, ticket: { select: { permissionMode: true } } },
        });
        if (runTicket?.ticketId) {
          await markTicketDoingOnRunStart(
            { prisma, boardEvents: options?.boardEvents },
            { spaceId: input.spaceId, ticketId: runTicket.ticketId },
          );
        }
        const effectivePermission =
          runTicket?.ticket?.permissionMode || pin.permission || "default";
        const turnId = randomUUID();
        if (modelInjection) {
          modelProxyTurns.add(turnId);
        }
        try {
          const submitted = await machines.store.submitTurn({
          runId: input.runId,
          attemptId: input.attemptId,
          leaseOwner: input.leaseOwner,
          leaseFence: input.leaseFence,
          botId: input.botId,
          spaceId: input.spaceId,
          threadId: input.threadId,
          userId: input.userId,
          machineId: pin.machineId,
          turnId,
          payload: {
            type: "turn",
            botId: input.botId,
            threadId: input.threadId,
            turnId,
            text: turnContext.text,
            cwd: pin.cwd,
            agent,
            permission: effectivePermission,
            ...(turnContext.ticketRef ? { ticketRef: turnContext.ticketRef } : {}),
            ...(modelInjection?.model ? { model: modelInjection.model } : {}),
            ...(modelInjection && Object.keys(modelInjection.env).length
              ? { env: modelInjection.env }
              : {}),
            ...(modelInjection?.openCodeConfig
              ? { openCodeConfig: modelInjection.openCodeConfig as Prisma.InputJsonObject }
              : {}),
            ...(turnContext.system ? { system: turnContext.system } : {}),
            ...(turnContext.images.length
              ? {
                  images: turnContext.images.map(({ mime, data }) => ({ mime, data })),
                }
              : {}),
            ...(Object.keys(turnContext.mcp).length ? { mcp: turnContext.mcp } : {}),
            ...(turnContext.skills.length
              ? {
                  skills: turnContext.skills.map(({ name, description, content, files }) => ({
                    name,
                    description,
                    content,
                    ...(files ? { files } : {}),
                  })),
                }
              : {}),
          },
        });
        if (!submitted) throw new Error("Daemon turn was not submitted");
        if (events) {
          await events.append({
            spaceId: input.spaceId,
            threadId: input.threadId,
            botId: input.botId,
            type: "run.started",
            runId: input.runId,
            payload: {},
          });
        }
        await waitWhile(
          async () =>
            (
              await prisma.run.findUnique({
                where: { id: input.runId },
                select: { status: true },
              })
            )?.status === "running",
          input.signal,
        );
        if (!input.signal.aborted) {
          await waitWhile(async () => {
            const bot = await prisma.bot.findUnique({
              where: { id: input.botId },
              select: { daemonUncertainUntil: true },
            });
            return !!bot?.daemonUncertainUntil && bot.daemonUncertainUntil.getTime() > Date.now();
          }, input.signal);
        }
        if (machine.kind === "cloud") {
          await machines.store.touchMachineActivity(machine.id).catch(() => undefined);
        }
        return "handled" as const;
        } finally {
          modelProxyTurns.delete(turnId);
        }
      } finally {
        modelInjection?.revoke();
      }
    },
  };
}

async function completeDaemonTurn(
  prisma: PrismaClient,
  machineId: string,
  turnId: string,
  frame: {
    ok: boolean;
    error?: string;
    text: string;
    blocks?: MessageBlock[];
    usage?: { input: number; output: number };
    calledTicketUpdate?: boolean;
    calledTicketComment?: boolean;
    hasPendingAsk?: boolean;
  },
  boardEvents?: BoardEvents,
  events?: Pick<ThreadEvents, "append" | "notify">,
  jobs?: JobPublisher,
  onTicketChange?: TicketChangeNotifier,
) {
  const run = await prisma.run.findFirst({
    where: {
      deviceId: machineId,
      deviceTurnId: turnId,
      status: "running",
    },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      threadId: true,
      botId: true,
      taskId: true,
      ticketId: true,
      trigger: true,
      sourceMessageId: true,
      leaseOwner: true,
      leaseFence: true,
      bot: { select: { name: true } },
      attempts: { where: { status: "running" }, select: { id: true, fence: true } },
    },
  });
  const attempt = run?.attempts.find((item) => item.fence === run.leaseFence) ?? run?.attempts[0];
  if (!run || !attempt || !run.leaseOwner) return;
  const rawBlocks: MessageBlock[] =
    frame.blocks ?? (frame.text ? [{ kind: "text", text: frame.text }] : []);
  const stripped = frame.ok
    ? stripNoResponseReply(frame.text, rawBlocks)
    : { assembled: frame.text, blocks: rawBlocks };
  let finalized = false;
  try {
    await finalizeRun(
      prisma,
      frame.ok
        ? {
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            runId: run.id,
            taskId: run.taskId,
            attemptId: attempt.id,
            leaseOwner: run.leaseOwner,
            leaseFence: run.leaseFence,
            outcome: "completed",
            blocks: stripped.blocks,
          }
        : failed(
            run,
            attempt.id,
            run.leaseOwner,
            run.leaseFence,
            frame.error ?? "The agent failed.",
            frame.text,
            frame.blocks,
          ),
    );
    finalized = true;
  } catch (error) {
    if (error instanceof RunHistoryWriteError) {
      getLogger().debug("daemon turn finalize skipped (stale lease)", {
        runId: run.id,
        turnId,
      });
    } else {
      throw error;
    }
  }
  if (finalized && run.trigger === "bot_message" && events && jobs) {
    const returnText = frame.ok
      ? stripped.assembled.trim() || "(completed without a message)"
      : `Failed: ${frame.error ?? "The agent failed."}`;
    await returnBotMessageOutcome(
      { prisma, events: events as ThreadEvents, jobs },
      run,
      { id: run.botId, name: run.bot?.name ?? "Bot" },
      returnText,
      frame.ok ? "result" : "status",
      { forceUnread: true },
    ).catch((err) => {
      getLogger().warn("daemon bot_message outcome return failed", { runId: run.id, error: err });
    });
  }
  const billedByModelProxy = modelProxyTurns.delete(turnId);
  if (
    !billedByModelProxy &&
    frame.usage &&
    (frame.usage.input > 0 || frame.usage.output > 0) &&
    typeof prisma.$transaction === "function"
  ) {
    await recordUsage(
      prisma,
      {
        type: "usage",
        provider: "daemon",
        model: "local-agent",
        inputTokens: frame.usage.input,
        outputTokens: frame.usage.output,
        totalTokens: frame.usage.input + frame.usage.output,
        callId: turnId,
      },
      {
        fundingSource: "customer",
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        runId: run.id,
      },
    ).catch((err) => {
      getLogger().debug("daemon usage record skipped", { runId: run.id, turnId, error: err });
    });
  }
  if (run.ticketId) {
    if (finalized) {
      await handleTicketRunCompleted(
        { prisma, onTicketChange, events },
        {
          spaceId: run.spaceId,
          ticketId: run.ticketId,
          botId: run.botId,
          userId: run.userId,
          ok: frame.ok,
          text: stripped.assembled,
          error: frame.error,
          calledTicketUpdate: Boolean(frame.calledTicketUpdate),
          calledTicketComment: Boolean(frame.calledTicketComment),
          hasPendingAsk: Boolean(frame.hasPendingAsk),
        },
      ).catch((err) => {
        getLogger().warn("ticket run post-completion automation failed", {
          runId: run.id,
          ticketId: run.ticketId,
          error: err,
        });
      });
    }
    if (boardEvents) {
      await boardEvents.notify(run.spaceId, { ticketId: run.ticketId }).catch(() => undefined);
    }
  }
}

function failed(
  run: { id: string; spaceId: string; threadId: string; botId: string; taskId: string },
  attemptId: string,
  leaseOwner: string,
  fence: number,
  error: string,
  text = "",
  blocks?: MessageBlock[],
): FinalizeRunInput {
  return {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    taskId: run.taskId,
    attemptId,
    leaseOwner,
    leaseFence: fence,
    outcome: "failed",
    error,
    ...(blocks?.length
      ? { partialReply: blocks }
      : text
        ? { partialReply: [{ kind: "text" as const, text }] }
        : {}),
  };
}

async function openDaemonAsk(
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "append" | "notify">,
  frame: Record<string, unknown>,
  boardEvents?: BoardEvents,
  jobs?: JobPublisher,
) {
  const machineId = typeof frame.machineId === "string" ? frame.machineId : "";
  const connectionId = typeof frame.connectionId === "string" ? frame.connectionId : "";
  const threadId = typeof frame.threadId === "string" ? frame.threadId : "";
  const turnId = typeof frame.turnId === "string" ? frame.turnId : "";
  const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
  const runId = typeof frame.runId === "string" ? frame.runId : "";
  const attemptId = typeof frame.attemptId === "string" ? frame.attemptId : "";
  const spaceId = typeof frame.spaceId === "string" ? frame.spaceId : "";
  const leaseFence = typeof frame.leaseFence === "number" ? frame.leaseFence : Number.NaN;
  const kind =
    frame.kind === "question" ? "question" : frame.kind === "permission" ? "permission" : null;
  const summary = typeof frame.summary === "string" ? frame.summary : "";
  if (
    !machineId ||
    !connectionId ||
    !threadId ||
    !turnId ||
    !requestId ||
    !runId ||
    !attemptId ||
    !spaceId ||
    !kind ||
    !summary ||
    !Number.isInteger(leaseFence)
  )
    return;
  const command = typeof frame.command === "string" ? frame.command : undefined;
  const created = await createLiveDaemonAsk(prisma, {
    spaceId,
    threadId,
    runId,
    attemptId,
    leaseFence,
    machineId,
    connectionId,
    turnId,
    requestId,
    expiresAt: new Date(Date.now() + 10 * 60_000),
    kind,
    block:
      kind === "permission"
        ? {
            kind: "ask",
            text: summary,
            ...(command ? { detail: command, detailFormat: "code" as const } : {}),
            status: "pending",
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          }
        : {
            kind: "ask",
            text: summary,
            status: "pending",
            input: "text",
            ...(Array.isArray(frame.choices) &&
            frame.choices.length <= 20 &&
            frame.choices.every(
              (choice) => typeof choice === "string" && choice.length > 0 && choice.length <= 200,
            )
              ? {
                  actions: frame.choices.map((choice, index) => ({
                    id: `choice-${index}`,
                    label: choice as string,
                  })),
                }
              : {}),
          },
  });
  if (created) {
    await events.notify(threadId, created.seq).catch((error) => {
      getLogger().error("daemon ask realtime notification", error);
    });
    const run = await prisma.run
      .findUnique({
        where: { id: runId },
        select: {
          id: true,
          spaceId: true,
          threadId: true,
          botId: true,
          userId: true,
          trigger: true,
          sourceMessageId: true,
          ticketId: true,
          bot: { select: { name: true } },
        },
      })
      .catch(() => null);
    if (run?.ticketId) {
      if (boardEvents) {
        await boardEvents.notify(spaceId, { ticketId: run.ticketId }).catch(() => undefined);
      }
      await notifyTicketChatBridge(
        { prisma, events },
        {
          spaceId,
          ticketId: run.ticketId,
          eventKind: "waiting_input",
          detail: summary,
          botId: run.botId,
        },
      ).catch(() => undefined);
    }
    if (run && run.trigger === "bot_message" && jobs) {
      await reportBotMessageWait(
        { prisma, events: events as ThreadEvents, jobs },
        run,
        { id: run.botId, name: run.bot?.name ?? "Bot" },
        summary,
        attemptId,
      ).catch(() => undefined);
    }
  }
}

async function waitWhile(predicate: () => Promise<boolean>, signal: AbortSignal) {
  while (!signal.aborted && (await predicate())) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function validCallback(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      !!url.port &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}
