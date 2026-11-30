import type { JobPublisher } from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import {
  hasLab,
  isTicketCompletedStatus,
  normalizeBoardWorkflow,
  resolveLabs,
  TicketStatusSchema,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { ticketWakePrompt } from "../runs/wakeups/wakes.prompt.js";

/**
 * Wakes a bot to work on a ticket inside the ticket's own dedicated thread
 * (lazily created and linked via `ticket.threadId`), stamping `run.ticketId`
 * so the Board & Issue Detail page can track live runs, steps, and cards.
 */
export async function wakeTicketAssignee(
  deps: { prisma: PrismaClient; jobs: JobPublisher; deploymentLabs?: readonly LabFeature[] },
  input: {
    spaceId: string;
    ticketId: string;
    botId: string;
    prompt?: string;
    allowBacklog?: boolean;
    allowCompleted?: boolean;
    requireAssigneeMatch?: boolean;
  },
): Promise<string | null> {
  const run = await deps.prisma.$transaction(async (tx) => {
    const ticket = await tx.ticket.findFirst({
      where: {
        id: input.ticketId,
        spaceId: input.spaceId,
        ...(input.requireAssigneeMatch !== false ? { assigneeBotId: input.botId } : {}),
      },
      include: { board: { select: { ticketPrefix: true, workflowConfig: true } } },
    });
    if (!ticket) return null;
    const status = TicketStatusSchema.safeParse(ticket.status);
    if (!status.success) return null;
    const workflow = normalizeBoardWorkflow(
      (ticket.board as { workflowConfig?: unknown }).workflowConfig,
    );
    if (!input.allowCompleted && isTicketCompletedStatus(status.data, workflow)) return null;
    if (!input.allowBacklog && status.data === "backlog") return null;

    const bot = await tx.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
      select: { id: true, userId: true, thread: { select: { id: true } } },
    });
    if (!bot) return null;

    const owner = await tx.user.findUnique({ where: { id: bot.userId }, select: { labs: true } });
    if (!hasLab(resolveLabs(owner?.labs, deps.deploymentLabs), "board")) return null;

    // Ensure the ticket owns a dedicated Thread so ticket runs stay isolated from the bot's DM chat.
    let threadId = ticket.threadId ?? null;
    if (!threadId && tx.thread?.create) {
      const createdThread = await tx.thread.create({
        data: {
          spaceId: input.spaceId,
          userId: bot.userId,
          helperBotId: bot.id,
        },
        select: { id: true },
      });
      await tx.ticket.update({
        where: { id: ticket.id },
        data: { threadId: createdThread.id },
      });
      threadId = createdThread.id;
    }
    if (!threadId) threadId = bot.thread?.id ?? null;
    if (!threadId) return null;

    const ref = `${ticket.board.ticketPrefix}-${ticket.number}`;
    const prompt = input.prompt?.trim() || ticketWakePrompt(ref);
    const task = await tx.task.create({
      data: {
        spaceId: input.spaceId,
        botId: bot.id,
        threadId,
        userId: bot.userId,
        prompt,
        status: "queued",
      },
    });
    return tx.run.create({
      data: {
        spaceId: input.spaceId,
        botId: bot.id,
        threadId,
        userId: bot.userId,
        taskId: task.id,
        ticketId: ticket.id,
        trigger: "tickets",
        status: "queued",
      },
    });
  });
  if (!run) return null;
  await wakeRun(deps.jobs, run.id);
  return run.id;
}
