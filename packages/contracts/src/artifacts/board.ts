import * as z from "zod";
import { Id } from "../ids.js";
import { MessageBlock } from "../threads/message-blocks.js";

export const TICKET_STATUSES = [
  "backlog",
  "todo",
  "doing",
  "review",
  "blocked",
  "done",
  "closed",
] as const;
export const TicketStatusSchema = z.enum(TICKET_STATUSES);
export type TicketStatus = z.infer<typeof TicketStatusSchema>;

/** `done` is finished-but-open for review; `closed` is terminal, so both stamp completion. */
export function isTicketCompletedStatus(status: TicketStatus): boolean {
  return status === "done" || status === "closed";
}

export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const TicketPrioritySchema = z.enum(TICKET_PRIORITIES);
export type TicketPriority = z.infer<typeof TicketPrioritySchema>;
const DEFAULT_TICKET_PRIORITY: TicketPriority = "normal";

export const TICKET_PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
] as const;
export const TicketPermissionModeSchema = z.enum(TICKET_PERMISSION_MODES);
export type TicketPermissionMode = z.infer<typeof TicketPermissionModeSchema>;

export const TICKET_TITLE_MAX_LENGTH = 200;
export const TICKET_DESCRIPTION_MAX_LENGTH = 20_000;
const TICKET_PREFIX_MAX_LENGTH = 12;
// Ticket numbers are stored as PostgreSQL Int values.
const TICKET_NUMBER_MAX = 2_147_483_647;
export const TICKET_COMMENT_MAX_LENGTH = 10_000;

const TicketPrefixSchema = z
  .string()
  .trim()
  .min(1)
  .max(TICKET_PREFIX_MAX_LENGTH)
  .regex(
    /^[A-Za-z][A-Za-z0-9]*$/,
    "Prefix must start with a letter and contain only letters and digits",
  );

export function ticketRef(prefix: string, number: number): string {
  return `${prefix}-${number}`;
}

export function parseTicketRef(
  value: string,
  expectedPrefix?: string,
): { prefix: string; number: number } | null {
  const match = /^([A-Za-z][A-Za-z0-9]*)-([1-9][0-9]*)$/.exec(value.trim());
  if (!match) return null;
  const [, rawPrefix, rawNumber] = match;
  if (!rawPrefix || !rawNumber) return null;
  const prefix = rawPrefix.toUpperCase();
  if (expectedPrefix !== undefined && prefix !== expectedPrefix.trim().toUpperCase()) return null;
  const number = Number(rawNumber);
  if (number > TICKET_NUMBER_MAX) return null;
  return { prefix, number };
}

export const BoardSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string(),
  ticketPrefix: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Board = z.infer<typeof BoardSchema>;

export const RenameBoardInput = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    ticketPrefix: TicketPrefixSchema.optional(),
  })
  .refine((value) => value.name !== undefined || value.ticketPrefix !== undefined, {
    message: "Provide a name or ticketPrefix",
  });
export type RenameBoardInput = z.infer<typeof RenameBoardInput>;

