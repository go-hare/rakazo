import {
  TICKET_COMMENT_MAX_LENGTH,
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_TITLE_MAX_LENGTH,
} from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import {
  commentTicket,
  createTicket,
  getTicket,
  listBoardTickets,
  updateTicket,
} from "./ticket-tools.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");

function board(overrides: Record<string, unknown> = {}) {
  return {
    id: "board-1",
    spaceId: "ws",
    name: "Personal",
    ticketPrefix: "RAK",
    nextNumber: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function boardSpace() {
  const row = board();
  return {
    board: {
      findUnique: vi.fn(async () => row),
      createMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => row),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data })),
    },
    space: { findUnique: vi.fn(async () => ({ name: "Personal" })) },
  };
}

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    boardId: "board-1",
    spaceId: "ws",
    number: 1,
    title: "Ticket",
    description: null,
    status: "todo",
    priority: null,
    assigneeBotId: "bot-1",
    createdByBotId: null,
    createdByUserId: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    archivedAt: null,
    ...overrides,
  };
}

describe("ticket tools", () => {
  it("lists tickets strictly within the space and board", async () => {
    const findMany = vi.fn(async () => [ticket({ number: 1, status: "doing" })]);
    const prisma = {
      ...boardSpace(),
      ticket: { findMany },
    };

    const result = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
      status: "doing",
    });

    expect(findMany).toHaveBeenCalledWith({
      where: { spaceId: "ws", boardId: "board-1", archivedAt: null, status: "doing" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
    });
    expect(result).toEqual({ tickets: [expect.objectContaining({ ref: "RAK-1" })] });
  });

  it("leaves closed tickets out of an unfiltered list and shortens descriptions", async () => {
    const findMany = vi.fn(async () => [ticket({ number: 2, description: "x".repeat(500) })]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws", boardId: "board-1", archivedAt: null, status: { not: "closed" } },
        take: 51,
      }),
    );
    const listed = (result as { tickets: { description: string }[] }).tickets[0]!;
    expect(listed.description).toHaveLength(200);
    expect(listed.description.endsWith("…")).toBe(true);
  });

  it("does not split an emoji when it shortens a description", async () => {
    const description = `${"x".repeat(198)}😀tail`;
    const findMany = vi.fn(async () => [ticket({ number: 2, description })]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = await listBoardTickets({ prisma, ticketBoardEnabled: true } as never, {
      spaceId: "ws",
    });

    const listed = (result as { tickets: { description: string }[] }).tickets[0]!;
    expect(listed.description).toBe(`${"x".repeat(198)}…`);
  });

  it("can list archived tickets regardless of whether their status is closed", async () => {
    const findMany = vi.fn(async () => [ticket({ status: "closed", archivedAt: NOW })]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    await expect(
      listBoardTickets({ prisma } as never, { spaceId: "ws", archived: true }),
    ).resolves.toEqual({
      tickets: [expect.objectContaining({ status: "closed", archivedAt: NOW.toISOString() })],
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "ws", boardId: "board-1", archivedAt: { not: null } },
      }),
    );
  });

  it("pages older tickets with a cursor and rejects a bad one", async () => {
    const rows = Array.from({ length: 51 }, (_, index) =>
      ticket({
        id: `t${String(index).padStart(2, "0")}`,
        number: index + 1,
        createdAt: new Date(NOW.getTime() - index * 1000),
      }),
    );
    const findMany = vi.fn(async (_query: unknown) => rows);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const first = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
    });
    expect(first).toEqual({
      tickets: expect.any(Array),
      nextCursor: expect.any(String),
    });
    const page = first as { tickets: { id: string }[]; nextCursor: string };
    expect(page.tickets).toHaveLength(50);
    expect(page.tickets[49]?.id).toBe("t49");

    await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
      cursor: page.nextCursor,
    });
    expect(findMany.mock.calls[1]?.[0]).toEqual({
      where: {
        spaceId: "ws",
        boardId: "board-1",
        archivedAt: null,
        status: { not: "closed" },
        OR: [
          { createdAt: { lt: rows[49]!.createdAt } },
          { createdAt: rows[49]!.createdAt, id: { lt: "t49" } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
    });

    const invalid = await listBoardTickets({ prisma } as never, {
      spaceId: "ws",
      cursor: "not-a-cursor",
    });
    expect(invalid).toEqual({ error: "cursor is invalid." });
  });

  it("returns compact rows for scanning and omits board, space, and creator detail fields", async () => {
    const findMany = vi.fn(async () => [
      ticket({
        id: "t1",
        number: 1,
        title: "Ship release",
        description: "Short note",
        priority: "high",
        createdByBotId: "bot-creator",
        createdByUserId: "user-1",
        completedAt: NOW,
      }),
    ]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = await listBoardTickets({ prisma } as never, { spaceId: "ws" });

    expect(result).toEqual({
      tickets: [
        {
          id: "t1",
          ref: "RAK-1",
          title: "Ship release",
          description: "Short note",
          status: "todo",
          priority: "high",
          assigneeBotId: "bot-1",
          updatedAt: NOW.toISOString(),
        },
      ],
    });
  });

  it("keeps every page within the tool result limit and walks all tickets via nextCursor", async () => {
    const allRows = Array.from({ length: 60 }, (_, index) =>
      ticket({
        id: `cma_ticket_${String(index).padStart(14, "0")}`,
        boardId: "cma_board_000000000000001",
        spaceId: "cma_space_000000000000001",
        number: index + 1,
        title: `Ticket ${index + 1}: ${'"'.repeat(40)}`,
        description: `${'"'.repeat(180)} detail ${index + 1}`,
        assigneeBotId: "cma_bot_00000000000000001",
        createdByBotId: "cma_bot_00000000000000002",
        createdByUserId: "cma_user_0000000000000001",
        createdAt: new Date(NOW.getTime() - index * 1000),
        updatedAt: new Date(NOW.getTime() - index * 1000),
      }),
    );
    const findMany = vi.fn(
      async (query: {
        where: { OR?: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }] };
        take: number;
      }) => {
        const filtered = query.where.OR
          ? allRows.filter((row) => {
              const cursorTime = query.where.OR![0].createdAt.lt.getTime();
              const cursorId = query.where.OR![1].id.lt;
              return (
                row.createdAt.getTime() < cursorTime ||
                (row.createdAt.getTime() === cursorTime && row.id < cursorId)
              );
            })
          : allRows;
        return filtered.slice(0, query.take);
      },
    );
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const seenIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = (await listBoardTickets({ prisma } as never, {
        spaceId: "ws",
        cursor,
      })) as { tickets: { id: string }[]; nextCursor?: string };
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
      expect(page.tickets.length).toBeGreaterThan(0);
      seenIds.push(...page.tickets.map((item) => item.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages <= 20);

    expect(cursor).toBeUndefined();
    expect(pages).toBeGreaterThan(2);
    expect(seenIds).toEqual(allRows.map((row) => row.id));
  });

  it("shortens oversized legacy titles without splitting emojis so pages stay within budget", async () => {
    const oversizedTitle = `${"x".repeat(TICKET_TITLE_MAX_LENGTH - 2)}😀tail`;
    const findMany = vi.fn(async () => [
      ticket({ id: "t1", number: 1, title: oversizedTitle }),
      ticket({ id: "t2", number: 2, title: "Next", createdAt: new Date(NOW.getTime() - 1000) }),
    ]);
    const prisma = { ...boardSpace(), ticket: { findMany } };

    const result = (await listBoardTickets({ prisma } as never, { spaceId: "ws" })) as {
      tickets: { title: string }[];
    };

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(result.tickets[0]?.title).toBe(`${"x".repeat(TICKET_TITLE_MAX_LENGTH - 2)}…`);
    expect(result.tickets).toHaveLength(2);
  });

  it("falls back to ticket id as ref when an imported board prefix exceeds the tool result limit", async () => {
    const oversizedBoard = board({ ticketPrefix: "A".repeat(TOOL_RESULT_TEXT_LIMIT) });
    const rows = Array.from({ length: 52 }, (_, index) =>
      ticket({
        id: `t${String(index).padStart(2, "0")}`,
        number: index + 1,
        title: `Ticket ${index + 1}`,
        createdAt: new Date(NOW.getTime() - index * 1000),
      }),
    );
    const prisma = {
      ...boardSpace(),
      board: {
        ...boardSpace().board,
        findUnique: vi.fn(async () => oversizedBoard),
      },
      ticket: { findMany: vi.fn(async () => rows.slice(0, 51)) },
    };

    const result = (await listBoardTickets({ prisma } as never, { spaceId: "ws" })) as {
      tickets: { id: string; ref: string }[];
      nextCursor?: string;
    };

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_LIMIT);
    expect(result.tickets).toHaveLength(50);
    expect(result.tickets[0]).toMatchObject({ id: "t00", ref: "t00" });
    expect(result.tickets[49]).toMatchObject({ id: "t49", ref: "t49" });
    expect(result.nextCursor).toEqual(expect.any(String));
  });
});

