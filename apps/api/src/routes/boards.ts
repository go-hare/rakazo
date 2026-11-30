import { ORPCError } from "@orpc/server";
import {
  commentTicket,
  createTicket,
  deleteTicket,
  updateTicket,
  wakeRun,
  wakeTicketAssignee,
} from "@rakazo/adapters";
import type { BoardWorkflow, Ticket } from "@rakazo/contracts";
import {
  isTicketCompletedStatus,
  MessageBlock,
  normalizeBoardWorkflow,
  parseTicketRef,
} from "@rakazo/contracts";
import { escapeSearchWildcards } from "@rakazo/core";
import type { Board as BoardRow, Prisma, PrismaClient, Ticket as TicketRow } from "@rakazo/db";
import {
  ensureBoard,
  findTicket,
  IsolationError,
  listBoards,
  listTicketComments,
  toBoardDto,
  toTicketCommentDto,
  toTicketDto,
} from "@rakazo/db";
import { cancelDaemonTurn, pushTicketWorktreeCleanup } from "../daemon-machines.js";
import type { RouterContext } from "./context.js";
import { HEARTBEAT, withHeartbeats } from "./shared.js";

async function resolveSpaceBoard(
  prisma: PrismaClient,
  spaceId: string,
  boardId?: string,
): Promise<BoardRow> {
  const board = await ensureBoard(prisma, spaceId);
  if (boardId === undefined || boardId === board.id) return board;
  const found = await prisma.board.findFirst({ where: { id: boardId, spaceId } });
  if (!found) throw new ORPCError("BAD_REQUEST", { message: "Unknown board." });
  return found;
}