export const TicketCommentSchema = z.object({
  id: Id,
  ticketId: Id,
  body: z.string(),
  authorBotId: Id.nullable(),
  authorUserId: Id.nullable(),
  authorName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TicketComment = z.infer<typeof TicketCommentSchema>;

export const TicketActiveRunSchema = z.object({
  id: Id,
  botId: Id,
  status: z.string(),
  startedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type TicketActiveRun = z.infer<typeof TicketActiveRunSchema>;

export const TicketRunSchema = z.object({
  id: Id,
  botId: Id,
  botName: z.string().nullable(),
  threadId: Id,
  status: z.string(),
  trigger: z.string(),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type TicketRun = z.infer<typeof TicketRunSchema>;

export const TicketThreadMessageSchema = z.object({
  id: Id,
  seq: z.number().int(),
  role: z.string(),
  runId: Id.nullable().optional(),
  authorBotId: Id.nullable(),
  authorName: z.string().nullable(),
  blocks: z.array(MessageBlock),
  createdAt: z.string(),
});
export type TicketThreadMessage = z.infer<typeof TicketThreadMessageSchema>;

export const TicketSchema = z.object({
  id: Id,
  boardId: Id,
  spaceId: Id,
  number: z.number().int().positive(),
  ref: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: TicketStatusSchema,
  priority: TicketPrioritySchema,
  permissionMode: TicketPermissionModeSchema.nullable().default(null),
  position: z.number().default(0),
  dueDate: z.string().nullable().default(null),
  labels: z.array(z.string()).default([]),
  parentTicketId: Id.nullable().default(null),
  threadId: Id.nullable().default(null),
  assigneeBotId: Id.nullable(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  subIssueCount: z.number().int().nonnegative().optional(),
  subIssueDoneCount: z.number().int().nonnegative().optional(),
  commentCount: z.number().int().nonnegative().optional(),
  activeRun: TicketActiveRunSchema.nullable().optional(),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const ListTicketsInput = z.object({
  boardId: Id.optional(),
  status: TicketStatusSchema.optional(),
  assigneeBotId: Id.optional(),
  parentTicketId: Id.nullable().optional(),
  q: z.string().trim().max(200).optional(),
});
export type ListTicketsInput = z.infer<typeof ListTicketsInput>;

export const ListTicketsOutput = z.object({ tickets: z.array(TicketSchema) });
export type ListTicketsOutput = z.infer<typeof ListTicketsOutput>;

export const GetTicketInput = z
  .object({
    id: Id.optional(),
    ref: z.string().trim().min(1).max(120).optional(),
  })
  .refine((value) => Boolean(value.id) !== Boolean(value.ref), {
    message: "Provide exactly one of id or ref",
  });
export type GetTicketInput = z.infer<typeof GetTicketInput>;

const TicketLabelSchema = z.string().trim().min(1).max(40);

export const CreateTicketInput = z.object({
  boardId: Id.optional(),
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH),
  description: z.string().max(TICKET_DESCRIPTION_MAX_LENGTH).optional(),
  status: TicketStatusSchema.default("todo"),
  priority: TicketPrioritySchema.default(DEFAULT_TICKET_PRIORITY),
  permissionMode: TicketPermissionModeSchema.nullable().optional(),
  position: z.number().optional(),
  dueDate: z.string().nullable().optional(),
  labels: z.array(TicketLabelSchema).max(20).optional(),
  parentTicketId: Id.nullable().optional(),
  assigneeBotId: Id.nullable().optional(),
});
export type CreateTicketInput = z.infer<typeof CreateTicketInput>;

export const UpdateTicketInput = z.object({
  id: Id,
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH).optional(),
  description: z.string().max(TICKET_DESCRIPTION_MAX_LENGTH).nullable().optional(),
  priority: TicketPrioritySchema.nullable().optional(),
  status: TicketStatusSchema.optional(),
  permissionMode: TicketPermissionModeSchema.nullable().optional(),
  position: z.number().optional(),
  dueDate: z.string().nullable().optional(),
  labels: z.array(TicketLabelSchema).max(20).optional(),
  parentTicketId: Id.nullable().optional(),
  assigneeBotId: Id.nullable().optional(),
});
export type UpdateTicketInput = z.infer<typeof UpdateTicketInput>;

export const MoveTicketInput = z.object({
  id: Id,
  status: TicketStatusSchema,
  position: z.number().optional(),
});
export type MoveTicketInput = z.infer<typeof MoveTicketInput>;

export const DeleteTicketInput = z.object({ id: Id });
export type DeleteTicketInput = z.infer<typeof DeleteTicketInput>;

export const BatchUpdateTicketsInput = z.object({
  ids: z.array(Id).min(1).max(100),
  status: TicketStatusSchema.optional(),
  priority: TicketPrioritySchema.nullable().optional(),
  assigneeBotId: Id.nullable().optional(),
  dueDate: z.string().nullable().optional(),
  labels: z.array(TicketLabelSchema).max(20).optional(),
});
export type BatchUpdateTicketsInput = z.infer<typeof BatchUpdateTicketsInput>;

export const BatchDeleteTicketsInput = z.object({
  ids: z.array(Id).min(1).max(100),
});
export type BatchDeleteTicketsInput = z.infer<typeof BatchDeleteTicketsInput>;

export const RunTicketInput = z.object({
  id: Id,
  prompt: z.string().trim().max(TICKET_COMMENT_MAX_LENGTH).optional(),
  botId: Id.optional(),
});
export type RunTicketInput = z.infer<typeof RunTicketInput>;

export const StopTicketInput = z.object({ id: Id });
export type StopTicketInput = z.infer<typeof StopTicketInput>;

export const AnswerTicketAskInput = z.object({
  ticketId: Id,
  runId: Id,
  messageId: Id,
  answer: z.string().max(TICKET_COMMENT_MAX_LENGTH),
  dismiss: z.boolean().optional(),
});
export type AnswerTicketAskInput = z.infer<typeof AnswerTicketAskInput>;

export const TicketCommentTriggerModeSchema = z.enum(["auto", "skip", "restart"]);
export type TicketCommentTriggerMode = z.infer<typeof TicketCommentTriggerModeSchema>;

export const CommentTicketInput = z.object({
  ticketId: Id,
  body: z.string().trim().min(1).max(TICKET_COMMENT_MAX_LENGTH),
  triggerMode: TicketCommentTriggerModeSchema.optional(),
});
export type CommentTicketInput = z.infer<typeof CommentTicketInput>;

export const BoardEventSchema = z.object({
  spaceId: Id,
  boardId: Id.optional(),
  ticketId: Id.optional(),
  createdAt: z.string(),
});
export type BoardEvent = z.infer<typeof BoardEventSchema>;
