import type { BoardWorkflow, TicketStatus } from "@rakazo/contracts";
import {
  buildWorkflowHandoffPrompt,
  CommentTicketInput,
  CreateTicketInput,
  isTicketCompletedStatus,
  normalizeBoardWorkflow,
  resolveTicketWorkflow,
  TicketStatusSchema,
  UpdateTicketInput,
} from "@rakazo/contracts";
import { sliceWellFormed } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  allocateTicketNumber,
  ensureBoard,
  findTicket,
  listTicketComments,
  toTicketCommentDto,
  toTicketDto,
} from "@rakazo/db";
import type { TicketChangeNotifier } from "./ticket-changes.js";

type TicketToolDeps = {
  prisma: PrismaClient;
  onTicketChange?: TicketChangeNotifier;
};

function ticketInputError(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues
    .map(({ path, message }) => {
      const field =
        path[0] === "assigneeBotId" ? "ownerBotId" : path[0] === "ticketId" ? "id" : path.join(".");
      return field ? `${field}: ${message}` : message;
    })
    .join("; ");
}

function workflowFromBoard(board: { workflowConfig?: unknown }): BoardWorkflow {
  return normalizeBoardWorkflow(board.workflowConfig);
}

function workflowStatusError(workflow: BoardWorkflow): string {
  return `status must be one of ${workflow.steps.map((s) => s.statusKey).join(", ")}.`;
}

function isValidWorkflowStatus(workflow: BoardWorkflow, value: string): boolean {
  return (
    workflow.steps.some((s) => s.statusKey === value) ||
    workflow.statuses.some((s) => s.key === value)
  );
}

function isValidProjectId(workflow: BoardWorkflow, projectId: string | null | undefined): boolean {
  if (projectId === undefined || projectId === null) return true;
  return (workflow.projects ?? []).some((p) => p.id === projectId);
}

function coerceInputStatus(value: string, workflow: BoardWorkflow): TicketStatus | undefined {
  const parsed = TicketStatusSchema.safeParse(value);
  if (!parsed.success) return undefined;
  return isValidWorkflowStatus(workflow, parsed.data) ? parsed.data : undefined;
}
/**
 * An assignee must be one of the acting user's own bots, as the HTTP API
 * requires through `repos.getBot`. Assigning wakes the bot, which runs as its
 * owner, so another member's bot in the same space is not a valid target.
 */
async function ownBotInSpace(
  deps: TicketToolDeps,
  input: { spaceId: string; userId: string },
  botId: string,
) {
  return Boolean(
    await deps.prisma.bot.findFirst({
      where: { id: botId, spaceId: input.spaceId, userId: input.userId, archivedAt: null },
      select: { id: true },
    }),
  );
}
const LIST_TICKETS_LIMIT = 50;
const LIST_DESCRIPTION_CHARS = 200;

/**
 * The page key is the ticket's `createdAt` with `id` as the tiebreaker, because
 * both never change. A key on `updatedAt` would move a ticket that is edited
 * while a bot pages the board: the ticket would end up above the saved cursor
 * and no later page could return it. A stable key keeps the scan complete.
 */
function encodeTicketListCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, "utf8").toString("base64url");
}

function decodeTicketListCursor(
  cursor: string,
): { createdAt: Date; id: string } | { error: string } {
  let raw: string;
  try {
    raw = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    return { error: "cursor is invalid." };
  }
  const split = raw.indexOf("|");
  if (split <= 0) return { error: "cursor is invalid." };
  const createdAt = new Date(raw.slice(0, split));
  const id = raw.slice(split + 1);
  if (Number.isNaN(createdAt.getTime()) || !id) return { error: "cursor is invalid." };
  return { createdAt, id };
}

function truncateDescription(value: string | null | undefined) {
  if (!value || value.length <= LIST_DESCRIPTION_CHARS) return value;
  return `${sliceWellFormed(value, LIST_DESCRIPTION_CHARS - 1)}…`;
}

