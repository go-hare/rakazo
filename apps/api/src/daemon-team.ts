import type { JobPublisher } from "@rakazo/adapter-kit";
import type { TicketChangeNotifier } from "@rakazo/adapters";
import {
  commentTicket,
  createTicket,
  getTicket,
  handoffToGroupBot,
  listBoardTickets,
  messageBot,
  updateTicket,
} from "@rakazo/adapters";
import { BotMessageIntent } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";

const TEAM_TOOLS = new Set([
  "list_fleet",
  "message_bot",
  "handoff_to_bot",
  "board_tickets",
  "ticket_get",
  "ticket_create",
  "ticket_update",
  "ticket_comment",
]);
const FLEET_BOT_LIMIT = 40;
const FLEET_GROUP_LIMIT = 20;

export async function executeDaemonTeamToolForRun(input: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify">;
  jobs?: JobPublisher;
  onTicketChange?: TicketChangeNotifier;
  onTicketToolCalled?: (tool: "ticket_update" | "ticket_comment") => void;
  runId: string;
  tool: string;
  args: Record<string, unknown>;
  deliveryKey?: string;
}): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (!TEAM_TOOLS.has(input.tool)) {
    return { ok: false, error: `Unknown team tool: ${input.tool}` };
  }
  try {
    const run = await input.prisma.run.findFirst({
      where: { id: input.runId, status: "running" },
      select: {
        id: true,
        spaceId: true,
        threadId: true,
        ticketId: true,
        botId: true,
        userId: true,
        sourceMessageId: true,
        leaseOwner: true,
        leaseFence: true,
        bot: { select: { name: true } },
        thread: { select: { groupId: true } },
      },
    });
    if (!run?.bot) {
      return { ok: false, error: "No active run" };
    }
    const text = await runTeamTool(input, run, input.tool, {
      ...input.args,
      ...(input.deliveryKey ? { deliveryKey: input.deliveryKey } : {}),
    });
    if (
      input.tool === "ticket_update" &&
      typeof input.args.status === "string" &&
      input.args.status.trim()
    ) {
      input.onTicketToolCalled?.("ticket_update");
    } else if (input.tool === "ticket_comment") {
      input.onTicketToolCalled?.("ticket_comment");
    }
    return { ok: true, text };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function handleDaemonTeam(input: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify">;
  jobs?: JobPublisher;
  onTicketChange?: TicketChangeNotifier;
  onTicketToolCalled?: (tool: "ticket_update" | "ticket_comment") => void;
  push: (machineId: string, frame: Record<string, unknown>) => boolean;
  frame: Record<string, unknown>;
}): Promise<void> {
  const machineId = stringOf(input.frame.machineId);
  const threadId = stringOf(input.frame.threadId);
  const turnId = stringOf(input.frame.turnId);
  const requestId = stringOf(input.frame.requestId);
  const tool = stringOf(input.frame.tool);
  if (!machineId || !threadId || !turnId || !requestId || !tool) return;
  const reply = (ok: boolean, text: string) =>
    input.push(machineId, {
      type: "team_result",
      threadId,
      turnId,
      requestId,
      ok,
      text,
    });
  if (!TEAM_TOOLS.has(tool)) {
    reply(false, `Unknown team tool: ${tool}`);
    return;
  }
  const args =
    input.frame.input && typeof input.frame.input === "object" && !Array.isArray(input.frame.input)
      ? (input.frame.input as Record<string, unknown>)
      : {};
  try {
    const run = await input.prisma.run.findFirst({
      where: { deviceId: machineId, deviceTurnId: turnId, status: "running" },
      select: {
        id: true,
        spaceId: true,
        threadId: true,
        ticketId: true,
        botId: true,
        userId: true,
        sourceMessageId: true,
        leaseOwner: true,
        leaseFence: true,
        bot: { select: { name: true } },
        thread: { select: { groupId: true } },
      },
    });
    if (!run?.bot) {
      reply(false, "No active turn");
      return;
    }
    if (run.threadId !== threadId) {
      reply(false, "Turn does not match this chat");
      return;
    }
    const text = await runTeamTool(input, run, tool, { ...args, deliveryKey: requestId });
    if (tool === "ticket_update" && typeof args.status === "string" && args.status.trim()) {
      input.onTicketToolCalled?.("ticket_update");
    } else if (tool === "ticket_comment") {
      input.onTicketToolCalled?.("ticket_comment");
    }
    reply(true, text);
  } catch (error) {
    reply(false, error instanceof Error ? error.message : String(error));
  }
}

