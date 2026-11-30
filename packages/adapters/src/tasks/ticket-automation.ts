import type { BoardWorkflow } from "@rakazo/contracts";
import {
  isTicketCompletedStatus,
  normalizeBoardWorkflow,
  resolveTicketWorkflow,
  resolveWorkflowNextStatusKey,
} from "@rakazo/contracts";
import type { BoardEvents, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  ensureBoard,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { TicketChangeNotifier } from "./ticket-changes.js";
import { commentTicket, updateTicket } from "./ticket-tools.js";

export const MAX_AUTO_ADVANCE_HOPS = 6;
const MAX_FALLBACK_COMMENT_CHARS = 3_500;

function readProps(raw: unknown): Record<string, string | number | boolean | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean" ||
      val === null
    ) {
      out[key] = val;
    }
  }
  return out;
}

function resolveWorkflow(
  board: { workflowConfig?: unknown },
  projectId: string | null | undefined,
): BoardWorkflow {
  const base = normalizeBoardWorkflow(board.workflowConfig);
  return resolveTicketWorkflow(base, projectId);
}

/**
 * Transitions a ticket from `todo` -> `doing` as soon as a Bot starts executing it,
 * so the Kanban board reflects live work automatically.
 */
export async function markTicketDoingOnRunStart(
  deps: { prisma: PrismaClient; boardEvents?: BoardEvents },
  input: { spaceId: string; ticketId: string },
): Promise<boolean> {
  if (!deps.prisma.ticket?.findFirst || !deps.prisma.ticket?.update) return false;
  const ticket = await deps.prisma.ticket
    .findFirst({
      where: { id: input.ticketId, spaceId: input.spaceId },
      select: {
        id: true,
        boardId: true,
        status: true,
        projectId: true,
        board: { select: { workflowConfig: true } },
      },
    })
    .catch(() => null);
  if (!ticket || ticket.status !== "todo") return false;
  const workflow = resolveWorkflow(ticket.board, ticket.projectId);
  if (!workflow.statuses.some((s) => s.key === "doing")) return false;
  await deps.prisma.ticket
    .update({
      where: { id: ticket.id },
      data: { status: "doing" },
    })
    .catch(() => undefined);
  await deps.boardEvents
    ?.notify(input.spaceId, { boardId: ticket.boardId, ticketId: ticket.id })
    .catch(() => undefined);
  return true;
}

/**
 * Records a lightweight status notification in the ticket's originating chat thread
 * (or the assignee bot's DM thread) without triggering a new bot run.
 */
