import type { JobPublisher } from "@rakazo/adapter-kit";
import type { LabFeature } from "@rakazo/contracts";
import type { BoardEvents, PrismaClient, ThreadEvents } from "@rakazo/db";
import { notifyTicketChatBridge } from "./ticket-automation.js";
import { wakeTicketAssignee } from "./ticket-wake.js";

export type TicketChange = {
  spaceId: string;
  boardId: string;
  ticketId: string;
  assigneeBotId: string | null;
  wakeAssignee: boolean;
  wakeBotIds?: string[];
  wakePrompt?: string;
  allowBacklog?: boolean;
  allowCompleted?: boolean;
  notifyChatEventKind?: "subissues_done" | "completed";
  notifyChatDetail?: string;
};
export type TicketChangeNotifier = (change: TicketChange) => Promise<void>;

export function createTicketChangeNotifier(deps: {
  boardEvents: BoardEvents;
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "append" | "notify">;
  deploymentLabs?: readonly LabFeature[];
}): TicketChangeNotifier {
  return async (change) => {
    await deps.boardEvents
      .notify(change.spaceId, {
        boardId: change.boardId,
        ticketId: change.ticketId,
      })
      .catch(() => undefined);
    if (change.notifyChatEventKind && deps.events) {
      await notifyTicketChatBridge(
        { prisma: deps.prisma, events: deps.events },
        {
          spaceId: change.spaceId,
          ticketId: change.ticketId,
          eventKind: change.notifyChatEventKind,
          detail: change.notifyChatDetail,
          botId: change.assigneeBotId,
        },
      ).catch(() => undefined);
    }
    if (change.wakeBotIds && change.wakeBotIds.length > 0) {
      for (const botId of new Set(change.wakeBotIds)) {
        await wakeTicketAssignee(deps, {
          spaceId: change.spaceId,
          ticketId: change.ticketId,
          botId,
          prompt: change.wakePrompt,
          allowBacklog: change.allowBacklog,
          allowCompleted: change.allowCompleted,
          requireAssigneeMatch: false,
        });
      }
      return;
    }
    if (change.wakeAssignee && change.assigneeBotId) {
      await wakeTicketAssignee(deps, {
        spaceId: change.spaceId,
        ticketId: change.ticketId,
        botId: change.assigneeBotId,
        prompt: change.wakePrompt,
        allowBacklog: change.allowBacklog,
        allowCompleted: change.allowCompleted,
      });
    }
  };
}