async function runTeamTool(
  input: {
    prisma: PrismaClient;
    events: Pick<ThreadEvents, "append" | "notify">;
    jobs?: JobPublisher;
    onTicketChange?: TicketChangeNotifier;
  },
  run: {
    id: string;
    spaceId: string;
    threadId: string;
    ticketId?: string | null;
    botId: string;
    userId: string;
    sourceMessageId: string | null;
    leaseOwner?: string | null;
    leaseFence?: number | null;
    bot: { name: string };
    thread: { groupId: string | null } | null;
  },
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (tool === "list_fleet") return JSON.stringify(await listTeammates(input.prisma, run));
  if (
    tool === "board_tickets" ||
    tool === "ticket_get" ||
    tool === "ticket_create" ||
    tool === "ticket_update" ||
    tool === "ticket_comment"
  ) {
    return runTicketTool(input, run, tool, args);
  }
  if (!input.jobs) throw new Error("Team actions are unavailable on this server.");
  const deps = {
    prisma: input.prisma,
    events: input.events as ThreadEvents,
    jobs: input.jobs,
    ...(run.leaseOwner && typeof run.leaseFence === "number"
      ? { runLease: { runId: run.id, owner: run.leaseOwner, fence: run.leaseFence } }
      : {}),
  };
  const sender = { id: run.botId, name: run.bot.name };
  if (tool === "message_bot") {
    const message = stringOf(args.message)?.trim() ?? "";
    const sent = await messageBot(deps, run, sender, {
      bot_id: stringOf(args.bot_id),
      confirm_name: stringOf(args.confirm_name),
      message,
      intent: intentOf(args.intent),
      deliveryKey: stringOf(args.deliveryKey) ?? undefined,
    });
    if (!sent.ok) throw new Error(sent.error);
    return JSON.stringify({
      ok: true,
      botId: sent.botId,
      name: sent.name,
      note: sent.note,
    });
  }
  const groupId = stringOf(args.group_id)?.trim() || run.thread?.groupId;
  if (!groupId) throw new Error("group_id is required outside a group chat");
  const handed = await handoffToGroupBot(deps, run, groupId, {
    bot_id: stringOf(args.bot_id),
    confirm_name: stringOf(args.confirm_name),
    message: stringOf(args.message)?.trim() ?? "",
    deliveryKey: stringOf(args.deliveryKey) ?? undefined,
  });
  if ("error" in handed) throw new Error(handed.error);
  return JSON.stringify(handed);
}