export async function notifyTicketChatBridge(
  deps: { prisma: PrismaClient; events?: Pick<ThreadEvents, "append" | "notify"> },
  input: {
    spaceId: string;
    ticketId: string;
    eventKind: "waiting_input" | "failed" | "subissues_done" | "completed";
    detail?: string;
    botId?: string | null;
  },
): Promise<boolean> {
  if (!deps.prisma.ticket?.findFirst || !deps.events) return false;
  const ticket = await deps.prisma.ticket
    .findFirst({
      where: { id: input.ticketId, spaceId: input.spaceId },
      select: {
        id: true,
        number: true,
        title: true,
        status: true,
        threadId: true,
        sourceThreadId: true,
        assigneeBotId: true,
        createdByUserId: true,
        customProperties: true,
        board: { select: { ticketPrefix: true } },
      },
    })
    .catch(() => null);
  if (!ticket) return false;

  const props = readProps(ticket.customProperties);
  const explicitSourceThreadId =
    (typeof ticket.sourceThreadId === "string" && ticket.sourceThreadId.trim()
      ? ticket.sourceThreadId.trim()
      : null) ??
    (typeof props._sourceThreadId === "string" && props._sourceThreadId.trim()
      ? props._sourceThreadId.trim()
      : null);
  let targetThreadId = explicitSourceThreadId;

  const speakerBotId = input.botId ?? ticket.assigneeBotId;
  if (!targetThreadId && speakerBotId && deps.prisma.bot?.findFirst) {
    const bot = await deps.prisma.bot
      .findFirst({
        where: { id: speakerBotId, spaceId: input.spaceId },
        select: { thread: { select: { id: true } } },
      })
      .catch(() => null);
    targetThreadId = bot?.thread?.id ?? null;
  }
  if (!targetThreadId || targetThreadId === ticket.threadId) return false;

  // Ensure the target thread belongs to this space, and for explicit `_sourceThreadId`
  // never allow delivering into another member's private DM thread in a shared space.
  const thread = deps.prisma.thread?.findFirst
    ? await deps.prisma.thread
        .findFirst({
          where: { id: targetThreadId, spaceId: input.spaceId },
          select: { id: true, botId: true, groupId: true, userId: true },
        })
        .catch(() => null)
    : { id: targetThreadId, botId: speakerBotId, groupId: null, userId: ticket.createdByUserId };
  if (!thread) return false;
  if (
    explicitSourceThreadId &&
    thread.groupId === null &&
    ticket.createdByUserId &&
    thread.userId &&
    thread.userId !== ticket.createdByUserId
  ) {
    return false;
  }

  const ref = `${ticket.board.ticketPrefix}-${ticket.number}`;
  const link = `[${ref} ${ticket.title}](/app/board/${encodeURIComponent(ref)})`;
  const cleanDetail = input.detail?.trim() ? input.detail.trim().slice(0, 600) : "";

  const text =
    input.eventKind === "waiting_input"
      ? `⏸ 工单 ${link} 正在等待你的确认或回复：${cleanDetail || "请前往看板查看并审批。"}`
      : input.eventKind === "failed"
        ? `❌ 工单 ${link} 执行失败：${cleanDetail || "请前往看板查看错误详情。"}`
        : input.eventKind === "subissues_done"
          ? `✅ 工单 ${link} 的所有子工单已全部完成，已自动唤醒负责 Bot 进行汇总验收。${cleanDetail ? `\n\n${cleanDetail}` : ""}`
          : `🎉 工单 ${link} 已完成交付。${cleanDetail ? `\n\n${cleanDetail}` : ""}`;

  const effectiveBotId = speakerBotId ?? thread.botId ?? undefined;
  const blocks = [{ kind: "text" as const, text }];

  try {
    const eventSeq = await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
      const message = await createThreadMessageInTransaction(tx, {
        threadId: thread.id,
        role: "bot",
        botId: effectiveBotId,
        blocks,
      });
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: thread.id,
        botId: effectiveBotId ?? "",
        type: "thread.message.created",
        payload: {
          messageId: message.id,
          seq: message.seq,
          role: "bot",
          botId: effectiveBotId,
          blocks,
        },
      });
      return event.seq;
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
    await deps.events.notify(thread.id, eventSeq).catch(() => undefined);
    return true;
  } catch (error) {
    getLogger().debug("ticket chat bridge notification skipped", {
      ticketId: input.ticketId,
      targetThreadId: thread.id,
      error,
    });
    return false;
  }
}

/**
 * Automates post-run ticket bookkeeping after a Bot finishes a Daemon turn on an Issue:
 * 1. Writes a fallback progress/result or error comment if the Bot didn't call `ticket_comment`.
 * 2. Advances the ticket to the next workflow step if the run succeeded, the Bot didn't call
 *    `ticket_update`, no AskCard is pending, and the hop guard has not been exceeded.
 * 3. Sends a lightweight chat notification on failure or terminal completion.
 */
