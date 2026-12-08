import { describe, expect, it } from "vitest";
import {
  CreateTicketInput,
  GetTicketInput,
  isTicketCompletedStatus,
  normalizeBoardWorkflow,
  parseTicketRef,
  resolveProjectExecutionTarget,
  resolveTicketWorkflow,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TicketSchema,
  UpdateTicketInput,
} from "./board.js";

describe("parseTicketRef", () => {
  it("matches the prefix case-insensitively and normalizes it", () => {
    expect(parseTicketRef("rak-42")).toEqual({ prefix: "RAK", number: 42 });
    expect(parseTicketRef("  RaK-7  ")).toEqual({ prefix: "RAK", number: 7 });
  });

  it("rejects a reference whose prefix differs from the board", () => {
    expect(parseTicketRef("RAK-42", "RAK")).toEqual({ prefix: "RAK", number: 42 });
    expect(parseTicketRef("rak-42", "RAK")).toEqual({ prefix: "RAK", number: 42 });
    expect(parseTicketRef("ABC-42", "RAK")).toBeNull();
  });

  it("rejects malformed references", () => {
    for (const value of ["RAK", "RAK-", "-42", "RAK 42", "RAK-0", "RAK-007", "42-RAK", ""]) {
      expect(parseTicketRef(value)).toBeNull();
    }
  });

  it("accepts the largest ticket number the database can store", () => {
    expect(parseTicketRef("RAK-2147483647")).toEqual({ prefix: "RAK", number: 2147483647 });
  });

  it.each([
    ["above the database maximum", "2147483648"],
    ["outside JavaScript integer precision", "9007199254740993"],
    ["within the API reference length limit", "9".repeat(115)],
    ["converted to infinity", "9".repeat(400)],
  ])("rejects a ticket number outside the database range: %s", (_label, number) => {
    expect(parseTicketRef(`RAK-${number}`)).toBeNull();
  });
});

