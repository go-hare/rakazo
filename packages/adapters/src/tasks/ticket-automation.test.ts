import { DEFAULT_BOARD_WORKFLOW } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  clearTicketWorktreeMetadata,
  handleTicketRunCompleted,
  markTicketDoingOnRunStart,
  MAX_AUTO_ADVANCE_HOPS,
  notifyTicketChatBridge,
  recordTicketWorktreeMetadata,
} from "./ticket-automation.js";
import { updateTicket } from "./ticket-tools.js";

function makeBoard() {
  return {
    id: "board-1",
    spaceId: "space-1",
    name: "Board",
    ticketPrefix: "RAK",
    workflowConfig: DEFAULT_BOARD_WORKFLOW,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe("ticket-automation", () => {
  it("transitions todo -> doing on run start and notifies boardEvents", async () => {
    const update = vi.fn().mockResolvedValue({});
    const notify = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      ticket: {
        findFirst: vi.fn().mockResolvedValue({
          id: "t-1",
          boardId: "board-1",
          status: "todo",
          projectId: null,
          board: { workflowConfig: DEFAULT_BOARD_WORKFLOW },
        }),
        update,
      },
    } as unknown as PrismaClient;

    const changed = await markTicketDoingOnRunStart(
      { prisma, boardEvents: { notify } as never },
      { spaceId: "space-1", ticketId: "t-1" },
    );
    expect(changed).toBe(true);
    expect(update).toHaveBeenCalledWith({ where: { id: "t-1" }, data: { status: "doing" } });
    expect(notify).toHaveBeenCalledWith("space-1", { boardId: "board-1", ticketId: "t-1" });
  });

  it("writes fallback comment and auto-advances doing -> review when bot did not manually update", async () => {
    const board = makeBoard();
    const ticketRow = {
      id: "t-1",
      boardId: "board-1",
      spaceId: "space-1",
      number: 12,
      title: "Fix login",
      description: null,
      status: "doing",
      priority: "normal",
      permissionMode: null,
      position: 1000,
      dueDate: null,
      labels: [],
      customProperties: { _sourceThreadId: "thread-src" },
      projectId: null,
      parentTicketId: null,
      threadId: "thread-ticket",
      assigneeBotId: "bot-coder",
      createdByBotId: null,
      createdByUserId: "u-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };

    const commentCreate = vi.fn().mockResolvedValue({
      id: "c-1",
      ticketId: "t-1",
      body: "Implemented login fix and tests pass.",
      authorBotId: "bot-coder",
      authorUserId: null,
      authorBot: { name: "Coder" },
      authorUser: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const ticketUpdate = vi.fn().mockImplementation(async ({ data }) => ({
      ...ticketRow,
      ...data,
    }));
    const onTicketChange = vi.fn().mockResolvedValue(undefined);

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      ticket: {
        findFirst: vi.fn().mockResolvedValue(ticketRow),
        findMany: vi.fn().mockResolvedValue([]),
        update: ticketUpdate,
      },
      ticketComment: {
        create: commentCreate,
      },
    };
    const prisma = {
      board: {
        findUnique: vi.fn().mockResolvedValue(board),
        upsert: vi.fn().mockResolvedValue(board),
      },
      ticket: {
        findFirst: vi.fn().mockResolvedValue(ticketRow),
        update: ticketUpdate,
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    const result = await handleTicketRunCompleted(
      { prisma, onTicketChange },
      {
        spaceId: "space-1",
        ticketId: "t-1",
        botId: "bot-coder",
        userId: "u-1",
        ok: true,
        text: "Implemented login fix and tests pass.",
        calledTicketUpdate: false,
        calledTicketComment: false,
        hasPendingAsk: false,
      },
    );

    expect(result.commented).toBe(true);
    expect(result.advancedTo).toBe("review");
    expect(commentCreate).toHaveBeenCalled();
    expect(ticketUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "t-1" },
        data: expect.objectContaining({
          status: "review",
          customProperties: expect.objectContaining({
            _sourceThreadId: "thread-src",
            _autoAdvanceHops: 1,
          }),
        }),
      }),
    );
  });

  it("stops auto-advancing once MAX_AUTO_ADVANCE_HOPS is reached", async () => {
    const board = makeBoard();
    const ticketRow = {
      id: "t-loop",
      boardId: "board-1",
      spaceId: "space-1",
      number: 99,
      title: "Loop guard",
      status: "doing",
      projectId: null,
      customProperties: { _autoAdvanceHops: MAX_AUTO_ADVANCE_HOPS },
    };
    const prisma = {
      board: { findUnique: vi.fn().mockResolvedValue(board) },
      ticket: { findFirst: vi.fn().mockResolvedValue(ticketRow) },
    } as unknown as PrismaClient;

    const result = await handleTicketRunCompleted(
      { prisma },
      {
        spaceId: "space-1",
        ticketId: "t-loop",
        botId: "bot-1",
        userId: "u-1",
        ok: true,
        text: "Done",
        calledTicketUpdate: false,
        calledTicketComment: true,
        hasPendingAsk: false,
      },
    );
    expect(result.advancedTo).toBeUndefined();
  });

  it("aggregates and wakes parent ticket assignee when all sub-issues finish", async () => {
    const board = makeBoard();
    const childRow = {
      id: "t-child-2",
      boardId: "board-1",
      spaceId: "space-1",
      number: 12,
      title: "Subtask B",
      description: null,
      status: "doing",
      priority: "normal",
      permissionMode: null,
      position: 2000,
      dueDate: null,
      labels: [],
      customProperties: {},
      projectId: null,
      parentTicketId: "t-parent",
      threadId: "th-c2",
      assigneeBotId: "bot-cc",
      createdByBotId: "bot-chief",
      createdByUserId: "u-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };
    const parentRow = {
      id: "t-parent",
      number: 10,
      title: "Parent Feature",
      status: "doing",
      projectId: null,
      assigneeBotId: "bot-chief",
    };
    const parentCommentCreate = vi.fn().mockResolvedValue({});
    const onTicketChange = vi.fn().mockResolvedValue(undefined);

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      ticket: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(childRow)
          .mockResolvedValueOnce(parentRow),
        findMany: vi.fn().mockResolvedValue([
          { id: "t-child-1", number: 11, title: "Subtask A", status: "done", projectId: null },
          { id: "t-child-2", number: 12, title: "Subtask B", status: "done", projectId: null },
        ]),
        update: vi.fn().mockResolvedValue({ ...childRow, status: "done", completedAt: new Date() }),
      },
      ticketComment: { create: parentCommentCreate },
    };
    const prisma = {
      board: { findUnique: vi.fn().mockResolvedValue(board) },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    const updated = await updateTicket(
      { prisma, onTicketChange },
      { spaceId: "space-1", botId: "bot-cc", userId: "u-1", id: "t-child-2", status: "done" },
    );

    expect("ticket" in updated).toBe(true);
    expect(parentCommentCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ticketId: "t-parent",
          body: expect.stringContaining("所有子工单（2/2）均已完成"),
        }),
      }),
    );
    expect(onTicketChange).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketId: "t-parent",
        assigneeBotId: "bot-chief",
        wakeAssignee: true,
        notifyChatEventKind: "subissues_done",
      }),
    );

    // Idempotency guard: if parent already carries `_subissuesAggregatedSig`, do not duplicate comment/wake.
    parentCommentCreate.mockClear();
    onTicketChange.mockClear();
    const alreadyAggregatedParent = {
      ...parentRow,
      customProperties: { _subissuesAggregatedSig: "t-child-1,t-child-2" },
    };
    tx.ticket.findFirst = vi
      .fn()
      .mockResolvedValueOnce(childRow)
      .mockResolvedValueOnce(alreadyAggregatedParent);
    await updateTicket(
      { prisma, onTicketChange },
      { spaceId: "space-1", botId: "bot-cc", userId: "u-1", id: "t-child-2", status: "done" },
    );
    expect(parentCommentCreate).not.toHaveBeenCalled();
    expect(onTicketChange).toHaveBeenCalledTimes(1);
  });

  it("refuses to deliver _sourceThreadId notifications into another member's private DM thread", async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      ticket: {
        findFirst: vi.fn().mockResolvedValue({
          id: "t-sec",
          number: 44,
          title: "Sensitive Task",
          status: "done",
          threadId: "th-ticket",
          assigneeBotId: "bot-1",
          createdByUserId: "user-alice",
          customProperties: { _sourceThreadId: "th-bob-dm" },
          board: { ticketPrefix: "RAK" },
        }),
      },
      thread: {
        findFirst: vi.fn().mockResolvedValue({
          id: "th-bob-dm",
          botId: "bot-bob",
          groupId: null,
          userId: "user-bob",
        }),
      },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;

    const delivered = await notifyTicketChatBridge(
      { prisma, events: { append: vi.fn(), notify } },
      {
        spaceId: "space-1",
        ticketId: "t-sec",
        eventKind: "completed",
        botId: "bot-1",
      },
    );
    expect(delivered).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("emits completed chat notification on cross-thread ticket completion and skips same-thread spam", async () => {
    const board = makeBoard();
    const baseRow = {
      id: "t-chat-1",
      boardId: "board-1",
      spaceId: "space-1",
      number: 9,
      title: "Chat-originated ticket",
      description: null,
      status: "doing",
      priority: "normal",
      permissionMode: null,
      position: 1000,
      dueDate: null,
      labels: [],
      customProperties: { _sourceThreadId: "th-group-1" },
      projectId: null,
      parentTicketId: null,
      threadId: "th-ticket-9",
      assigneeBotId: "bot-cc",
      createdByBotId: "bot-chief",
      createdByUserId: "u-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: null,
    };
    const onTicketChange = vi.fn().mockResolvedValue(undefined);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      ticket: {
        findFirst: vi.fn().mockResolvedValue(baseRow),
        update: vi.fn().mockResolvedValue({ ...baseRow, status: "done", completedAt: new Date() }),
      },
    };
    const prisma = {
      board: { findUnique: vi.fn().mockResolvedValue(board) },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    // Closing from Board (no sourceThreadId) notifies originating group chat.
    await updateTicket(
      { prisma, onTicketChange },
      { spaceId: "space-1", userId: "u-1", id: "t-chat-1", status: "done" },
    );
    expect(onTicketChange).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketId: "t-chat-1",
        notifyChatEventKind: "completed",
      }),
    );

    // Closing from inside the SAME originating thread does NOT spam a duplicate chat notice.
    onTicketChange.mockClear();
    await updateTicket(
      { prisma, onTicketChange },
      {
        spaceId: "space-1",
        botId: "bot-cc",
        userId: "u-1",
        id: "t-chat-1",
        status: "done",
        sourceThreadId: "th-group-1",
      },
    );
    expect(onTicketChange).toHaveBeenCalledWith(
      expect.not.objectContaining({ notifyChatEventKind: "completed" }),
    );
  });

  it("records and clears worktree diff metadata cleanly", async () => {
    const update = vi.fn().mockResolvedValue({});
    const notify = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      ticket: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: "t-wt",
            boardId: "b-1",
            customProperties: { _sourceThreadId: "th-1" },
          })
          .mockResolvedValueOnce({
            id: "t-wt",
            boardId: "b-1",
            customProperties: {
              _sourceThreadId: "th-1",
              _worktreeBranch: "issue/rak-8",
              _worktreePath: "/tmp/.rakazo-worktrees/repo/rak-8",
              _worktreeMachineId: "m-1",
              _worktreeChangedFiles: 2,
              _worktreeSummary: "2 files changed",
            },
          }),
        update,
      },
    } as unknown as PrismaClient;

    await recordTicketWorktreeMetadata(
      { prisma, boardEvents: { notify } as never },
      {
        spaceId: "s-1",
        ticketId: "t-wt",
        branch: "issue/rak-8",
        worktreePath: "/tmp/.rakazo-worktrees/repo/rak-8",
        machineId: "m-1",
        changedFiles: 2,
        summary: "2 files changed",
      },
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: "t-wt" },
      data: {
        customProperties: {
          _sourceThreadId: "th-1",
          _worktreeBranch: "issue/rak-8",
          _worktreePath: "/tmp/.rakazo-worktrees/repo/rak-8",
          _worktreeMachineId: "m-1",
          _worktreeChangedFiles: 2,
          _worktreeSummary: "2 files changed",
        },
        worktreeBranch: "issue/rak-8",
        worktreePath: "/tmp/.rakazo-worktrees/repo/rak-8",
        worktreeMachineId: "m-1",
        worktreeChangedFiles: 2,
        worktreeSummary: "2 files changed",
      },
    });

    const cleared = await clearTicketWorktreeMetadata(
      { prisma, boardEvents: { notify } as never },
      { spaceId: "s-1", ticketId: "t-wt" },
    );
    expect(cleared).toBe(true);
    expect(update).toHaveBeenLastCalledWith({
      where: { id: "t-wt" },
      data: {
        customProperties: { _sourceThreadId: "th-1" },
        worktreeBranch: null,
        worktreePath: null,
        worktreeMachineId: null,
        worktreeChangedFiles: null,
        worktreeSummary: null,
      },
    });
  });
});