export async function handleTicketRunCompleted(
  deps: {
    prisma: PrismaClient;
    onTicketChange?: TicketChangeNotifier;
    events?: Pick<ThreadEvents, "append" | "notify">;
  },
  input: {
    spaceId: string;
    ticketId: string;
    botId: string;
    userId: string;
    ok: boolean;
    text: string;
    error?: string;
    calledTicketUpdate: boolean;
    calledTicketComment: boolean;
    hasPendingAsk: boolean;
  },
): Promise<{
  commented: boolean;
  advancedTo?: string;
}> {
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const ticket = await deps.prisma.ticket.findFirst({
    where: { id: input.ticketId, spaceId: input.spaceId, boardId: board.id },
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      projectId: true,
      customProperties: true,
    },
  });
  if (!ticket) return { commented: false };

  let commented = false;
  const trimmedText = input.text.trim();
  if (!input.calledTicketComment) {
    if (input.ok && trimmedText) {
      const body =
        trimmedText.length > MAX_FALLBACK_COMMENT_CHARS
          ? `${trimmedText.slice(0, MAX_FALLBACK_COMMENT_CHARS - 3)}...`
          : trimmedText;
      const res = await commentTicket(
        { prisma: deps.prisma, onTicketChange: deps.onTicketChange },
        {
          spaceId: input.spaceId,
          botId: input.botId,
          id: ticket.id,
          body,
        },
      );
      commented = !("error" in res);
    } else if (!input.ok) {
      const errMsg = input.error?.trim() || "执行异常中断";
      const res = await commentTicket(
        { prisma: deps.prisma, onTicketChange: deps.onTicketChange },
        {
          spaceId: input.spaceId,
          botId: input.botId,
          id: ticket.id,
          body: `执行失败：${errMsg}`,
        },
      );
      commented = !("error" in res);
    }
  }

  if (!input.ok) {
    await notifyTicketChatBridge(deps, {
      spaceId: input.spaceId,
      ticketId: ticket.id,
      eventKind: "failed",
      detail: input.error || trimmedText,
      botId: input.botId,
    });
    return { commented };
  }

  const workflow = resolveWorkflow(board, ticket.projectId);
  const props = readProps(ticket.customProperties);
  const currentHops =
    typeof props._autoAdvanceHops === "number" && Number.isFinite(props._autoAdvanceHops)
      ? Math.max(0, Math.floor(props._autoAdvanceHops))
      : 0;

  let advancedTo: string | undefined;
  if (
    !input.calledTicketUpdate &&
    !input.hasPendingAsk &&
    ticket.status !== "backlog" &&
    ticket.status !== "blocked" &&
    !isTicketCompletedStatus(ticket.status, workflow) &&
    currentHops < MAX_AUTO_ADVANCE_HOPS
  ) {
    const nextStatus = resolveWorkflowNextStatusKey(workflow, ticket.status);
    if (nextStatus && nextStatus !== ticket.status) {
      const updated = await updateTicket(
        { prisma: deps.prisma, onTicketChange: deps.onTicketChange },
        {
          spaceId: input.spaceId,
          botId: input.botId,
          userId: input.userId,
          id: ticket.id,
          status: nextStatus,
          skipCompletedChatNotify: true,
          customProperties: {
            ...props,
            _autoAdvanceHops: currentHops + 1,
          } as Prisma.InputJsonObject & Record<string, string | number | boolean | null>,
        },
      );
      if (!("error" in updated)) {
        advancedTo = nextStatus;
      }
    }
  }

  // Notify chat if the ticket ended up in a completed status. When the Bot explicitly
  // called `ticket_update(status: "done")` on a ticket with `_sourceThreadId`, `updateTicket`
  // already dispatched the cross-thread completion notification, so skip duplicating it here.
  const hasExplicitSourceThread =
    typeof props._sourceThreadId === "string" && props._sourceThreadId.trim().length > 0;
  const finalStatus = advancedTo ?? ticket.status;
  if (
    isTicketCompletedStatus(finalStatus, workflow) &&
    (!input.calledTicketUpdate || !hasExplicitSourceThread)
  ) {
    await notifyTicketChatBridge(deps, {
      spaceId: input.spaceId,
      ticketId: ticket.id,
      eventKind: "completed",
      detail: trimmedText.slice(0, 320),
      botId: input.botId,
    });
  }

  return { commented, advancedTo };
}

/**
 * Records the Git Worktree branch/path/diff summary reported by Daemon on a ticket's metadata
 * so the Board UI can display the active branch, diff count, and offer one-click cleanup.
 */
