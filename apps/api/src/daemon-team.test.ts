import {
  commentTicket,
  createTicket,
  getTicket,
  handoffToGroupBot,
  listBoardTickets,
  messageBot,
  updateTicket,
} from "@rakazo/adapters";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleDaemonTeam } from "./daemon-team.js";

vi.mock("@rakazo/adapters", () => ({
  messageBot: vi.fn(),
  handoffToGroupBot: vi.fn(),
  listBoardTickets: vi.fn(),
  getTicket: vi.fn(),
  createTicket: vi.fn(),
  updateTicket: vi.fn(),
  commentTicket: vi.fn(),
}));

const push = vi.fn();
const events = { append: vi.fn(), notify: vi.fn() } as unknown as ThreadEvents;
const jobs = { enqueue: vi.fn(), cancel: vi.fn(), close: vi.fn() } as unknown as JobPublisher;

const run = {
  id: "run",
  spaceId: "space",
  threadId: "thread",
  botId: "sender",
  userId: "user",
  sourceMessageId: null,
  bot: { name: "Chief" },
  thread: { groupId: "group" },
};

function prismaFor(found: typeof run | null) {
  return {
    run: { findFirst: vi.fn().mockResolvedValue(found) },
    bot: {
      findMany: vi.fn().mockResolvedValue([
        { id: "sender", name: "Chief", description: "Lead" },
        { id: "peer", name: "Ops", description: "Ops" },
      ]),
    },
    chatGroup: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "group",
          name: "Desk",
          members: [{ bot: { id: "sender", name: "Chief" } }, { bot: { id: "peer", name: "Ops" } }],
        },
      ]),
    },
  } as unknown as PrismaClient;
}