function mutationDeps(initial = ticket()) {
  let current = initial;
  const changes = vi.fn(async (_change: { wakeAssignee: boolean }) => {});
  const tx = {
    board: { update: vi.fn(async () => ({ nextNumber: 2 })) },
    ticket: {
      findFirst: vi.fn(async () => current),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        current = ticket(data);
        return current;
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        current = { ...current, ...data };
        return current;
      }),
    },
    ticketComment: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "comment-1",
        createdAt: NOW,
        updatedAt: NOW,
        authorBot: { name: "Planner" },
        authorUser: null,
        ...data,
      })),
    },
    $queryRaw: vi.fn(async () => []),
  };
  const prisma = {
    ...boardSpace(),
    bot: { findFirst: vi.fn(async () => ({ id: "bot-2" })) },
    ticket: tx.ticket,
    ticketComment: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return {
    deps: { prisma, onTicketChange: changes } as never,
    prisma,
    tx,
    changes,
  };
}

describe("ticket mutations", () => {
  it("archives and restores a ticket without changing its status or reference", async () => {
    const { deps } = mutationDeps();
    const input = { spaceId: "ws", userId: "user-1", id: "t1" };
    const archived = await updateTicket(deps, { ...input, archived: true });
    expect(archived).toHaveProperty("ticket.archivedAt", expect.any(String));
    await expect(updateTicket(deps, { ...input, archived: false })).resolves.toEqual({
      ticket: expect.objectContaining({ ref: "RAK-1", status: "todo", archivedAt: null }),
    });
  });

  it("wakes the existing assignee once when an archived ticket is restored", async () => {
    const { deps, changes } = mutationDeps(ticket({ archivedAt: NOW }));
    const restore = { spaceId: "ws", userId: "user-1", id: "t1", archived: false };

    await updateTicket(deps, restore);
    await updateTicket(deps, restore);

    expect(changes).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ assigneeBotId: "bot-1", wakeAssignee: true }),
    );
    expect(changes).toHaveBeenNthCalledWith(2, expect.objectContaining({ wakeAssignee: false }));
  });

  it.each([
    ["create", "title", TICKET_TITLE_MAX_LENGTH],
    ["create", "description", TICKET_DESCRIPTION_MAX_LENGTH],
    ["update", "title", TICKET_TITLE_MAX_LENGTH],
    ["update", "description", TICKET_DESCRIPTION_MAX_LENGTH],
    ["comment", "body", TICKET_COMMENT_MAX_LENGTH],
  ] as const)(
    "explains an oversized %s %s before database access",
    async (operation, field, limit) => {
      const s = mutationDeps();
      const value = "x".repeat(limit + 1);
      const input = { spaceId: "ws", userId: "user-1", botId: "bot-1", id: "t1" };
      const result =
        operation === "create"
          ? await createTicket(s.deps, { ...input, title: "Ship", [field]: value })
          : operation === "update"
            ? await updateTicket(s.deps, { ...input, [field]: value })
            : await commentTicket(s.deps, { ...input, body: value });

      expect(result).toHaveProperty("error", expect.stringContaining(field));
      expect(result).toHaveProperty("error", expect.stringContaining(String(limit)));
      expect(result).toHaveProperty("error", expect.not.stringContaining(value));
      expect(s.prisma.board.findUnique).not.toHaveBeenCalled();
      expect(s.prisma.bot.findFirst).not.toHaveBeenCalled();
      expect(s.prisma.$transaction).not.toHaveBeenCalled();
      expect(s.changes).not.toHaveBeenCalled();
    },
  );

  it("preserves complete values at the existing length limits", async () => {
    const s = mutationDeps();
    const title = "x".repeat(TICKET_TITLE_MAX_LENGTH);
    const description = "x".repeat(TICKET_DESCRIPTION_MAX_LENGTH);
    const body = "x".repeat(TICKET_COMMENT_MAX_LENGTH);
    const input = { spaceId: "ws", userId: "user-1", botId: "bot-1", id: "t1" };

    await expect(
      createTicket(s.deps, { ...input, title: ` ${title} `, description }),
    ).resolves.toHaveProperty("ticket.title", title);
    expect(s.tx.ticket.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ title, description }) }),
    );
    await expect(
      updateTicket(s.deps, { ...input, title: ` ${title} `, description }),
    ).resolves.toHaveProperty("ticket.description", description);
    expect(s.tx.ticket.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ title, description }) }),
    );
    await expect(commentTicket(s.deps, { ...input, body: ` ${body} ` })).resolves.toHaveProperty(
      "comment.body",
      body,
    );
    expect(s.tx.ticketComment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ body }) }),
    );
  });

  it.each([
    ["title", " "],
    ["priority", "invalid-marker"],
    ["status", "Invalid Status!"],
  ])("keeps invalid %s updates rejected with field-level feedback", async (field, value) => {
    const s = mutationDeps();
    const result = await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      [field]: value,
    });
    expect(result).toHaveProperty("error", expect.stringContaining(field));
    expect(result).toHaveProperty("error", expect.not.stringContaining("invalid-marker"));
    expect(s.prisma.board.findUnique).not.toHaveBeenCalled();
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });

  it("rejects statuses not present in the board workflow without writing", async () => {
    const s = mutationDeps();
    const result = await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      status: "nonexistent_stage",
    });
    expect(result).toHaveProperty("error", expect.stringContaining("status must be one of"));
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });

  it("uses public parameter names and keeps blank comments rejected", async () => {
    const s = mutationDeps();
    await expect(
      createTicket(s.deps, { spaceId: "ws", userId: "user-1", title: "Ship", ownerBotId: "" }),
    ).resolves.toHaveProperty("error", expect.stringContaining("ownerBotId"));
    const result = await commentTicket(s.deps, { spaceId: "ws", id: "", body: " " });
    expect(result).toHaveProperty("error", expect.stringContaining("id:"));
    expect(result).toHaveProperty("error", expect.stringContaining("body:"));
    expect(result).toHaveProperty("error", expect.not.stringContaining("ticketId"));
    expect(s.prisma.board.findUnique).not.toHaveBeenCalled();
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });

  it("allocates a number and wakes the assigned bot once", async () => {
    const s = mutationDeps();
    const result = await createTicket(s.deps, {
      spaceId: "ws",
      botId: "bot-1",
      userId: "user-1",
      title: "  Ship  ",
      ownerBotId: "bot-2",
    });
    expect(result).toEqual({
      ticket: expect.objectContaining({ ref: "RAK-1", title: "Ship", assigneeBotId: "bot-2" }),
    });
    expect(s.tx.board.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { nextNumber: { increment: 1 } } }),
    );
    expect(s.changes).toHaveBeenCalledOnce();
    expect(s.changes).toHaveBeenCalledWith(expect.objectContaining({ wakeAssignee: true }));
  });
  it("wakes on an actual reassignment once, and never on status edits or repeated assignment", async () => {
    const s = mutationDeps();
    await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      ownerBotId: "bot-2",
      status: "doing",
    });
    expect(s.changes).toHaveBeenCalledWith(
      expect.objectContaining({ wakeAssignee: true, assigneeBotId: "bot-2" }),
    );
    await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      ownerBotId: "bot-2",
      status: "done",
    });
    expect(
      s.changes.mock.calls.map(([value]) => (value as { wakeAssignee: boolean }).wakeAssignee),
    ).toEqual([true, false]);
    expect(s.tx.ticket.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "done", completedAt: expect.any(Date) }),
      }),
    );
  });
  it("does not wake a bot creating or assigning a ticket to itself", async () => {
    const s = mutationDeps();
    await createTicket(s.deps, { spaceId: "ws", userId: "user-1", botId: "bot-1", title: "Ship" });
    await updateTicket(s.deps, {
      spaceId: "ws",
      userId: "user-1",
      id: "t1",
      ownerBotId: "bot-2",
      botId: "bot-2",
    });
    expect(s.changes.mock.calls.map(([value]) => value.wakeAssignee)).toEqual([false, false]);
  });
  it("comments without waking the owner", async () => {
    const s = mutationDeps();
    const result = await commentTicket(s.deps, {
      spaceId: "ws",
      botId: "bot-1",
      id: "t1",
      body: " Ready ",
    });
    expect(result).toHaveProperty("comment.authorName", "Planner");
    expect(s.tx.ticketComment.create).toHaveBeenCalledWith({
      include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
      data: expect.objectContaining({ body: "Ready", ticketId: "t1" }),
    });
    expect(s.changes).toHaveBeenCalledWith(expect.objectContaining({ wakeAssignee: false }));
  });
  it("reads tickets with their comments", async () => {
    const s = mutationDeps();
    await expect(getTicket(s.deps, { spaceId: "ws", ref: "RAK-1" })).resolves.toEqual({
      ticket: expect.objectContaining({ ref: "RAK-1" }),
      comments: [],
    });
    expect(s.prisma.ticket.findFirst).toHaveBeenCalledWith({
      where: { number: 1, spaceId: "ws", boardId: "board-1" },
    });
  });
  it("only assigns the acting user's own bots", async () => {
    const s = mutationDeps();
    s.prisma.bot.findFirst.mockResolvedValue(null as never);
    await expect(
      createTicket(s.deps, {
        spaceId: "ws",
        botId: "bot-1",
        userId: "user-1",
        title: "Ship",
        ownerBotId: "other-members-bot",
      }),
    ).resolves.toEqual({ error: "Unknown bot." });
    await expect(
      updateTicket(s.deps, {
        spaceId: "ws",
        userId: "user-1",
        id: "t1",
        ownerBotId: "other-members-bot",
      }),
    ).resolves.toEqual({ error: "Unknown bot." });
    for (const [query] of s.prisma.bot.findFirst.mock.calls as unknown as [unknown][]) {
      expect(query).toEqual({
        where: { id: "other-members-bot", spaceId: "ws", userId: "user-1", archivedAt: null },
        select: { id: true },
      });
    }
    expect(s.prisma.bot.findFirst).toHaveBeenCalledTimes(2);
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    expect(s.changes).not.toHaveBeenCalled();
  });
  it("rejects invalid input and foreign owners before a write", async () => {
    const s = mutationDeps();
    await expect(
      createTicket(s.deps, { spaceId: "ws", userId: "user-1", botId: "bot-1", title: " " }),
    ).resolves.toHaveProperty("error");
    s.prisma.bot.findFirst.mockResolvedValueOnce(null as never);
    await expect(
      updateTicket(s.deps, { spaceId: "ws", userId: "user-1", id: "t1", ownerBotId: "foreign" }),
    ).resolves.toHaveProperty("error");
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("supports custom workflow columns and hands off with stage instructions on status transition", async () => {
    const s = mutationDeps();
    s.prisma.board.findUnique.mockResolvedValue({
      id: "board-1",
      spaceId: "ws",
      name: "Board",
      ticketPrefix: "RAK",
      nextNumber: 5,
      workflowConfig: {
        name: "研发交付",
        description: "",
        statuses: [
          { key: "backlog", name: "Backlog", description: "", category: "unstarted", color: "#9ca3af", icon: "dotted", isSystem: true },
          { key: "todo", name: "待办", description: "", category: "unstarted", color: "#6b7280", icon: "circle", isSystem: true },
          { key: "doing", name: "开发", description: "", category: "started", color: "#eab308", icon: "half", isSystem: true },
          { key: "qa", name: "QA 测试", description: "", category: "started", color: "#8b5cf6", icon: "three_quarters", isSystem: false },
          { key: "done", name: "完成", description: "", category: "done", color: "#3b82f6", icon: "check", isSystem: true },
          { key: "closed", name: "已取消", description: "", category: "closed", color: "#71717a", icon: "cross", isSystem: true },
        ],
        steps: [
          { statusKey: "todo", handler: { type: "none" }, instructions: "" },
          { statusKey: "doing", handler: { type: "bot", botId: "bot-dev" }, instructions: "实现功能" },
          {
            statusKey: "qa",
            handler: { type: "bot", botId: "bot-qa" },
            instructions: "运行回归测试并核验边界条件",
            nextStatusKey: "done",
            backStatusKey: "doing",
          },
          { statusKey: "done", handler: { type: "none" }, instructions: "" },
          { statusKey: "closed", handler: { type: "none" }, instructions: "" },
        ],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    s.tx.ticket.findFirst.mockResolvedValue({
      ...ticket({ id: "t1", status: "doing", assigneeBotId: "bot-dev" }),
    } as never);
    s.tx.ticket.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...ticket({ id: "t1", status: String(data.status ?? "qa") }),
      assigneeBotId: (data.assigneeBotId as string | null) ?? "bot-dev",
    }));

    const result = await updateTicket(s.deps, {
      spaceId: "ws",
      botId: "bot-dev",
      userId: "user-1",
      id: "t1",
      status: "qa",
    });
    expect("ticket" in result && result.ticket.status).toBe("qa");
    expect("ticket" in result && result.ticket.assigneeBotId).toBe("bot-qa");
    expect(s.changes).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketId: "t1",
        assigneeBotId: "bot-qa",
        wakeAssignee: true,
        wakePrompt: expect.stringContaining("运行回归测试并核验边界条件"),
      }),
    );
    const wakePrompt = (s.changes.mock.calls[0]?.[0] as { wakePrompt?: string })?.wakePrompt ?? "";
    expect(wakePrompt).toContain('"done"');
    expect(wakePrompt).toContain('"doing"');
  });

  it("resolves a ticket's project-bound workflow for status validation and bot handoffs", async () => {
    const s = mutationDeps();
    s.prisma.board.findUnique.mockResolvedValue({
      id: "board-1",
      spaceId: "ws",
      name: "Board",
      ticketPrefix: "RAK",
      nextNumber: 5,
      workflowConfig: {
        name: "默认工作流",
        description: "",
        statuses: [
          { key: "todo", name: "待办", description: "", category: "unstarted", color: "#6b7280", icon: "circle", isSystem: true },
          { key: "doing", name: "进行中", description: "", category: "started", color: "#eab308", icon: "half", isSystem: true },
          { key: "sec_audit", name: "安全审计", description: "", category: "started", color: "#ef4444", icon: "three_quarters", isSystem: false },
          { key: "done", name: "完成", description: "", category: "done", color: "#3b82f6", icon: "check", isSystem: true },
          { key: "closed", name: "已取消", description: "", category: "closed", color: "#71717a", icon: "cross", isSystem: true },
        ],
        steps: [
          { statusKey: "todo", handler: { type: "none" }, instructions: "" },
          { statusKey: "doing", handler: { type: "none" }, instructions: "" },
          { statusKey: "done", handler: { type: "none" }, instructions: "" },
          { statusKey: "closed", handler: { type: "none" }, instructions: "" },
        ],
        activeWorkflowId: "default",
        workflows: [
          {
            id: "default",
            name: "默认工作流",
            description: "",
            isDefault: true,
            steps: [
              { statusKey: "todo", handler: { type: "none" }, instructions: "" },
              { statusKey: "doing", handler: { type: "none" }, instructions: "" },
              { statusKey: "done", handler: { type: "none" }, instructions: "" },
              { statusKey: "closed", handler: { type: "none" }, instructions: "" },
            ],
          },
          {
            id: "proj-wf",
            name: "项目专属流",
            description: "",
            isDefault: false,
            steps: [
              { statusKey: "todo", handler: { type: "none" }, instructions: "" },
              {
                statusKey: "sec_audit",
                handler: { type: "bot", botId: "bot-sec" },
                instructions: "执行安全漏洞扫描并输出报告",
                nextStatusKey: "done",
                backStatusKey: "todo",
              },
              { statusKey: "done", handler: { type: "none" }, instructions: "" },
              { statusKey: "closed", handler: { type: "none" }, instructions: "" },
            ],
          },
        ],
        projects: [
          { id: "proj-sec", name: "安全核心", description: "", color: "#ef4444", icon: "target", workflowId: "proj-wf" },
        ],
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    s.tx.ticket.findFirst.mockResolvedValue({
      ...ticket({ id: "t1", status: "todo", projectId: "proj-sec", assigneeBotId: "bot-dev" }),
    } as never);
    s.tx.ticket.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...ticket({ id: "t1", status: String(data.status ?? "sec_audit"), projectId: "proj-sec" }),
      assigneeBotId: (data.assigneeBotId as string | null) ?? "bot-dev",
    }));

    const result = await updateTicket(s.deps, {
      spaceId: "ws",
      botId: "bot-dev",
      userId: "user-1",
      id: "t1",
      status: "sec_audit",
    });

    expect("ticket" in result && result.ticket.status).toBe("sec_audit");
    expect("ticket" in result && result.ticket.assigneeBotId).toBe("bot-sec");
    expect(s.changes).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketId: "t1",
        assigneeBotId: "bot-sec",
        wakeAssignee: true,
        wakePrompt: expect.stringContaining("执行安全漏洞扫描并输出报告"),
      }),
    );
  });

  it("filters board tickets by projectId and rejects unknown projects on create/update", async () => {
    const findMany = vi.fn(async () => [ticket({ number: 3, projectId: "prj-1" })]);
    const listPrisma = { ...boardSpace(), ticket: { findMany } };

    await listBoardTickets({ prisma: listPrisma } as never, {
      spaceId: "ws",
      projectId: "prj-1",
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ projectId: "prj-1" }),
      }),
    );

    await listBoardTickets({ prisma: listPrisma } as never, {
      spaceId: "ws",
      projectId: "none",
    });
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ projectId: null }),
      }),
    );

    const s = mutationDeps();
    await expect(
      createTicket(s.deps, {
        spaceId: "ws",
        userId: "user-1",
        botId: "bot-1",
        title: "Unknown project ticket",
        projectId: "prj-missing",
      }),
    ).resolves.toEqual({ error: "Unknown project." });

    await expect(
      updateTicket(s.deps, {
        spaceId: "ws",
        userId: "user-1",
        id: "t1",
        projectId: "prj-missing",
      }),
    ).resolves.toEqual({ error: "Unknown project." });
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
  });
});