async function listTeammates(
  prisma: PrismaClient,
  run: { spaceId: string; botId: string },
): Promise<{ bots: Array<{ id: string; name: string; description: string }>; groups: unknown[] }> {
  const [bots, groups] = await Promise.all([
    prisma.bot.findMany({
      where: { spaceId: run.spaceId, archivedAt: null },
      select: { id: true, name: true, description: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: FLEET_BOT_LIMIT + 1,
    }),
    prisma.chatGroup.findMany({
      where: { spaceId: run.spaceId, archivedAt: null },
      select: {
        id: true,
        name: true,
        members: {
          where: { bot: { archivedAt: null } },
          select: { bot: { select: { id: true, name: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: FLEET_GROUP_LIMIT + 1,
    }),
  ]);
  return {
    bots: bots.slice(0, FLEET_BOT_LIMIT).map((bot) => ({
      id: bot.id,
      name: bot.name,
      description: bot.description,
    })),
    groups: groups.slice(0, FLEET_GROUP_LIMIT).map((group) => ({
      id: group.id,
      name: group.name,
      members: group.members.map((member) => ({
        id: member.bot.id,
        name: member.bot.name,
      })),
    })),
  };
}

async function runTicketTool(
  input: {
    prisma: PrismaClient;
    onTicketChange?: TicketChangeNotifier;
  },
  run: {
    spaceId: string;
    threadId?: string;
    ticketId?: string | null;
    botId: string;
    userId: string;
  },
  tool: string,
  args: Record<string, unknown>,
): Promise<string> {
  const deps = {
    prisma: input.prisma,
    onTicketChange: input.onTicketChange,
  };
  if (tool === "board_tickets") {
    const result = await listBoardTickets(deps, {
      spaceId: run.spaceId,
      status: stringOf(args.status),
      assigneeBotId: stringOf(args.ownerBotId),
      projectId: stringOf(args.projectId),
      cursor: stringOf(args.cursor),
    });
    if ("error" in result) throw new Error(result.error);
    return JSON.stringify(result);
  }
  if (tool === "ticket_get") {
    const result = await getTicket(deps, {
      spaceId: run.spaceId,
      ref: stringOf(args.ref) ?? "",
    });
    if ("error" in result) throw new Error(result.error);
    return JSON.stringify(result);
  }
  if (tool === "ticket_create") {
    const parentRaw = stringOf(args.parentTicketId);
    const parentTicketId = parentRaw ? await resolveTicketId(deps, run.spaceId, parentRaw) : undefined;
    const labels = Array.isArray(args.labels)
      ? args.labels.filter((item): item is string => typeof item === "string")
      : undefined;
    const rawCustomProperties =
      args.customProperties && typeof args.customProperties === "object" && !Array.isArray(args.customProperties)
        ? (args.customProperties as Record<string, string | number | boolean | null>)
        : undefined;
    // Automatically link chat-created tickets back to their originating DM/Group thread
    // via first-class `sourceThreadId` so completion/waiting notifications post back cleanly.
    const sourceThreadId = !run.ticketId && run.threadId ? run.threadId : undefined;
    const result = await createTicket(deps, {
      spaceId: run.spaceId,
      botId: run.botId,
      userId: run.userId,
      title: stringOf(args.title) ?? "",
      description: args.description !== undefined ? String(args.description) : undefined,
      status: stringOf(args.status),
      priority: stringOf(args.priority),
      dueDate: args.dueDate !== undefined ? (args.dueDate === null ? null : String(args.dueDate)) : undefined,
      labels,
      projectId: args.projectId === null ? null : stringOf(args.projectId),
      customProperties: rawCustomProperties,
      parentTicketId,
      sourceThreadId,
      ownerBotId: stringOf(args.ownerBotId),
    });
    if ("error" in result) throw new Error(result.error);
    const dispatched =
      Boolean(result.ticket.assigneeBotId) &&
      result.ticket.status !== "backlog" &&
      result.ticket.status !== "done" &&
      result.ticket.status !== "closed" &&
      result.ticket.status !== "cancelled" &&
      (result.ticket.assigneeBotId !== run.botId || Boolean(sourceThreadId));
    return JSON.stringify({
      ...result,
      ...(dispatched
        ? {
            dispatched: true,
            note: "Ticket has been created and dispatched asynchronously in its own isolated background ticket thread. Do NOT execute the ticket work inline in this chat turn; simply confirm the ticket reference to the user and stop.",
          }
        : {}),
    });
  }
  const rawId = stringOf(args.id) ?? stringOf(args.ref) ?? "";
  const id = await resolveTicketId(deps, run.spaceId, rawId);
  if (tool === "ticket_update") {
    const parentRaw =
      args.parentTicketId === null ? null : stringOf(args.parentTicketId);
    const parentTicketId =
      parentRaw === null
        ? null
        : parentRaw
          ? await resolveTicketId(deps, run.spaceId, parentRaw)
          : undefined;
    const labels = Array.isArray(args.labels)
      ? args.labels.filter((item): item is string => typeof item === "string")
      : undefined;
    const customProperties =
      args.customProperties && typeof args.customProperties === "object" && !Array.isArray(args.customProperties)
        ? (args.customProperties as Record<string, string | number | boolean | null>)
        : undefined;
    const result = await updateTicket(deps, {
      spaceId: run.spaceId,
      botId: run.botId,
      userId: run.userId,
      id,
      title: args.title !== undefined ? String(args.title) : undefined,
      description: args.description !== undefined ? String(args.description) : undefined,
      priority: stringOf(args.priority),
      status: stringOf(args.status),
      dueDate: args.dueDate !== undefined ? (args.dueDate === null ? null : String(args.dueDate)) : undefined,
      labels,
      projectId: args.projectId === null ? null : stringOf(args.projectId),
      customProperties,
      parentTicketId,
      ownerBotId: args.ownerBotId === null ? null : stringOf(args.ownerBotId),
      sourceThreadId: run.threadId,
    });
    if ("error" in result) throw new Error(result.error);
    return JSON.stringify(result);
  }
  const result = await commentTicket(deps, {
    spaceId: run.spaceId,
    botId: run.botId,
    userId: run.userId,
    id,
    body: stringOf(args.body) ?? "",
  });
  if ("error" in result) throw new Error(result.error);
  return JSON.stringify(result);
}

async function resolveTicketId(
  deps: { prisma: PrismaClient; onTicketChange?: TicketChangeNotifier },
  spaceId: string,
  rawIdOrRef: string,
): Promise<string> {
  const trimmed = rawIdOrRef.trim();
  if (!trimmed || !/^[A-Za-z]+-\d+$/.test(trimmed)) return trimmed;
  const found = await getTicket(deps, { spaceId, ref: trimmed });
  return "error" in found ? trimmed : found.ticket.id;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function intentOf(value: unknown) {
  const parsed = BotMessageIntent.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