describe("daemon team actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists bots and groups for the active turn", async () => {
    const prisma = prismaFor(run);
    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req",
        tool: "list_fleet",
        input: {},
      },
    });
    expect(push).toHaveBeenCalledWith(
      "machine",
      expect.objectContaining({
        type: "team_result",
        requestId: "req",
        ok: true,
      }),
    );
    const payload = push.mock.calls[0]?.[1] as { text: string };
    expect(JSON.parse(payload.text)).toEqual({
      bots: [
        { id: "sender", name: "Chief", description: "Lead" },
        { id: "peer", name: "Ops", description: "Ops" },
      ],
      groups: [
        {
          id: "group",
          name: "Desk",
          members: [
            { id: "sender", name: "Chief" },
            { id: "peer", name: "Ops" },
          ],
        },
      ],
    });
  });

  it("delivers message_bot through the shared sender", async () => {
    vi.mocked(messageBot).mockResolvedValue({
      ok: true,
      botId: "peer",
      name: "Ops",
      delivered: "hello",
      note: "sent",
    });
    await handleDaemonTeam({
      prisma: prismaFor(run),
      events,
      jobs,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-2",
        tool: "message_bot",
        input: { confirm_name: "Ops", message: "hello" },
      },
    });
    expect(messageBot).toHaveBeenCalledWith(
      expect.objectContaining({ prisma: expect.anything(), jobs }),
      expect.objectContaining({ id: "run", botId: "sender" }),
      { id: "sender", name: "Chief" },
      expect.objectContaining({
        confirm_name: "Ops",
        message: "hello",
        deliveryKey: "req-2",
      }),
    );
    expect(push.mock.calls[0]?.[1]).toMatchObject({ ok: true, requestId: "req-2" });
  });

  it("rejects an unknown team tool", async () => {
    await handleDaemonTeam({
      prisma: prismaFor(run),
      events,
      jobs,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-3",
        tool: "create_group",
        input: {},
      },
    });
    expect(push).toHaveBeenCalledWith(
      "machine",
      expect.objectContaining({
        ok: false,
        requestId: "req-3",
        text: "Unknown team tool: create_group",
      }),
    );
    expect(messageBot).not.toHaveBeenCalled();
  });

  it("bridges Kanban ticket_get, ticket_update (including ref lookup), and ticket_comment", async () => {
    const onTicketChange = vi.fn();
    vi.mocked(getTicket).mockResolvedValue({
      ticket: {
        id: "tkt_1",
        ref: "RAK-1",
        title: "测试",
        status: "todo",
      },
      comments: [],
    } as never);
    vi.mocked(updateTicket).mockResolvedValue({
      ticket: { id: "tkt_1", ref: "RAK-1", status: "doing" },
    } as never);
    vi.mocked(commentTicket).mockResolvedValue({
      comment: { id: "cmt_1", body: "Started working" },
    } as never);
    vi.mocked(listBoardTickets).mockResolvedValue({ tickets: [] } as never);
    vi.mocked(createTicket).mockResolvedValue({
      ticket: { id: "tkt_2", ref: "RAK-2" },
    } as never);

    const prisma = prismaFor(run);
    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      onTicketChange,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-t1",
        tool: "ticket_get",
        input: { ref: "RAK-1" },
      },
    });
    expect(getTicket).toHaveBeenCalledWith(
      { prisma, onTicketChange },
      { spaceId: "space", ref: "RAK-1" },
    );
    expect(push.mock.calls[0]?.[1]).toMatchObject({ ok: true, requestId: "req-t1" });

    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      onTicketChange,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-t2",
        tool: "ticket_update",
        input: {
          id: "RAK-1",
          status: "doing",
          projectId: "prj-1",
          customProperties: { module: "Web" },
        },
      },
    });
    expect(updateTicket).toHaveBeenCalledWith(
      { prisma, onTicketChange },
      expect.objectContaining({
        spaceId: "space",
        botId: "sender",
        userId: "user",
        id: "tkt_1",
        status: "doing",
        projectId: "prj-1",
        customProperties: { module: "Web" },
      }),
    );
    expect(push.mock.calls[1]?.[1]).toMatchObject({ ok: true, requestId: "req-t2" });

    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      onTicketChange,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-t3",
        tool: "ticket_comment",
        input: { id: "tkt_1", body: "Started working" },
      },
    });
    expect(commentTicket).toHaveBeenCalledWith(
      { prisma, onTicketChange },
      { spaceId: "space", botId: "sender", userId: "user", id: "tkt_1", body: "Started working" },
    );
    expect(push.mock.calls[2]?.[1]).toMatchObject({ ok: true, requestId: "req-t3" });
  });

  it("passes active run lease into handoffToGroupBot", async () => {
    vi.mocked(handoffToGroupBot).mockResolvedValue({
      ok: true,
      botId: "peer",
      runId: "run-next",
      groupId: "group",
      groupName: "Desk",
      note: "Handoff recorded.",
    });
    const leasedRun = { ...run, leaseOwner: "daemon", leaseFence: 7 };
    await handleDaemonTeam({
      prisma: prismaFor(leasedRun),
      events,
      jobs,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-h1",
        tool: "handoff_to_bot",
        input: { confirm_name: "Ops", message: "Take over QA." },
      },
    });
    expect(handoffToGroupBot).toHaveBeenCalledWith(
      expect.objectContaining({
        runLease: { runId: "run", owner: "daemon", fence: 7 },
      }),
      expect.objectContaining({ id: "run", botId: "sender" }),
      "group",
      expect.objectContaining({
        confirm_name: "Ops",
        message: "Take over QA.",
        deliveryKey: "req-h1",
      }),
    );
    expect(push.mock.calls[0]?.[1]).toMatchObject({ ok: true, requestId: "req-h1" });
  });

  it("only marks ticket_update callback when status is explicitly updated", async () => {
    vi.mocked(getTicket).mockResolvedValue({
      ticket: { id: "tkt_1", ref: "RAK-1", title: "T", status: "doing" },
      comments: [],
    } as never);
    vi.mocked(updateTicket).mockResolvedValue({
      ticket: { id: "tkt_1", ref: "RAK-1", status: "doing" },
    } as never);

    const onTicketToolCalled = vi.fn();
    const prisma = prismaFor(run);

    // Updating only labels must NOT trigger onTicketToolCalled("ticket_update")
    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      onTicketToolCalled,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-label",
        tool: "ticket_update",
        input: { id: "RAK-1", labels: ["backend"] },
      },
    });
    expect(onTicketToolCalled).not.toHaveBeenCalled();

    // Updating status MUST trigger onTicketToolCalled("ticket_update")
    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      onTicketToolCalled,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-status",
        tool: "ticket_update",
        input: { id: "RAK-1", status: "blocked" },
      },
    });
    expect(onTicketToolCalled).toHaveBeenCalledWith("ticket_update");
  });

  it("instructs the bot not to execute inline when ticket_create dispatches asynchronously", async () => {
    vi.mocked(createTicket).mockResolvedValue({
      ticket: {
        id: "tkt_11",
        ref: "RAK-11",
        title: "Inspect desktop",
        status: "todo",
        assigneeBotId: "sender",
      },
    } as never);
    const prisma = prismaFor(run);
    await handleDaemonTeam({
      prisma,
      events,
      jobs,
      push,
      frame: {
        type: "team",
        machineId: "machine",
        threadId: "thread",
        turnId: "turn",
        requestId: "req-async",
        tool: "ticket_create",
        input: { title: "Inspect desktop" },
      },
    });
    const reply = push.mock.calls[0]?.[1] as { ok: boolean; text: string };
    expect(reply.ok).toBe(true);
    const parsed = JSON.parse(reply.text) as { dispatched?: boolean; note?: string };
    expect(parsed.dispatched).toBe(true);
    expect(parsed.note).toContain("Do NOT execute the ticket work inline");
  });
});