export async function listBoardTickets(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    status?: string;
    assigneeBotId?: string;
    projectId?: string;
    cursor?: string;
  },
) {
  const cursor = input.cursor?.trim();
  let pageCursor: { createdAt: Date; id: string } | undefined;
  if (cursor) {
    const decoded = decodeTicketListCursor(cursor);
    if ("error" in decoded) return decoded;
    pageCursor = decoded;
  }
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const workflow = workflowFromBoard(board);
  let status: TicketStatus | undefined;
  if (input.status !== undefined) {
    status = coerceInputStatus(input.status, workflow);
    if (!status) return { error: workflowStatusError(workflow) };
  }
  const closedStatuses = workflow.statuses
    .filter((s) => s.category === "closed")
    .map((s) => s.key);
  const rows = await deps.prisma.ticket.findMany({
    where: {
      spaceId: input.spaceId,
      boardId: board.id,
      // Closed tickets are history; they only show up when asked for by status.
      ...(status
        ? { status }
        : closedStatuses.length <= 1
          ? { status: { not: closedStatuses[0] ?? "closed" } }
          : { status: { notIn: closedStatuses } }),
      ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
      ...(input.projectId !== undefined
        ? { projectId: input.projectId === "__none__" || input.projectId === "none" ? null : input.projectId }
        : {}),
      ...(pageCursor
        ? {
            OR: [
              { createdAt: { lt: pageCursor.createdAt } },
              { createdAt: pageCursor.createdAt, id: { lt: pageCursor.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIST_TICKETS_LIMIT + 1,
  });
  const page = rows.slice(0, LIST_TICKETS_LIMIT);
  const next = rows.length > LIST_TICKETS_LIMIT ? page.at(-1) : undefined;
  // A list is for scanning; ticket_get returns the full description.
  return {
    tickets: page.map((row) => {
      const dto = toTicketDto(row, board.ticketPrefix);
      return { ...dto, description: truncateDescription(dto.description) };
    }),
    ...(next ? { nextCursor: encodeTicketListCursor(next) } : {}),
  };
}

export async function getTicket(deps: TicketToolDeps, input: { spaceId: string; ref: string }) {
  const ref = input.ref.trim();
  if (!ref) return { error: "ref is required." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const row =
    (await findTicket(deps.prisma, input.spaceId, board, { ref })) ??
    (await findTicket(deps.prisma, input.spaceId, board, { id: ref }));
  if (!row) return { error: `Ticket ${ref} not found.` };
  const comments = await listTicketComments(deps.prisma, input.spaceId, row.id);
  return {
    ticket: toTicketDto(row, board.ticketPrefix),
    comments: comments.map(toTicketCommentDto),
  };
}

function parseDueDate(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value.trim() === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function normalizeLabels(labels: string[] | undefined): string[] | undefined {
  if (labels === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of labels) {
    const clean = raw.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out;
}

export async function createTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    userId: string;
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    permissionMode?: string | null;
    position?: number;
    dueDate?: string | null;
    labels?: string[];
    customProperties?: Record<string, string | number | boolean | null>;
    projectId?: string | null;
    parentTicketId?: string | null;
    sourceThreadId?: string | null;
    ownerBotId?: string | null;
  },
) {
  const resolvedAssignee =
    input.ownerBotId !== undefined ? input.ownerBotId : (input.botId ?? null);
  const parsed = CreateTicketInput.safeParse({
    ...input,
    assigneeBotId: resolvedAssignee,
  });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (data.assigneeBotId && !(await ownBotInSpace(deps, input, data.assigneeBotId))) {
    return { error: "Unknown bot." };
  }
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const baseWorkflow = workflowFromBoard(board);
  if (!isValidProjectId(baseWorkflow, data.projectId)) {
    return { error: "Unknown project." };
  }
  const workflow = resolveTicketWorkflow(baseWorkflow, data.projectId);
  if (!isValidWorkflowStatus(workflow, data.status)) {
    return { error: workflowStatusError(workflow) };
  }
  const createStep = workflow.steps.find((s) => s.statusKey === data.status);
  let finalAssigneeBotId = data.assigneeBotId ?? null;
  let handedOff = false;
  if (
    !finalAssigneeBotId &&
    createStep?.handler.type === "bot" &&
    (await ownBotInSpace(deps, input, createStep.handler.botId))
  ) {
    finalAssigneeBotId = createStep.handler.botId;
    handedOff = true;
  }
  if (data.parentTicketId) {
    const parent = await deps.prisma.ticket.findFirst({
      where: { id: data.parentTicketId, spaceId: input.spaceId, boardId: board.id },
      select: { id: true },
    });
    if (!parent) return { error: "Parent ticket not found." };
  }
  const dueDate = parseDueDate(data.dueDate);
  const labels = normalizeLabels(data.labels);
  const row = await deps.prisma.$transaction(async (tx) => {
    const number = await allocateTicketNumber(tx, board.id);
    const maxPos =
      data.position !== undefined
        ? data.position
        : typeof tx.ticket.aggregate === "function"
          ? ((
              await tx.ticket.aggregate({
                where: { boardId: board.id, status: data.status },
                _max: { position: true },
              })
            )._max.position ?? 0) + 1000
          : number * 1000;
    const explicitSourceThread =
      (typeof data.sourceThreadId === "string" && data.sourceThreadId.trim()
        ? data.sourceThreadId.trim()
        : null) ??
      (data.customProperties &&
      typeof data.customProperties._sourceThreadId === "string" &&
      data.customProperties._sourceThreadId.trim()
        ? data.customProperties._sourceThreadId.trim()
        : null);
    // Keep customProperties clean of internal `_sourceThreadId` now that sourceThreadId is a first-class column.
    let cleanedCustomProperties: Record<string, string | number | boolean | null> | undefined;
    if (data.customProperties !== undefined) {
      const rest: Record<string, string | number | boolean | null> = {};
      for (const [k, v] of Object.entries(data.customProperties)) {
        if (k === "_sourceThreadId") continue;
        rest[k] = v;
      }
      if (Object.keys(rest).length > 0) cleanedCustomProperties = rest;
    }
    return tx.ticket.create({
      data: {
        boardId: board.id,
        spaceId: input.spaceId,
        number,
        title: data.title,
        description: data.description ?? null,
        status: data.status,
        priority: data.priority,
        permissionMode: data.permissionMode ?? null,
        position: maxPos,
        dueDate: dueDate ?? null,
        labels: labels ?? [],
        ...(cleanedCustomProperties !== undefined
          ? { customProperties: cleanedCustomProperties as object }
          : {}),
        ...(explicitSourceThread ? { sourceThreadId: explicitSourceThread } : {}),
        projectId: data.projectId ?? null,
        parentTicketId: data.parentTicketId ?? null,
        assigneeBotId: finalAssigneeBotId,
        createdByBotId: input.botId ?? null,
        createdByUserId: input.userId,
        completedAt: isTicketCompletedStatus(data.status, workflow) ? new Date() : null,
      },
    });
  });
  // Tickets created from a DM/Group chat (`sourceThreadId` set) always wake into their own
  // isolated background ticket thread—even when assigned to the same bot—so the bot does not
  // execute the work inline or block the user's chat conversation.
  const createdFromChat = Boolean(row.sourceThreadId);
  const shouldWake =
    Boolean(row.assigneeBotId) &&
    (row.assigneeBotId !== input.botId || createdFromChat) &&
    data.status !== "backlog" &&
    !isTicketCompletedStatus(data.status, workflow);
  const useHandoffPrompt =
    shouldWake &&
    Boolean(createStep) &&
    (handedOff ||
      (createStep?.handler.type === "bot" && createStep.handler.botId === row.assigneeBotId));
  const wakePrompt =
    useHandoffPrompt && createStep
      ? buildWorkflowHandoffPrompt({
          ref: `${board.ticketPrefix}-${row.number}`,
          title: row.title,
          workflow,
          step: createStep,
          isNewTicket: true,
        })
      : undefined;
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: row.id,
    assigneeBotId: row.assigneeBotId,
    wakeAssignee: shouldWake,
    wakePrompt,
  });
  return { ticket: toTicketDto(row, board.ticketPrefix) };
}

export async function updateTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    userId: string;
    id: string;
    title?: string;
    description?: string | null;
    priority?: string | null;
    status?: string;
    permissionMode?: string | null;
    position?: number;
    dueDate?: string | null;
    labels?: string[];
    customProperties?: Record<string, string | number | boolean | null>;
    projectId?: string | null;
    parentTicketId?: string | null;
    ownerBotId?: string | null;
    sourceThreadId?: string;
    skipCompletedChatNotify?: boolean;
  },
) {
  const parsed = UpdateTicketInput.safeParse({
    ...input,
    ...(input.ownerBotId !== undefined ? { assigneeBotId: input.ownerBotId } : {}),
  });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (data.assigneeBotId && !(await ownBotInSpace(deps, input, data.assigneeBotId)))
    return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const baseWorkflow = workflowFromBoard(board);
  if (!isValidProjectId(baseWorkflow, data.projectId)) {
    return { error: "Unknown project." };
  }
  if (data.status !== undefined && !isValidWorkflowStatus(baseWorkflow, data.status)) {
    return { error: workflowStatusError(baseWorkflow) };
  }
  if (data.parentTicketId) {
    if (data.parentTicketId === data.id) return { error: "A ticket cannot be its own parent." };
    const parent = await deps.prisma.ticket.findFirst({
      where: { id: data.parentTicketId, spaceId: input.spaceId, boardId: board.id },
      select: { id: true },
    });
    if (!parent) return { error: "Parent ticket not found." };
  }
  const dueDate = parseDueDate(data.dueDate);
  const labels = normalizeLabels(data.labels);
  const result = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${data.id} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const current = await tx.ticket.findFirst({
      where: { id: data.id, spaceId: input.spaceId, boardId: board.id },
    });
    if (!current) return null;
    const effectiveProjectId =
      data.projectId !== undefined
        ? data.projectId
        : ((current as { projectId?: string | null }).projectId ?? null);
    const workflow = resolveTicketWorkflow(baseWorkflow, effectiveProjectId);
    const targetStep =
      data.status !== undefined
        ? workflow.steps.find((s) => s.statusKey === data.status)
        : undefined;
    let validStepHandlerBotId: string | null = null;
    if (targetStep?.handler.type === "bot") {
      const txPrisma =
        typeof (tx as unknown as PrismaClient).bot?.findFirst === "function"
          ? (tx as unknown as PrismaClient)
          : deps.prisma;
      if (await ownBotInSpace({ prisma: txPrisma }, input, targetStep.handler.botId)) {
        validStepHandlerBotId = targetStep.handler.botId;
      }
    }
    const statusChanged = data.status !== undefined && data.status !== current.status;
    const applyHandoff =
      statusChanged &&
      Boolean(validStepHandlerBotId) &&
      (data.assigneeBotId === undefined || data.assigneeBotId === validStepHandlerBotId);
    const effectiveAssigneeUpdate = applyHandoff
      ? { assigneeBotId: validStepHandlerBotId }
      : data.assigneeBotId !== undefined
        ? { assigneeBotId: data.assigneeBotId }
        : {};
    const existingProps =
      current.customProperties &&
      typeof current.customProperties === "object" &&
      !Array.isArray(current.customProperties)
        ? (current.customProperties as Record<string, unknown>)
        : {};
    const mergedCustomProperties =
      data.customProperties !== undefined
        ? { ...existingProps, ...data.customProperties }
        : !input.botId && statusChanged
          ? { ...existingProps, _autoAdvanceHops: 0 }
          : undefined;
    const row = await tx.ticket.update({
      where: { id: current.id },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.priority !== undefined ? { priority: data.priority ?? "normal" } : {}),
        ...(data.permissionMode !== undefined ? { permissionMode: data.permissionMode } : {}),
        ...(data.position !== undefined ? { position: data.position } : {}),
        ...(dueDate !== undefined ? { dueDate } : {}),
        ...(labels !== undefined ? { labels } : {}),
        ...(mergedCustomProperties !== undefined
          ? { customProperties: mergedCustomProperties as object }
          : {}),
        ...(data.projectId !== undefined ? { projectId: data.projectId } : {}),
        ...(data.parentTicketId !== undefined ? { parentTicketId: data.parentTicketId } : {}),
        ...effectiveAssigneeUpdate,
        ...(data.status !== undefined
          ? {
              status: data.status,
              completedAt: isTicketCompletedStatus(data.status, workflow)
                ? (current.completedAt ?? new Date())
                : null,
            }
          : {}),
      },
    });
    const nextStatus = (data.status ?? current.status) as TicketStatus;
    const promotedFromBacklog =
      current.status === "backlog" &&
      data.status !== undefined &&
      data.status !== "backlog" &&
      !isTicketCompletedStatus(data.status, workflow);
    const reassigned =
      row.assigneeBotId !== null &&
      row.assigneeBotId !== current.assigneeBotId &&
      nextStatus !== "backlog" &&
      !isTicketCompletedStatus(nextStatus, workflow);
    const wasCompleted = isTicketCompletedStatus(current.status, workflow);
    const nowCompleted = isTicketCompletedStatus(nextStatus, workflow);
    let parentAllChildrenDone:
      | {
          parentId: string;
          parentRef: string;
          parentTitle: string;
          parentAssigneeBotId: string | null;
          completedChildRefs: string[];
        }
      | undefined;

    if (!wasCompleted && nowCompleted && row.parentTicketId && typeof tx.ticket.findMany === "function") {
      // Lock the parent ticket row in strict child -> parent order so parallel sub-issue
      // completions serialize cleanly and never duplicate aggregation or double-wake parent.
      if (typeof tx.$queryRaw === "function") {
        await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${row.parentTicketId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
      }
      const parent = await tx.ticket.findFirst({
        where: { id: row.parentTicketId, spaceId: input.spaceId, boardId: board.id },
        select: {
          id: true,
          number: true,
          title: true,
          status: true,
          projectId: true,
          assigneeBotId: true,
          customProperties: true,
        },
      });
      if (parent) {
        const parentWorkflow = resolveTicketWorkflow(baseWorkflow, parent.projectId);
        if (!isTicketCompletedStatus(parent.status, parentWorkflow)) {
          const siblings = await tx.ticket.findMany({
            where: { parentTicketId: parent.id, spaceId: input.spaceId, boardId: board.id },
            select: { id: true, number: true, title: true, status: true, projectId: true },
            orderBy: [{ number: "asc" }],
          });
          if (
            siblings.length > 0 &&
            siblings.every((child) =>
              isTicketCompletedStatus(
                child.status,
                resolveTicketWorkflow(baseWorkflow, child.projectId),
              ),
            )
          ) {
            const parentProps =
              parent.customProperties &&
              typeof parent.customProperties === "object" &&
              !Array.isArray(parent.customProperties)
                ? (parent.customProperties as Record<string, unknown>)
                : {};
            const aggSig = siblings
              .map((child) => child.id)
              .sort()
              .join(",");
            if (parentProps._subissuesAggregatedSig !== aggSig) {
              await tx.ticket.update({
                where: { id: parent.id },
                data: {
                  customProperties: {
                    ...parentProps,
                    _subissuesAggregatedSig: aggSig,
                  } as object,
                },
              });
              const completedChildRefs = siblings.map(
                (child) => `${board.ticketPrefix}-${child.number} (${child.title})`,
              );
              if (typeof tx.ticketComment?.create === "function") {
                await tx.ticketComment.create({
                  data: {
                    ticketId: parent.id,
                    spaceId: input.spaceId,
                    authorBotId: input.botId ?? null,
                    authorUserId: input.botId ? null : input.userId,
                    body: `所有子工单（${siblings.length}/${siblings.length}）均已完成：\n${completedChildRefs.map((r) => `- ${r}`).join("\n")}\n\n已自动唤醒父工单负责人进行最终汇总与验收。`,
                  },
                });
              }
              parentAllChildrenDone = {
                parentId: parent.id,
                parentRef: `${board.ticketPrefix}-${parent.number}`,
                parentTitle: parent.title,
                parentAssigneeBotId: parent.assigneeBotId,
                completedChildRefs,
              };
            }
          }
        }
      }
    }

    const finalProps =
      row.customProperties &&
      typeof row.customProperties === "object" &&
      !Array.isArray(row.customProperties)
        ? (row.customProperties as Record<string, unknown>)
        : {};
    const explicitSourceThreadId =
      (typeof (row as { sourceThreadId?: string | null }).sourceThreadId === "string" &&
      (row as { sourceThreadId?: string | null }).sourceThreadId?.trim()
        ? (row as { sourceThreadId?: string | null }).sourceThreadId!.trim()
        : null) ??
      (typeof finalProps._sourceThreadId === "string" && finalProps._sourceThreadId.trim()
        ? finalProps._sourceThreadId.trim()
        : null);
    const notifyCompletedSourceChat =
      !input.skipCompletedChatNotify &&
      !wasCompleted &&
      nowCompleted &&
      Boolean(explicitSourceThreadId) &&
      explicitSourceThreadId !== input.sourceThreadId;

    return {
      row,
      reassigned,
      promotedFromBacklog,
      handedOff: applyHandoff,
      workflow,
      targetStep,
      parentAllChildrenDone,
      notifyCompletedSourceChat,
    };
  }, { maxWait: 10_000, timeout: 15_000 });
  if (!result) return { error: "Ticket not found." };
  const shouldWake =
    Boolean(result.row.assigneeBotId) &&
    result.row.assigneeBotId !== input.botId &&
    (result.handedOff || result.reassigned || result.promotedFromBacklog);
  const wakePrompt =
    shouldWake && result.handedOff && result.targetStep
      ? buildWorkflowHandoffPrompt({
          ref: `${board.ticketPrefix}-${result.row.number}`,
          title: result.row.title,
          workflow: result.workflow,
          step: result.targetStep,
        })
      : undefined;
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: result.row.id,
    assigneeBotId: result.row.assigneeBotId,
    wakeAssignee: shouldWake,
    wakePrompt,
    ...(result.notifyCompletedSourceChat ? { notifyChatEventKind: "completed" as const } : {}),
  });
  if (result.parentAllChildrenDone) {
    const agg = result.parentAllChildrenDone;
    await deps.onTicketChange?.({
      spaceId: input.spaceId,
      boardId: board.id,
      ticketId: agg.parentId,
      assigneeBotId: agg.parentAssigneeBotId,
      wakeAssignee: Boolean(agg.parentAssigneeBotId),
      wakePrompt: `All sub-issues of parent ticket ${agg.parentRef} ("${agg.parentTitle}") are now complete:\n${agg.completedChildRefs.map((r) => `- ${r}`).join("\n")}\n\nReview the completed sub-issues, summarize the overall outcome in a comment, and move ${agg.parentRef} to the next stage or done.`,
      allowBacklog: true,
      notifyChatEventKind: "subissues_done",
      notifyChatDetail: agg.completedChildRefs.map((r) => `- ${r}`).join("\n"),
    });
  }
  return { ticket: toTicketDto(result.row, board.ticketPrefix) };
}