export async function recordTicketWorktreeMetadata(
  deps: { prisma: PrismaClient; boardEvents?: BoardEvents },
  input: {
    spaceId: string;
    ticketId: string;
    branch: string;
    worktreePath?: string;
    machineId?: string;
    changedFiles?: number;
    summary?: string;
  },
): Promise<void> {
  if (!deps.prisma.ticket?.findFirst || !deps.prisma.ticket?.update) return;
  const ticket = await deps.prisma.ticket
    .findFirst({
      where: { id: input.ticketId, spaceId: input.spaceId },
      select: {
        id: true,
        boardId: true,
        customProperties: true,
        worktreeBranch: true,
        worktreePath: true,
        worktreeMachineId: true,
        worktreeChangedFiles: true,
        worktreeSummary: true,
      },
    })
    .catch(() => null);
  if (!ticket) return;
  const props = readProps(ticket.customProperties);
  const changedFiles =
    typeof input.changedFiles === "number" && Number.isFinite(input.changedFiles)
      ? Math.max(0, Math.floor(input.changedFiles))
      : undefined;
  const summary = input.summary !== undefined ? input.summary.slice(0, 400) : undefined;
  const nextProps: Record<string, string | number | boolean | null> = {
    ...props,
    _worktreeBranch: input.branch,
    ...(input.worktreePath ? { _worktreePath: input.worktreePath } : {}),
    ...(input.machineId ? { _worktreeMachineId: input.machineId } : {}),
    ...(changedFiles !== undefined ? { _worktreeChangedFiles: changedFiles } : {}),
    ...(summary !== undefined ? { _worktreeSummary: summary } : {}),
  };
  const unchanged =
    props._worktreeBranch === nextProps._worktreeBranch &&
    props._worktreePath === nextProps._worktreePath &&
    props._worktreeMachineId === nextProps._worktreeMachineId &&
    props._worktreeChangedFiles === nextProps._worktreeChangedFiles &&
    props._worktreeSummary === nextProps._worktreeSummary &&
    ticket.worktreeBranch === input.branch &&
    (!input.worktreePath || ticket.worktreePath === input.worktreePath) &&
    (!input.machineId || ticket.worktreeMachineId === input.machineId) &&
    (changedFiles === undefined || ticket.worktreeChangedFiles === changedFiles) &&
    (summary === undefined || ticket.worktreeSummary === summary);
  if (unchanged) {
    return;
  }
  await deps.prisma.ticket
    .update({
      where: { id: ticket.id },
      data: {
        customProperties: nextProps,
        worktreeBranch: input.branch,
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        ...(input.machineId ? { worktreeMachineId: input.machineId } : {}),
        ...(changedFiles !== undefined ? { worktreeChangedFiles: changedFiles } : {}),
        ...(summary !== undefined ? { worktreeSummary: summary } : {}),
      },
    })
    .catch(() => undefined);
  await deps.boardEvents
    ?.notify(input.spaceId, { boardId: ticket.boardId, ticketId: ticket.id })
    .catch(() => undefined);
}

/**
 * Clears `_worktree*` metadata fields and first-class columns from a ticket after cleanup.
 */
export async function clearTicketWorktreeMetadata(
  deps: { prisma: PrismaClient; boardEvents?: BoardEvents },
  input: { spaceId: string; ticketId: string },
): Promise<boolean> {
  if (!deps.prisma.ticket?.findFirst || !deps.prisma.ticket?.update) return false;
  const ticket = await deps.prisma.ticket
    .findFirst({
      where: { id: input.ticketId, spaceId: input.spaceId },
      select: {
        id: true,
        boardId: true,
        customProperties: true,
        worktreeBranch: true,
        worktreePath: true,
        worktreeMachineId: true,
      },
    })
    .catch(() => null);
  if (!ticket) return false;
  const props = readProps(ticket.customProperties);
  const nextProps: Record<string, string | number | boolean | null> = {};
  let removed = Boolean(ticket.worktreeBranch || ticket.worktreePath || ticket.worktreeMachineId);
  for (const [k, v] of Object.entries(props)) {
    if (
      k === "_worktreeBranch" ||
      k === "_worktreePath" ||
      k === "_worktreeMachineId" ||
      k === "_worktreeChangedFiles" ||
      k === "_worktreeSummary"
    ) {
      removed = true;
      continue;
    }
    nextProps[k] = v;
  }
  if (!removed) return false;
  await deps.prisma.ticket
    .update({
      where: { id: ticket.id },
      data: {
        customProperties: nextProps,
        worktreeBranch: null,
        worktreePath: null,
        worktreeMachineId: null,
        worktreeChangedFiles: null,
        worktreeSummary: null,
      },
    })
    .catch(() => undefined);
  await deps.boardEvents
    ?.notify(input.spaceId, { boardId: ticket.boardId, ticketId: ticket.id })
    .catch(() => undefined);
  return true;
}