describe("ticket contracts", () => {
  const ticket = {
    id: "ticket-1",
    boardId: "board-1",
    spaceId: "space-1",
    number: 1,
    ref: "RAK-1",
    title: "Ship the board",
    description: null,
    status: "todo",
    priority: "normal",
    assigneeBotId: null,
    createdByBotId: null,
    createdByUserId: "user-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    archivedAt: null,
  };

  it("accepts built-in and custom workflow status keys and rejects malformed status keys", () => {
    expect(TicketSchema.parse(ticket).status).toBe("todo");
    expect(TicketSchema.parse({ ...ticket, status: "closed" }).status).toBe("closed");
    expect(TicketSchema.parse({ ...ticket, status: "qa_review" }).status).toBe("qa_review");
    expect(() => TicketSchema.parse({ ...ticket, status: "Bad Status!" })).toThrow();
    expect(() => TicketSchema.parse({ ...ticket, status: "" })).toThrow();
  });

  it("orders statuses with backlog first, closed last, and treats done and closed as completed", () => {
    expect(TICKET_STATUSES).toEqual([
      "backlog",
      "todo",
      "doing",
      "review",
      "blocked",
      "done",
      "closed",
    ]);
    expect(isTicketCompletedStatus("done")).toBe(true);
    expect(isTicketCompletedStatus("closed")).toBe(true);
    expect(isTicketCompletedStatus("review")).toBe(false);
    expect(isTicketCompletedStatus("backlog")).toBe(false);
  });

  it("defaults priority to normal and status to todo while supporting Multica board fields", () => {
    expect(CreateTicketInput.parse({ title: "Ship", assigneeBotId: "bot-1" })).toEqual({
      title: "Ship",
      assigneeBotId: "bot-1",
      status: "todo",
      priority: "normal",
    });
    expect(
      CreateTicketInput.parse({ title: "Ship", assigneeBotId: "bot-1", priority: "urgent" })
        .priority,
    ).toBe("urgent");
    expect(
      CreateTicketInput.parse({ title: "Ship", status: "backlog" }).status,
    ).toBe("backlog");
    expect(() =>
      CreateTicketInput.parse({ title: "Ship", assigneeBotId: "bot-1", priority: "whenever" }),
    ).toThrow();
    expect(TICKET_PRIORITIES).toEqual(["low", "normal", "high", "urgent"]);
  });

  it("requires exactly one of id or ref when fetching", () => {
    expect(GetTicketInput.parse({ ref: "RAK-1" })).toEqual({ ref: "RAK-1" });
    expect(GetTicketInput.parse({ id: "ticket-1" })).toEqual({ id: "ticket-1" });
    expect(() => GetTicketInput.parse({})).toThrow();
    expect(() => GetTicketInput.parse({ id: "ticket-1", ref: "RAK-1" })).toThrow();
  });

  it("allows unassigned tickets on create and clearing assignee on update", () => {
    expect(CreateTicketInput.parse({ title: "Ship" }).assigneeBotId).toBeUndefined();
    expect(UpdateTicketInput.parse({ id: "ticket-1", assigneeBotId: "bot-2" }).assigneeBotId).toBe(
      "bot-2",
    );
    expect(UpdateTicketInput.parse({ id: "ticket-1", assigneeBotId: null }).assigneeBotId).toBe(
      null,
    );
  });

  it("normalizes multi-workflow configs and preserves labels, properties, and quick actions", () => {
    const normalized = normalizeBoardWorkflow({
      name: "研发交付",
      description: "Delivery pipeline",
      statuses: [
        { key: "qa", name: "QA 测试", category: "started", color: "#8b5cf6", icon: "three_quarters" },
        { key: "todo", name: "待办", category: "unstarted", color: "#6b7280", icon: "circle" },
        { key: "done", name: "完成", category: "done", color: "#3b82f6", icon: "check" },
      ],
      steps: [
        { statusKey: "todo", handler: { type: "none" }, instructions: "" },
        { statusKey: "qa", handler: { type: "bot", botId: "bot-qa" }, instructions: "Test it" },
        { statusKey: "done", handler: { type: "none" }, instructions: "" },
      ],
      labelsCatalog: [{ id: "l1", name: "bug", color: "#ef4444", description: "Defect" }],
      properties: [
        {
          id: "p1",
          key: "module",
          name: "所属模块",
          type: "select",
          description: "",
          options: [{ id: "o1", label: "Web", color: "#3b82f6" }],
        },
      ],
      quickActions: [
        {
          id: "q1",
          name: "代码审查",
          description: "",
          prompt: "Review {{ref}}",
          targetBotId: "bot-qa",
          setStatus: "qa",
        },
      ],
    });
    expect(normalized.workflows?.length).toBe(2);
    expect(normalized.workflows?.[0]?.id).toBe("default");
    expect(normalized.activeWorkflowId).toBe("custom-1");
    expect(normalized.steps.map((s) => s.statusKey)).toEqual(["todo", "qa", "done", "closed"]);
    expect(normalized.labelsCatalog).toHaveLength(1);
    expect(normalized.properties).toHaveLength(1);
    expect(normalized.quickActions).toHaveLength(1);
  });

  it("defaults ticket customProperties to empty object and accepts typed values", () => {
    expect(TicketSchema.parse(ticket).customProperties).toEqual({});
    expect(
      TicketSchema.parse({
        ...ticket,
        customProperties: { module: "Web", hours: 3, verified: true, empty: null },
      }).customProperties,
    ).toEqual({ module: "Web", hours: 3, verified: true, empty: null });
  });

  it("resolves a project's bound workflow when present and falls back to the space workflow otherwise", () => {
    const base = normalizeBoardWorkflow({
      name: "默认工作流",
      description: "",
      statuses: [
        { key: "todo", name: "待办", description: "", category: "unstarted", color: "#6b7280", icon: "circle", isSystem: true },
        { key: "qa_stage", name: "QA 回归", description: "", category: "started", color: "#8b5cf6", icon: "three_quarters", isSystem: false },
        { key: "done", name: "完成", description: "", category: "done", color: "#3b82f6", icon: "check", isSystem: true },
        { key: "closed", name: "已取消", description: "", category: "closed", color: "#71717a", icon: "cross", isSystem: true },
      ],
      steps: [
        { statusKey: "todo", handler: { type: "none" }, instructions: "" },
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
            { statusKey: "done", handler: { type: "none" }, instructions: "" },
            { statusKey: "closed", handler: { type: "none" }, instructions: "" },
          ],
        },
        {
          id: "release",
          name: "发版流程",
          description: "Release flow",
          isDefault: false,
          steps: [
            { statusKey: "todo", handler: { type: "none" }, instructions: "" },
            { statusKey: "qa_stage", handler: { type: "bot", botId: "bot-qa" }, instructions: "Run QA" },
            { statusKey: "done", handler: { type: "none" }, instructions: "" },
            { statusKey: "closed", handler: { type: "none" }, instructions: "" },
          ],
        },
      ],
      projects: [
        { id: "proj-rel", name: "发布项目", description: "", color: "#6366f1", workflowId: "release" },
        { id: "proj-def", name: "常规项目", description: "", color: "#3b82f6", workflowId: null },
      ],
      savedViews: [
        { id: "view-1", name: "高优视图", statuses: [], priorities: ["high"], assigneeIds: [], labels: [], runningOnly: false },
      ],
    });

    expect(base.projects).toHaveLength(2);
    expect(base.savedViews).toHaveLength(1);
    expect(resolveTicketWorkflow(base, null).activeWorkflowId).toBe("default");
    expect(resolveTicketWorkflow(base, "proj-def").activeWorkflowId).toBe("default");
    expect(resolveTicketWorkflow(base, "unknown-proj").activeWorkflowId).toBe("default");

    const projectWf = resolveTicketWorkflow(base, "proj-rel");
    expect(projectWf.activeWorkflowId).toBe("release");
    expect(projectWf.steps.some((s) => s.statusKey === "qa_stage")).toBe(true);
    expect(projectWf.steps.find((s) => s.statusKey === "qa_stage")?.handler).toEqual({
      type: "bot",
      botId: "bot-qa",
    });
  });

  it("normalizes project cwd/repoUrl and resolves execution targets for local and cloud machines", () => {
    const normalized = normalizeBoardWorkflow({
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
      projects: [
        {
          id: "prj-web",
          name: "Rakazo Web",
          description: "",
          color: "#3b82f6",
          cwd: "  /Users/apple/repos/rakazo-web  ",
          repoUrl: "  https://github.com/go-hare/rakazo.git  ",
        },
        {
          id: "prj-cloud",
          name: "Cloud Repo",
          description: "",
          color: "#10b981",
          cwd: "/workspace/custom-app",
          repoUrl: "https://github.com/org/custom-app.git",
        },
        {
          id: "prj-empty",
          name: "Empty Project",
          description: "",
          color: "#6b7280",
          cwd: "   ",
          repoUrl: "",
        },
      ],
    });

    const [webProj, cloudProj, emptyProj] = normalized.projects!;
    expect(webProj?.cwd).toBe("/Users/apple/repos/rakazo-web");
    expect(webProj?.repoUrl).toBe("https://github.com/go-hare/rakazo.git");
    expect(emptyProj?.cwd).toBeUndefined();
    expect(emptyProj?.repoUrl).toBeUndefined();

    // Local machine uses project.cwd over Bot fallback cwd
    expect(
      resolveProjectExecutionTarget({
        project: webProj,
        machineKind: "local",
        fallbackCwd: "/Users/apple/default-bot-dir",
      }),
    ).toEqual({
      cwd: "/Users/apple/repos/rakazo-web",
      repoUrl: "https://github.com/go-hare/rakazo.git",
      source: "project_cwd",
      projectId: "prj-web",
      projectName: "Rakazo Web",
    });

    // Cloud machine ignores Mac local path and derives /workspace/<slug> from repoUrl
    expect(
      resolveProjectExecutionTarget({
        project: webProj,
        machineKind: "cloud",
        fallbackCwd: "/workspace",
      }),
    ).toEqual({
      cwd: "/workspace/rakazo-web",
      repoUrl: "https://github.com/go-hare/rakazo.git",
      source: "project_repo",
      projectId: "prj-web",
      projectName: "Rakazo Web",
    });

    // Cloud machine honors explicit /workspace/... project cwd
    expect(
      resolveProjectExecutionTarget({
        project: cloudProj,
        machineKind: "cloud",
        fallbackCwd: "/workspace",
      }),
    ).toEqual({
      cwd: "/workspace/custom-app",
      repoUrl: "https://github.com/org/custom-app.git",
      source: "project_cwd",
      projectId: "prj-cloud",
      projectName: "Cloud Repo",
    });

    // Empty project falls back to Bot cwd
    expect(
      resolveProjectExecutionTarget({
        project: emptyProj,
        machineKind: "local",
        fallbackCwd: "/Users/apple/default-bot-dir",
      }),
    ).toEqual({
      cwd: "/Users/apple/default-bot-dir",
      source: "bot_fallback",
      projectId: "prj-empty",
      projectName: "Empty Project",
    });

    // Ticket without project falls back to Bot cwd
    expect(
      resolveProjectExecutionTarget({
        project: null,
        machineKind: "local",
        fallbackCwd: "/Users/apple/default-bot-dir",
      }),
    ).toEqual({
      cwd: "/Users/apple/default-bot-dir",
      source: "bot_fallback",
    });
  });
});
