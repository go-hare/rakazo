import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { ArtifactStore, JobPublisher } from "@rakazo/adapter-kit";
import type { TicketChangeNotifier } from "@rakazo/adapters";
import { createMachines, recordTicketWorktreeMetadata } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import type { BoardEvents, PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import type { CloudSandboxManager } from "./cloud-sandbox-machines.js";
import { isCloudSandboxProviderId } from "./cloud-sandbox-machines.js";
import { mountDaemonBotRoutes } from "./daemon-bot-skills-routes.js";
import type { TeamDaemonGateway } from "./daemon-gateway/index.js";
import { issueTeamDaemonToken } from "./daemon-gateway/index.js";
import {
  buildDaemonToolSteps,
  type DaemonToolRecord,
  formatDaemonToolName,
} from "./daemon-gateway/tool-steps.js";
import { createDaemonPresentation } from "./daemon-presentation.js";
import {
  attachDaemonRuns,
  completeDaemonTurn,
  createDaemonRunGateway,
  openDaemonAsk,
} from "./daemon-run-gateway.js";
import { handleDaemonTeam } from "./daemon-team.js";
import {
  dispatchTicketWorktreeCleanup,
  mountDaemonWorktreeRoutes,
  type TicketWorktreeRecord,
} from "./daemon-worktree-routes.js";

export { attachDaemonRuns, createDaemonRunGateway };

export function startDaemonMachines(
  dataDir: string,
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "append" | "notify" | "finalizeRun">,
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
      tools: Map<string, DaemonToolRecord>;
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
  ): MessageBlock[] => {
    const steps = buildDaemonToolSteps(
      [...turn.tools.values()].map((tool) =>
        !streaming && tool.phase === "started" ? { ...tool, phase: "completed" } : tool,
      ),
    );
    return [
      ...(streaming && !turn.text && turn.reasoning.trim()
        ? [
            {
              kind: "progress" as const,
              text: turn.reasoning.trim().slice(-240),
              activity: true as const,
            },
          ]
        : []),
      ...(steps.length ? [{ kind: "steps" as const, steps }] : []),
      ...turn.cards,
      ...(turn.text ? [{ kind: "text" as const, text: turn.text }] : []),
    ];
  };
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
        const toolName = typeof frame.tool === "string" ? frame.tool : "";
        const toolInput =
          frame.input && typeof frame.input === "object" && !Array.isArray(frame.input)
            ? (frame.input as Record<string, unknown>)
            : {};
        if (toolName === "ticket_update" && typeof toolInput.status === "string" && toolInput.status.trim()) {
          activeTurn.calledTicketUpdate = true;
        }
        if (toolName === "ticket_comment") activeTurn.calledTicketComment = true;
        await handleDaemonTeam({
          prisma,
          events,
          jobs,
          onTicketChange,
          onTicketToolCalled: (tool) => {
            if (tool === "ticket_update") activeTurn.calledTicketUpdate = true;
            if (tool === "ticket_comment") activeTurn.calledTicketComment = true;
          },
          push: (id: string, payload: Record<string, unknown>) => machines.push(id, payload),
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
        const input =
          typeof frame.input === "number" && Number.isFinite(frame.input)
            ? Math.max(0, Math.round(frame.input))
            : 0;
        const output =
          typeof frame.output === "number" && Number.isFinite(frame.output)
            ? Math.max(0, Math.round(frame.output))
            : 0;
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
        const rawTool = prior?.rawTool ?? frame.title;
        turn.tools.set(frame.itemId, {
          rawTool,
          label: prior?.label ?? formatDaemonToolName(frame.title),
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
let boundTeamGateway: TeamDaemonGateway | null = null;

export type DaemonRunStop = { deviceId: string; deviceTurnId: string; threadId: string };

export function bindDaemonMachines(
  machines: ReturnType<typeof startDaemonMachines>,
  teamGateway?: TeamDaemonGateway,
) {
  boundMachines = machines;
  if (teamGateway) boundTeamGateway = teamGateway;
}

export function notifyTeamDaemonSteering(runId: string) {
  void boundTeamGateway?.notifySteering(runId).catch(() => undefined);
}

export function cancelDaemonTurn(run: DaemonRunStop) {
  void boundMachines
    ?.cancel(run.deviceId, run.threadId, run.deviceTurnId)
    .catch((error) => getLogger().error("cancel daemon turn", error));
}

export async function pushTicketWorktreeCleanup(
  prisma: PrismaClient,
  ticket: TicketWorktreeRecord,
  machines: ReturnType<typeof startDaemonMachines> | null = boundMachines,
): Promise<boolean> {
  return dispatchTicketWorktreeCleanup(prisma, ticket, machines);
}

async function resolveAccessibleCloudMachine(
  machines: ReturnType<typeof startDaemonMachines>,
  userId: string,
  machineId: string,
) {
  const store = machines.store as typeof machines.store & {
    canAccessMachine?: (u: string, m: string) => ReturnType<typeof machines.store.getMachine>;
  };
  const machine =
    typeof store.canAccessMachine === "function"
      ? await store.canAccessMachine(userId, machineId)
      : await store.getMachine(machineId).then((m) => (m && m.userId === userId ? m : null));
  return machine && machine.kind === "cloud" ? machine : null;
}

export function mountDaemonMachines(
  app: Hono,
  machines: ReturnType<typeof startDaemonMachines>,
  session: (request: Request) => Promise<{ userId: string; sessionId?: string } | null>,
  prisma: PrismaClient,
  cloudSandboxes?: CloudSandboxManager,
  boardEvents?: BoardEvents,
  teamGateway?: TeamDaemonGateway,
) {
  if (teamGateway) {
    teamGateway.mount(app, session);
  }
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
    const machine = teamGateway
      ? await issueTeamDaemonToken(prisma, { userId: user.userId, name })
      : await machines.issue(name, user.userId);
    const url = new URL(callback);
    url.searchParams.set("token", machine.token);
    return c.json({ callback: url.toString() });
  });
  app.post("/api/machines/revoke-token", async (c) => {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(c.req.header("authorization") ?? "")?.[1];
    if (!token) return c.json({ error: "sign in first" }, 401);
    await runAsSystem("revoke a desktop machine token", () => machines.store.revokeToken(token));
    return c.json({ ok: true });
  });
  app.get("/api/machines", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const [list, pins] = await runAsSystem("list connected machines and their bindings", () =>
      Promise.all([machines.list(user.userId), machines.assignments(user.userId)]),
    );
    if (teamGateway && list.length > 0) {
      const runtimesByMachine = await teamGateway.listMachineRuntimes(list.map((m) => m.id));
      for (const machine of list) {
        const teamRuntimes = runtimesByMachine.get(machine.id);
        if (!teamRuntimes?.length) continue;
        const anyOnline = teamRuntimes.some((r) => r.online);
        if (anyOnline) {
          machine.online = true;
          machine.status = "running";
        }
        const existingIds = new Set((machine.agents ?? []).map((a) => a.id));
        const merged = [...(machine.agents ?? [])];
        for (const rt of teamRuntimes) {
          if (existingIds.has(rt.id)) continue;
          existingIds.add(rt.id);
          merged.push({
            id: rt.id,
            ...(rt.version ? { version: rt.version } : {}),
          });
        }
        machine.agents = merged;
      }
    }
    return c.json({ machines: list, pins });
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
      return c.json({ error: "云沙箱服务未启用" }, 501);
    }
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      provider?: unknown;
      gui?: unknown;
      repoUrl?: unknown;
      spaceId?: unknown;
    } | null;
    const name = typeof body?.name === "string" ? body.name : undefined;
    const provider = isCloudSandboxProviderId(body?.provider) ? body.provider : undefined;
    const gui = body?.gui === true;
    const repoUrl = typeof body?.repoUrl === "string" ? body.repoUrl : undefined;
    let spaceId: string | null = null;
    if (typeof body?.spaceId === "string" && body.spaceId.trim()) {
      const member = await runAsSystem("verify space membership for shared cloud sandbox", () =>
        prisma.spaceMember.findFirst({
          where: { userId: user.userId, spaceId: body.spaceId as string },
          select: { spaceId: true },
        }),
      );
      if (!member) return c.json({ error: "无权在该空间创建共享云沙箱" }, 403);
      spaceId = member.spaceId;
    }
    try {
      const created = await runAsSystem("create cloud sandbox machine", () =>
        cloudSandboxes.createCloudSandbox(user.userId, { name, provider, gui, repoUrl, spaceId }),
      );
      return c.json({ machine: created }, 201);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "创建云沙箱失败" },
        500,
      );
    }
  });
  app.post("/api/machines/:machineId/sharing", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const machineId = c.req.param("machineId");
    const body = (await c.req.json().catch(() => null)) as { spaceId?: unknown } | null;
    const spaceId =
      typeof body?.spaceId === "string" && body.spaceId.trim() ? body.spaceId.trim() : null;
    const ok = await runAsSystem("update daemon machine space sharing", () =>
      machines.store.setSpaceSharing(user.userId, machineId, spaceId),
    );
    if (!ok) return c.json({ error: "Machine not found or forbidden" }, 404);
    return c.json({ ok: true, spaceId });
  });
  app.get("/api/machines/:machineId/logs", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    if (!cloudSandboxes) return c.json({ error: "云沙箱未启用" }, 501);
    const machineId = c.req.param("machineId");
    const machine = await runAsSystem("verify cloud machine access for logs", () =>
      resolveAccessibleCloudMachine(machines, user.userId, machineId),
    );
    if (!machine) return c.json({ error: "Cloud machine not found" }, 404);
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
    const machine = await runAsSystem("verify cloud machine access for wake", () =>
      resolveAccessibleCloudMachine(machines, user.userId, machineId),
    );
    if (!machine) return c.json({ error: "Cloud machine not found" }, 404);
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
    const machine = await runAsSystem("verify cloud machine access for sleep", () =>
      resolveAccessibleCloudMachine(machines, user.userId, machineId),
    );
    if (!machine) return c.json({ error: "Cloud machine not found" }, 404);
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
  app.delete("/api/machines/:machineId", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const machineId = c.req.param("machineId");
    const target = await runAsSystem("load machine before revoke", () =>
      machines.store.getMachine(machineId),
    );
    const targetRuntimes =
      teamGateway && typeof prisma.daemonRuntime?.findMany === "function"
        ? await runAsSystem("list machine runtimes before revoke", () =>
            prisma.daemonRuntime.findMany({
              where: { machineId },
              select: { id: true },
            }),
          )
        : [];
    if (!(await machines.store.revoke(user.userId, machineId))) {
      return c.json({ error: "Machine not found" }, 404);
    }
    if (teamGateway) {
      for (const rt of targetRuntimes) {
        teamGateway.wsHub.notifyRuntimeGone(rt.id);
      }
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
    const owned = await runAsSystem("verify machine access for probe", () =>
      machines.list(user.userId),
    );
    const target = owned.find((m) => m.id === machineId);
    if (!target) return c.json({ error: "Machine not found" }, 404);
    const membership =
      typeof prisma.spaceMember?.findFirst === "function"
        ? await runAsSystem("resolve space for durable probe command", () =>
            prisma.spaceMember.findFirst({
              where: { userId: user.userId },
              select: { spaceId: true },
            }),
          )
        : null;
    const sent =
      membership?.spaceId && typeof machines.enqueueControl === "function"
        ? await runAsSystem("enqueue durable probe command", () =>
            machines.enqueueControl(machineId, membership.spaceId, "probe", {}, 30_000),
          )
        : machines.push(machineId, { type: "probe" });
    return c.json({ ok: true, sent });
  });
  mountDaemonWorktreeRoutes(app, { machines, session, prisma, boardEvents });
  mountDaemonBotRoutes(app, { machines, session, prisma });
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