export async function deleteTicket(
  deps: TicketToolDeps,
  input: { spaceId: string; id: string },
) {
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const existing = await deps.prisma.ticket.findFirst({
    where: { id: input.id, spaceId: input.spaceId, boardId: board.id },
    select: { id: true },
  });
  if (!existing) return { error: "Ticket not found." };
  await deps.prisma.ticket.delete({ where: { id: existing.id } });
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: existing.id,
    assigneeBotId: null,
    wakeAssignee: false,
  });
  return { ok: true as const };
}

async function resolveMentionedBotIds(
  prisma: PrismaClient,
  spaceId: string,
  userId: string | undefined,
  body: string,
): Promise<string[]> {
  if (!body.includes("@")) return [];
  const bots = await prisma.bot.findMany({
    where: { spaceId, ...(userId ? { userId } : {}), archivedAt: null },
    select: { id: true, name: true },
  });
  const lower = body.toLowerCase();
  const matched: string[] = [];
  for (const bot of bots) {
    const name = bot.name.trim().toLowerCase();
    if (!name) continue;
    const idx = lower.indexOf(`@${name}`);
    if (idx >= 0) {
      const after = lower[idx + 1 + name.length];
      if (!after || /[\s,.:;!?()[\]{}<>/"'`，。！？：；（）]/.test(after)) {
        matched.push(bot.id);
      }
    }
  }
  return matched;
}

export async function commentTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    userId?: string;
    id: string;
    body: string;
    triggerMode?: "auto" | "skip" | "restart";
  },
) {
  const parsed = CommentTicketInput.safeParse({
    ticketId: input.id,
    body: input.body,
    triggerMode: input.triggerMode,
  });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const ticket = await findTicket(deps.prisma, input.spaceId, board, { id: input.id });
  if (!ticket) return { error: "Ticket not found." };
  const row = await deps.prisma.$transaction(async (tx) => {
    const comment = await tx.ticketComment.create({
      include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
      data: {
        ticketId: ticket.id,
        spaceId: input.spaceId,
        authorBotId: input.botId ?? null,
        authorUserId: input.userId ?? null,
        body: parsed.data.body,
      },
    });
    await tx.ticket.update({ where: { id: ticket.id }, data: { updatedAt: new Date() } });
    return comment;
  });

  // Multica comment wake semantics:
  // User comments wake mentioned @Bot(s) or the ticket's assignee in ANY status,
  // unless prefixed with `/note` or explicitly set to `triggerMode: "skip"`.
  const isUserComment = !input.botId && Boolean(input.userId);
  const isNoteOnly = parsed.data.body.trimStart().toLowerCase().startsWith("/note");
  const shouldTrigger = isUserComment && parsed.data.triggerMode !== "skip" && !isNoteOnly;

  let wakeBotIds: string[] | undefined;
  let wakeAssignee = false;
  let wakePrompt: string | undefined;

  if (shouldTrigger) {
    const ref = `${board.ticketPrefix}-${ticket.number}`;
    const mentioned = await resolveMentionedBotIds(
      deps.prisma,
      input.spaceId,
      input.userId,
      parsed.data.body,
    );
    if (mentioned.length > 0) {
      wakeBotIds = mentioned;
    } else if (ticket.assigneeBotId) {
      wakeAssignee = true;
    }
    if (wakeAssignee || (wakeBotIds && wakeBotIds.length > 0)) {
      wakePrompt = `New comment on ticket ${ref} ("${ticket.title}"):\n\n${parsed.data.body}\n\nRead full context with ticket_get if needed, act on this comment, keep progress in ticket comments with ticket_comment, and update its status with ticket_update.`;
    }
  }

  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: ticket.id,
    assigneeBotId: ticket.assigneeBotId,
    wakeAssignee,
    wakeBotIds,
    wakePrompt,
    allowBacklog: true,
    allowCompleted: true,
  });
  return { comment: toTicketCommentDto(row) };
}
