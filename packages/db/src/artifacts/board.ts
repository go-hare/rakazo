import type {
  Board,
  Ticket,
  TicketComment,
  TicketPermissionMode,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import {
  normalizeBoardWorkflow,
  parseTicketRef,
  TicketCustomPropertiesSchema,
  TicketPermissionModeSchema,
  TicketPrioritySchema,
  TicketStatusSchema,
  ticketRef,
} from "@rakazo/contracts";
import type {
  Board as BoardRow,
  Prisma,
  PrismaClient,
  TicketComment as TicketCommentRow,
  Ticket as TicketRow,
} from "../database/client.js";

/** skipDuplicates tolerates concurrent first opens without aborting their transactions. */
export async function ensureBoard(prisma: PrismaClient, spaceId: string): Promise<BoardRow> {
  const existing = await prisma.board.findUnique({ where: { spaceId } });
  if (existing) return existing;
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { name: true },
  });
  const name = space?.name.trim() || "Board";
  await prisma.board.createMany({ data: [{ spaceId, name }], skipDuplicates: true });
  return prisma.board.findUniqueOrThrow({ where: { spaceId } });
}

export async function listBoards(prisma: PrismaClient, spaceId: string): Promise<BoardRow[]> {
  return prisma.board.findMany({
    where: { spaceId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

/**
 * The board's counter is incremented in the same transaction as the insert, so
 * concurrent creates get distinct ascending numbers.
 */
export async function allocateTicketNumber(
  tx: Pick<Prisma.TransactionClient, "board">,
  boardId: string,
): Promise<number> {
  const incremented = await tx.board.update({
    where: { id: boardId },
    data: { nextNumber: { increment: 1 } },
    select: { nextNumber: true },
  });
  return incremented.nextNumber - 1;
}

export async function findTicket(
  prisma: PrismaClient,
  spaceId: string,
  board: { id: string; ticketPrefix: string },
  input: { id?: string; ref?: string },
): Promise<TicketRow | null> {
  if (input.id) {
    return prisma.ticket.findFirst({
      where: { id: input.id, spaceId, boardId: board.id },
    });
  }
  const parsed = input.ref ? parseTicketRef(input.ref, board.ticketPrefix) : null;
  if (!parsed) return null;
  return prisma.ticket.findFirst({
    where: { number: parsed.number, spaceId, boardId: board.id },
  });
}

export function toBoardDto(row: BoardRow): Board {
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    ticketPrefix: row.ticketPrefix,
    workflow: normalizeBoardWorkflow((row as { workflowConfig?: unknown }).workflowConfig),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Unknown or legacy status strings fall back to `todo`, so an old row still renders. */
export function coerceTicketStatus(value: string): TicketStatus {
  const parsed = TicketStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "todo";
}

/** Legacy free-text priorities fall back to `normal` so old rows keep rendering. */
function coerceTicketPriority(value: string | null | undefined): TicketPriority {
  const parsed = TicketPrioritySchema.safeParse(typeof value === "string" ? value.trim() : value);
  return parsed.success ? parsed.data : "normal";
}

function coerceTicketPermissionMode(
  value: string | null | undefined,
): TicketPermissionMode | null {
  if (!value) return null;
  const parsed = TicketPermissionModeSchema.safeParse(value.trim());
  return parsed.success ? parsed.data : null;
}

function coerceTicketCustomProperties(value: unknown) {
  if (!value || typeof value !== "object") return {};
  const parsed = TicketCustomPropertiesSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

export type TicketDtoExtras = {
  subIssueCount?: number;
  subIssueDoneCount?: number;
  commentCount?: number;
  activeRun?: Ticket["activeRun"];
  latestRunStatus?: string | null;
  latestRunError?: string | null;
  awaitingInput?: boolean;
};

export function toTicketDto(
  row: TicketRow,
  ticketPrefix: string,
  extras?: TicketDtoExtras,
): Ticket {
  const rawProps = coerceTicketCustomProperties(
    (row as { customProperties?: unknown }).customProperties,
  );
  const readLegacyStr = (key: string): string | null => {
    const val = rawProps[key];
    return typeof val === "string" && val.trim() ? val.trim() : null;
  };
  const readLegacyNum = (key: string): number | null => {
    const val = rawProps[key];
    return typeof val === "number" && Number.isFinite(val) ? Math.max(0, Math.floor(val)) : null;
  };
  const r = row as TicketRow & {
    sourceThreadId?: string | null;
    worktreeBranch?: string | null;
    worktreePath?: string | null;
    worktreeMachineId?: string | null;
    worktreeChangedFiles?: number | null;
    worktreeSummary?: string | null;
  };
  return {
    id: row.id,
    boardId: row.boardId,
    spaceId: row.spaceId,
    number: row.number,
    ref: ticketRef(ticketPrefix, row.number),
    title: row.title,
    description: row.description,
    status: coerceTicketStatus(row.status),
    priority: coerceTicketPriority(row.priority),
    permissionMode: coerceTicketPermissionMode(row.permissionMode),
    position: row.position ?? 0,
    dueDate: row.dueDate ? row.dueDate.toISOString() : null,
    labels: Array.isArray(row.labels) ? row.labels : [],
    customProperties: rawProps,
    projectId: (row as { projectId?: string | null }).projectId ?? null,
    parentTicketId: row.parentTicketId ?? null,
    threadId: row.threadId ?? null,
    sourceThreadId: r.sourceThreadId ?? readLegacyStr("_sourceThreadId"),
    worktreeBranch: r.worktreeBranch ?? readLegacyStr("_worktreeBranch"),
    worktreePath: r.worktreePath ?? readLegacyStr("_worktreePath"),
    worktreeMachineId: r.worktreeMachineId ?? readLegacyStr("_worktreeMachineId"),
    worktreeChangedFiles: r.worktreeChangedFiles ?? readLegacyNum("_worktreeChangedFiles"),
    worktreeSummary: r.worktreeSummary ?? readLegacyStr("_worktreeSummary"),
    assigneeBotId: row.assigneeBotId,
    createdByBotId: row.createdByBotId,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    ...(extras?.subIssueCount !== undefined ? { subIssueCount: extras.subIssueCount } : {}),
    ...(extras?.subIssueDoneCount !== undefined
      ? { subIssueDoneCount: extras.subIssueDoneCount }
      : {}),
    ...(extras?.commentCount !== undefined ? { commentCount: extras.commentCount } : {}),
    ...(extras?.activeRun !== undefined ? { activeRun: extras.activeRun } : {}),
    ...(extras?.latestRunStatus !== undefined ? { latestRunStatus: extras.latestRunStatus } : {}),
    ...(extras?.latestRunError !== undefined ? { latestRunError: extras.latestRunError } : {}),
    ...(extras?.awaitingInput !== undefined ? { awaitingInput: extras.awaitingInput } : {}),
  };
}

export async function listTicketComments(
  prisma: Pick<PrismaClient, "ticketComment">,
  spaceId: string,
  ticketId: string,
) {
  return prisma.ticketComment.findMany({
    where: { ticketId, spaceId },
    include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

export function toTicketCommentDto(
  row: TicketCommentRow & {
    authorBot: { name: string } | null;
    authorUser: { name: string } | null;
  },
): TicketComment {
  return {
    id: row.id,
    ticketId: row.ticketId,
    body: row.body,
    authorBotId: row.authorBotId,
    authorUserId: row.authorUserId,
    authorName: row.authorBot?.name ?? row.authorUser?.name ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