async function enrichTickets(
  prisma: PrismaClient,
  spaceId: string,
  ticketPrefix: string,
  rows: TicketRow[],
  workflow?: BoardWorkflow | null,
): Promise<Ticket[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [children, commentCounts, activeRuns] = await Promise.all([
    prisma.ticket.findMany
      ? prisma.ticket.findMany({
          where: { spaceId, parentTicketId: { in: ids } },
          select: { parentTicketId: true, status: true },
        })
      : Promise.resolve([]),
    prisma.ticketComment?.groupBy
      ? prisma.ticketComment.groupBy({
          by: ["ticketId"],
          where: { spaceId, ticketId: { in: ids } },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    prisma.run?.findMany
      ? prisma.run.findMany({
          where: { spaceId, ticketId: { in: ids } },
          orderBy: [{ createdAt: "desc" }],
          select: {
            id: true,
            ticketId: true,
            botId: true,
            status: true,
            error: true,
            startedAt: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const subCounts = new Map<string, { total: number; done: number }>();
  for (const child of children) {
    if (!child.parentTicketId) continue;
    const entry = subCounts.get(child.parentTicketId) ?? { total: 0, done: 0 };
    entry.total += 1;
    if (isTicketCompletedStatus(child.status, workflow)) {
      entry.done += 1;
    }
    subCounts.set(child.parentTicketId, entry);
  }

  const commentsByTicket = new Map<string, number>();
  for (const row of commentCounts) {
    commentsByTicket.set(row.ticketId, row._count._all);
  }

  const runByTicket = new Map<string, NonNullable<Ticket["activeRun"]>>();
  const latestRunByTicket = new Map<string, { status: string; error: string | null }>();
  const awaitingInputSet = new Set<string>();
  for (const run of activeRuns) {
    if (!run.ticketId) continue;
    if (!latestRunByTicket.has(run.ticketId)) {
      latestRunByTicket.set(run.ticketId, { status: run.status, error: run.error ?? null });
    }
    if (run.status === "waiting_input") {
      awaitingInputSet.add(run.ticketId);
    }
    if ((run.status === "queued" || run.status === "running") && !runByTicket.has(run.ticketId)) {
      runByTicket.set(run.ticketId, {
        id: run.id,
        botId: run.botId,
        status: run.status,
        startedAt: run.startedAt ? run.startedAt.toISOString() : null,
        createdAt: run.createdAt.toISOString(),
      });
    }
  }

  return rows.map((row) => {
    const subs = subCounts.get(row.id);
    const latestRun = latestRunByTicket.get(row.id);
    return toTicketDto(row, ticketPrefix, {
      subIssueCount: subs?.total ?? 0,
      subIssueDoneCount: subs?.done ?? 0,
      commentCount: commentsByTicket.get(row.id) ?? 0,
      activeRun: runByTicket.get(row.id) ?? null,
      latestRunStatus: latestRun?.status ?? null,
      latestRunError: latestRun?.status === "failed" ? (latestRun.error ?? null) : null,
      awaitingInput: awaitingInputSet.has(row.id),
    });
  });
}

async function stopActiveTicketRuns(
  prisma: PrismaClient,
  spaceId: string,
  ticketId: string,
): Promise<number> {
  const active = await prisma.run.findMany({
    where: { spaceId, ticketId, status: { in: ["queued", "running"] } },
    select: { id: true, taskId: true, threadId: true, deviceId: true, deviceTurnId: true },
  });
  if (active.length === 0) return 0;
  for (const run of active) {
    if (run.deviceId && run.deviceTurnId) {
      cancelDaemonTurn({
        deviceId: run.deviceId,
        deviceTurnId: run.deviceTurnId,
        threadId: run.threadId,
      });
    }
  }
  const runIds = active.map((r) => r.id);
  const taskIds = active.map((r) => r.taskId);
  await prisma.$transaction([
    prisma.run.updateMany({
      where: { id: { in: runIds }, status: { in: ["queued", "running"] } },
      data: { status: "cancelled", error: "Stopped by user", completedAt: new Date() },
    }),
    prisma.task.updateMany({
      where: { id: { in: taskIds }, status: { in: ["queued", "running"] } },
      data: { status: "cancelled" },
    }),
  ]);
  return active.length;
}

export function boardsRoutes(ctx: RouterContext) {
  const { deps, repos, boardEnabled, ticketDeps } = ctx;
  return {
    boards: {
      list: boardEnabled.boards.list.handler(async ({ context }) => {
        await ensureBoard(deps.prisma, context.actor.spaceId);
        const rows = await listBoards(deps.prisma, context.actor.spaceId);
        return rows.map(toBoardDto);
      }),
      get: boardEnabled.boards.get.handler(async ({ context }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        return toBoardDto(board);
      }),
      rename: boardEnabled.boards.rename.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const nextPrefix = input.ticketPrefix?.toUpperCase();
        const changesPrefix = nextPrefix !== undefined && nextPrefix !== board.ticketPrefix;
        if (changesPrefix) {
          const tickets = await deps.prisma.ticket.count({
            where: { boardId: board.id, spaceId: context.actor.spaceId },
          });
          if (tickets > 0) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Cannot change the ticket prefix once tickets exist.",
            });
          }
        }
        const data = {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(changesPrefix ? { ticketPrefix: nextPrefix } : {}),
        };
        let row: BoardRow;
        if (changesPrefix) {
          const [updated] = await deps.prisma.board.updateManyAndReturn({
            where: {
              id: board.id,
              spaceId: context.actor.spaceId,
              nextNumber: board.nextNumber,
              tickets: { none: {} },
            },
            data,
          });
          if (!updated) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Cannot change the ticket prefix once tickets exist.",
            });
          }
          row = updated;
        } else {
          row = await deps.prisma.board.update({ where: { id: board.id }, data });
        }
        return toBoardDto(row);
      }),
      updateWorkflow: boardEnabled.boards.updateWorkflow.handler(async ({ context, input }) => {
        const board = await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        const normalized = normalizeBoardWorkflow(input.workflow);

        // Verify referenced bots across all workflows and quick actions belong to the acting user.
        const allSteps = normalized.workflows?.length
          ? normalized.workflows.flatMap((w) => w.steps)
          : normalized.steps;
        const referencedBotIds = Array.from(
          new Set([
            ...allSteps.flatMap((step) =>
              step.handler.type === "bot" ? [step.handler.botId] : [],
            ),
            ...(normalized.quickActions ?? []).flatMap((a) =>
              a.targetBotId ? [a.targetBotId] : [],
            ),
          ]),
        );
        for (const botId of referencedBotIds) {
          await repos.getBot(context.actor, botId);
        }

        const stepKeySet = new Set(normalized.steps.map((s) => s.statusKey));
        const mapping = input.statusMapping ?? {};

        const { updatedBoard, migratedCount } = await deps.prisma.$transaction(async (tx) => {
          const grouped = await tx.ticket.groupBy({
            by: ["status"],
            where: { boardId: board.id, spaceId: context.actor.spaceId },
            _count: { _all: true },
          });
          const removedWithTickets = grouped.filter(
            (g) => g._count._all > 0 && !stepKeySet.has(g.status),
          );
          for (const item of removedWithTickets) {
            const dest = mapping[item.status];
            if (!dest || !stepKeySet.has(dest)) {
              throw new ORPCError("BAD_REQUEST", {
                message: `Status "${item.status}" still has ${item._count._all} ticket(s); provide statusMapping to migrate them.`,
              });
            }
          }
          let migrated = 0;
          for (const item of removedWithTickets) {
            const dest = mapping[item.status]!;
            const isDestCompleted = isTicketCompletedStatus(dest, normalized);
            const res = await tx.ticket.updateMany({
              where: { boardId: board.id, spaceId: context.actor.spaceId, status: item.status },
              data: {
                status: dest,
                completedAt: isDestCompleted ? new Date() : null,
              },
            });
            migrated += res.count;
          }
          // Clear dangling projectId references on tickets whose project was deleted.
          const validProjectIds = (normalized.projects ?? []).map((p) => p.id);
          await tx.ticket.updateMany({
            where: {
              boardId: board.id,
              spaceId: context.actor.spaceId,
              projectId:
                validProjectIds.length > 0 ? { notIn: validProjectIds } : { not: null },
            },
            data: { projectId: null },
          });
          const saved = await tx.board.update({
            where: { id: board.id },
            data: { workflowConfig: normalized as unknown as Prisma.InputJsonValue },
          });
          return { updatedBoard: saved, migratedCount: migrated };
        });

        await deps.boardEvents
          .notify(context.actor.spaceId, { boardId: board.id })
          .catch(() => undefined);

        return {
          board: toBoardDto(updatedBoard),
          migratedCount,
        };
      }),
      statusCounts: boardEnabled.boards.statusCounts.handler(async ({ context }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const grouped = await deps.prisma.ticket.groupBy({
          by: ["status"],
          where: { boardId: board.id, spaceId: context.actor.spaceId },
          _count: { _all: true },
        });
        const counts: Record<string, number> = {};
        for (const item of grouped) {
          counts[item.status] = item._count._all;
        }
        return { counts };
      }),
      subscribe: boardEnabled.boards.subscribe.handler(async function* ({ context }) {
        const spaceId = context.actor.spaceId;
        const events = withHeartbeats(context, (signal) =>
          deps.boardEvents.follow(spaceId, signal),
        );
        for await (const next of events) {
          yield next === HEARTBEAT ? { spaceId, createdAt: new Date().toISOString() } : next;
        }
      }),
    },
    tickets: {
      list: boardEnabled.tickets.list.handler(async ({ context, input }) => {
        const board = await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        const q = input.q?.trim();
        const likeQ = q ? escapeSearchWildcards(q) : q;
        const where: Prisma.TicketWhereInput = {
          spaceId: context.actor.spaceId,
          boardId: board.id,
          ...(input.status ? { status: input.status } : {}),
          ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.parentTicketId !== undefined ? { parentTicketId: input.parentTicketId } : {}),
          ...(q
            ? {
                OR: [
                  { title: { contains: likeQ, mode: "insensitive" } },
                  { description: { contains: likeQ, mode: "insensitive" } },
                ],
              }
            : {}),
        };
        const rows = await deps.prisma.ticket.findMany({
          where,
          orderBy: [{ position: "asc" }, { updatedAt: "desc" }, { id: "desc" }],
        });
        const tickets = await enrichTickets(
          deps.prisma,
          context.actor.spaceId,
          board.ticketPrefix,
          rows,
          normalizeBoardWorkflow(board.workflowConfig),
        );
        return { tickets };
      }),
      get: boardEnabled.tickets.get.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const row = await findTicket(deps.prisma, context.actor.spaceId, board, input);
        if (!row) {
          if (input.ref && !parseTicketRef(input.ref, board.ticketPrefix)) {
            throw new ORPCError("BAD_REQUEST", { message: "Invalid ticket reference." });
          }
          throw new IsolationError();
        }
        const [enriched] = await enrichTickets(
          deps.prisma,
          context.actor.spaceId,
          board.ticketPrefix,
          [row],
          normalizeBoardWorkflow(board.workflowConfig),
        );
        return enriched!;
      }),
      create: boardEnabled.tickets.create.handler(async ({ context, input }) => {
        await resolveSpaceBoard(deps.prisma, context.actor.spaceId, input.boardId);
        if (input.assigneeBotId) await repos.getBot(context.actor, input.assigneeBotId);
        const result = await createTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ownerBotId: input.assigneeBotId ?? null,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      update: boardEnabled.tickets.update.handler(async ({ context, input }) => {
        if (input.assigneeBotId) await repos.getBot(context.actor, input.assigneeBotId);
        const result = await updateTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          ...(input.assigneeBotId !== undefined ? { ownerBotId: input.assigneeBotId } : {}),
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      move: boardEnabled.tickets.move.handler(async ({ context, input }) => {
        const result = await updateTicket(ticketDeps, {
          ...input,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.ticket;
      }),
      delete: boardEnabled.tickets.delete.handler(async ({ context, input }) => {
        await stopActiveTicketRuns(deps.prisma, context.actor.spaceId, input.id).catch(
          () => undefined,
        );
        const existingTicket = await deps.prisma.ticket
          .findFirst({
            where: { id: input.id, spaceId: context.actor.spaceId },
            select: {
              id: true,
              spaceId: true,
              number: true,
              customProperties: true,
              board: { select: { ticketPrefix: true } },
            },
          })
          .catch(() => null);
        if (existingTicket) {
          await pushTicketWorktreeCleanup(deps.prisma, existingTicket).catch(() => undefined);
        }
        const result = await deleteTicket(ticketDeps, {
          spaceId: context.actor.spaceId,
          id: input.id,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result;
      }),
      batchUpdate: boardEnabled.tickets.batchUpdate.handler(async ({ context, input }) => {
        if (input.assigneeBotId) await repos.getBot(context.actor, input.assigneeBotId);
        const updated: Ticket[] = [];
        for (const id of input.ids) {
          const result = await updateTicket(ticketDeps, {
            id,
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
            ...(input.labels !== undefined ? { labels: input.labels } : {}),
            ...(input.assigneeBotId !== undefined ? { ownerBotId: input.assigneeBotId } : {}),
          });
          if (!("error" in result)) updated.push(result.ticket);
        }
        return { tickets: updated };
      }),
      batchDelete: boardEnabled.tickets.batchDelete.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const existingTickets = await deps.prisma.ticket
          .findMany({
            where: { spaceId: context.actor.spaceId, boardId: board.id, id: { in: input.ids } },
            select: { id: true, spaceId: true, number: true, customProperties: true },
          })
          .catch(() => []);
        for (const id of input.ids) {
          await stopActiveTicketRuns(deps.prisma, context.actor.spaceId, id).catch(() => undefined);
        }
        for (const ticket of existingTickets) {
          await pushTicketWorktreeCleanup(deps.prisma, { ...ticket, board }).catch(() => undefined);
        }
        const deleted = await deps.prisma.ticket.deleteMany({
          where: { spaceId: context.actor.spaceId, boardId: board.id, id: { in: input.ids } },
        });
        await deps.boardEvents
          .notify(context.actor.spaceId, { boardId: board.id })
          .catch(() => undefined);
        return { count: deleted.count };
      }),
      run: boardEnabled.tickets.run.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await findTicket(deps.prisma, context.actor.spaceId, board, {
          id: input.id,
        });
        if (!ticket) throw new IsolationError();
        const targetBotId = input.botId ?? ticket.assigneeBotId;
        if (!targetBotId) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Assign a bot to this ticket before running it.",
          });
        }
        await repos.getBot(context.actor, targetBotId);
        if (!deps.jobs) {
          throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Job queue unavailable." });
        }
        const runId = await wakeTicketAssignee(
          {
            prisma: deps.prisma,
            jobs: deps.jobs,
            deploymentLabs: deps.env.deploymentLabs,
          },
          {
            spaceId: context.actor.spaceId,
            ticketId: ticket.id,
            botId: targetBotId,
            prompt: input.prompt,
            allowBacklog: true,
            allowCompleted: true,
            requireAssigneeMatch: false,
          },
        );
        await deps.boardEvents
          .notify(context.actor.spaceId, { boardId: board.id, ticketId: ticket.id })
          .catch(() => undefined);
        return { ok: true as const, runId };
      }),
      stop: boardEnabled.tickets.stop.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await findTicket(deps.prisma, context.actor.spaceId, board, {
          id: input.id,
        });
        if (!ticket) throw new IsolationError();
        const cancelled = await stopActiveTicketRuns(
          deps.prisma,
          context.actor.spaceId,
          ticket.id,
        );
        await deps.boardEvents
          .notify(context.actor.spaceId, { boardId: board.id, ticketId: ticket.id })
          .catch(() => undefined);
        return { ok: true as const, cancelled };
      }),
      runs: boardEnabled.tickets.runs.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await findTicket(deps.prisma, context.actor.spaceId, board, {
          id: input.ticketId,
        });
        if (!ticket) throw new IsolationError();
        const rows = await deps.prisma.run.findMany({
          where: { spaceId: context.actor.spaceId, ticketId: ticket.id },
          include: { bot: { select: { name: true } } },
          orderBy: [{ createdAt: "desc" }],
          take: 30,
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          botName: row.bot?.name ?? null,
          threadId: row.threadId,
          status: row.status,
          trigger: row.trigger,
          error: row.error ?? null,
          startedAt: row.startedAt ? row.startedAt.toISOString() : null,
          completedAt: row.completedAt ? row.completedAt.toISOString() : null,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      threadMessages: boardEnabled.tickets.threadMessages.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await findTicket(deps.prisma, context.actor.spaceId, board, {
          id: input.ticketId,
        });
        if (!ticket) throw new IsolationError();
        if (!ticket.threadId) return [];
        const rows = await deps.prisma.message.findMany({
          where: { threadId: ticket.threadId },
          orderBy: [{ seq: "asc" }],
          take: 100,
        });
        const botIds = [...new Set(rows.map((r) => r.botId).filter((id): id is string => Boolean(id)))];
        const bots = botIds.length
          ? await deps.prisma.bot.findMany({
              where: { spaceId: context.actor.spaceId, id: { in: botIds } },
              select: { id: true, name: true },
            })
          : [];
        const botNames = new Map(bots.map((b) => [b.id, b.name]));
        const out = rows.map((row) => {
          const parsedBlocks: MessageBlock[] = [];
          if (Array.isArray(row.blocks)) {
            for (const candidate of row.blocks) {
              const parsed = MessageBlock.safeParse(candidate);
              if (parsed.success) parsedBlocks.push(parsed.data);
            }
          }
          return {
            id: row.id,
            seq: row.seq,
            role: row.role,
            runId: row.runId ?? null,
            authorBotId: row.botId ?? null,
            authorName: row.botId ? (botNames.get(row.botId) ?? null) : null,
            blocks: parsedBlocks,
            createdAt: row.createdAt.toISOString(),
          };
        });
        // Also append latest live streaming snapshot if a run is currently active on this thread
        const activeRun = await deps.prisma.run.findFirst({
          where: {
            spaceId: context.actor.spaceId,
            threadId: ticket.threadId,
            status: "running",
          },
          include: { bot: { select: { name: true } } },
          orderBy: [{ createdAt: "desc" }],
        });
        if (activeRun) {
          const latestSnapshot = await deps.prisma.event.findFirst({
            where: {
              threadId: ticket.threadId,
              runId: activeRun.id,
              type: "thread.progress",
            },
            orderBy: [{ seq: "desc" }],
          });
          const payload = latestSnapshot?.payload as { blocks?: unknown[] } | null;
          if (Array.isArray(payload?.blocks) && payload.blocks.length > 0) {
            const parsedBlocks: MessageBlock[] = [];
            for (const candidate of payload.blocks) {
              const parsed = MessageBlock.safeParse(candidate);
              if (parsed.success) parsedBlocks.push(parsed.data);
            }
            if (parsedBlocks.length > 0) {
              out.push({
                id: `live-${activeRun.id}`,
                seq: (out.at(-1)?.seq ?? 0) + 1,
                role: "bot",
                runId: activeRun.id,
                authorBotId: activeRun.botId,
                authorName: activeRun.bot?.name ?? null,
                blocks: parsedBlocks,
                createdAt: (activeRun.startedAt ?? activeRun.createdAt).toISOString(),
              });
            }
          }
        }
        return out;
      }),
      answer: boardEnabled.tickets.answer.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await findTicket(deps.prisma, context.actor.spaceId, board, {
          id: input.ticketId,
        });
        if (!ticket || !ticket.threadId) {
          throw new ORPCError("CONFLICT", {
            message: "This prompt is no longer awaiting an answer",
          });
        }
        const answered = await deps.events.answerRunInput({
          spaceId: context.actor.spaceId,
          threadId: ticket.threadId,
          runId: input.runId,
          messageId: input.messageId,
          answeredByUserId: context.actor.userId,
          answer: input.answer,
          dismiss: input.dismiss,
        });
        if (!answered) {
          throw new ORPCError("CONFLICT", {
            message: "This prompt is no longer awaiting an answer",
          });
        }
        if (deps.jobs) {
          await wakeRun(deps.jobs, input.runId);
        }
        await deps.boardEvents
          .notify(context.actor.spaceId, { boardId: board.id, ticketId: ticket.id })
          .catch(() => undefined);
        return { ok: true as const };
      }),
      comment: boardEnabled.tickets.comment.handler(async ({ context, input }) => {
        if (input.triggerMode === "restart") {
          await stopActiveTicketRuns(deps.prisma, context.actor.spaceId, input.ticketId).catch(
            () => undefined,
          );
        }
        const result = await commentTicket(ticketDeps, {
          id: input.ticketId,
          body: input.body,
          triggerMode: input.triggerMode,
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
        });
        if ("error" in result) throw new ORPCError("BAD_REQUEST", { message: result.error });
        return result.comment;
      }),
      comments: boardEnabled.tickets.comments.handler(async ({ context, input }) => {
        const board = await ensureBoard(deps.prisma, context.actor.spaceId);
        const ticket = await deps.prisma.ticket.findFirst({
          where: { id: input.ticketId, spaceId: context.actor.spaceId, boardId: board.id },
        });
        if (!ticket) throw new IsolationError();
        const rows = await listTicketComments(deps.prisma, context.actor.spaceId, ticket.id);
        return rows.map(toTicketCommentDto);
      }),
    },
  };
}
