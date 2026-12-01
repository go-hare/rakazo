import type { MachineHub } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { createDaemonRunGateway } from "./daemon-run-gateway.js";

vi.mock("./daemon-turn-context.js", () => ({
  loadDaemonTurnContext: vi.fn().mockResolvedValue({
    text: "Implement feature",
    system: "You are a coding bot.",
    ticketRef: "RAK-7",
    images: [],
    mcp: {},
    skills: [],
  }),
}));

vi.mock("@rakazo/adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rakazo/adapters")>();
  return {
    ...actual,
    markTicketDoingOnRunStart: vi.fn().mockResolvedValue(undefined),
  };
});

describe("daemonRunGateway project cwd / repoUrl resolution", () => {
  function makeDeps(input: {
    machineKind: "local" | "cloud";
    pinCwd: string;
    ticketProjectId: string | null;
    projects: Array<{ id: string; name: string; cwd?: string; repoUrl?: string }>;
  }) {
    const submitTurn = vi.fn().mockResolvedValue(true);
    const machines = {
      pinned: vi.fn().mockResolvedValue({
        machineId: "mach-1",
        agent: "claude",
        cwd: input.pinCwd,
        permission: "acceptEdits",
        useRakazoModel: false,
      }),
      isOnline: vi.fn().mockReturnValue(true),
      store: {
        getMachine: vi.fn().mockResolvedValue({
          id: "mach-1",
          name: input.machineKind === "cloud" ? "Cloud Sandbox" : "DevMac",
          kind: input.machineKind,
          sandboxProvider: input.machineKind === "cloud" ? "docker" : null,
        }),
        submitTurn,
        touchMachineActivity: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as MachineHub;

    const workflowConfig = {
      statuses: [
        { key: "todo", name: "待办", description: "", category: "unstarted", color: "#6b7280", icon: "circle", isSystem: true },
        { key: "done", name: "完成", description: "", category: "done", color: "#3b82f6", icon: "check", isSystem: true },
        { key: "closed", name: "已取消", description: "", category: "closed", color: "#71717a", icon: "cross", isSystem: true },
      ],
      steps: [
        { statusKey: "todo", handler: { type: "none" }, instructions: "" },
        { statusKey: "done", handler: { type: "none" }, instructions: "" },
        { statusKey: "closed", handler: { type: "none" }, instructions: "" },
      ],
      projects: input.projects.map((p) => ({
        id: p.id,
        name: p.name,
        description: "",
        color: "#3b82f6",
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.repoUrl ? { repoUrl: p.repoUrl } : {}),
      })),
    };

    const runFindUnique = vi
      .fn()
      .mockResolvedValueOnce({
        ticketId: "ticket-7",
        ticket: {
          permissionMode: null,
          projectId: input.ticketProjectId,
          board: { workflowConfig },
        },
      })
      .mockResolvedValue({ status: "completed" });

    const prisma = {
      run: { findUnique: runFindUnique },
      bot: { findUnique: vi.fn().mockResolvedValue({ daemonUncertainUntil: null }) },
    } as unknown as PrismaClient;

    return { prisma, machines, submitTurn };
  }

  const runInput = {
    runId: "run-1",
    attemptId: "att-1",
    leaseOwner: "daemon",
    leaseFence: 1,
    botId: "bot-1",
    spaceId: "space-1",
    threadId: "thread-1",
    userId: "user-1",
    signal: new AbortController().signal,
  };

  it("overrides Bot default cwd with the Board Project cwd on a local machine", async () => {
    const { prisma, machines, submitTurn } = makeDeps({
      machineKind: "local",
      pinCwd: "/Users/apple/bot-default",
      ticketProjectId: "prj-api",
      projects: [
        {
          id: "prj-api",
          name: "Backend API",
          cwd: "/Users/apple/repos/backend-api",
          repoUrl: "https://github.com/org/backend-api.git",
        },
      ],
    });

    const gateway = createDaemonRunGateway(machines, prisma);
    const result = await gateway.run(runInput);

    expect(result).toBe("handled");
    expect(submitTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          cwd: "/Users/apple/repos/backend-api",
          repoUrl: "https://github.com/org/backend-api.git",
          ticketRef: "RAK-7",
        }),
      }),
    );
  });

  it("derives /workspace/<slug> + repoUrl on a cloud sandbox when project cwd is a local Mac path", async () => {
    const { prisma, machines, submitTurn } = makeDeps({
      machineKind: "cloud",
      pinCwd: "/workspace",
      ticketProjectId: "prj-api",
      projects: [
        {
          id: "prj-api",
          name: "Backend API",
          cwd: "/Users/apple/repos/backend-api",
          repoUrl: "https://github.com/org/backend-api.git",
        },
      ],
    });

    const gateway = createDaemonRunGateway(machines, prisma);
    const result = await gateway.run(runInput);

    expect(result).toBe("handled");
    expect(submitTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          cwd: "/workspace/backend-api",
          repoUrl: "https://github.com/org/backend-api.git",
          ticketRef: "RAK-7",
        }),
      }),
    );
  });

  it("falls back to Bot default cwd when ticket has no project", async () => {
    const { prisma, machines, submitTurn } = makeDeps({
      machineKind: "local",
      pinCwd: "/Users/apple/bot-default",
      ticketProjectId: null,
      projects: [
        {
          id: "prj-api",
          name: "Backend API",
          cwd: "/Users/apple/repos/backend-api",
        },
      ],
    });

    const gateway = createDaemonRunGateway(machines, prisma);
    const result = await gateway.run(runInput);

    expect(result).toBe("handled");
    expect(submitTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          cwd: "/Users/apple/bot-default",
          ticketRef: "RAK-7",
        }),
      }),
    );
    expect(submitTurn.mock.calls[0]?.[0]?.payload?.repoUrl).toBeUndefined();
  });
});
