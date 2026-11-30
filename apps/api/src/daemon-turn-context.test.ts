import type { ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { loadDaemonTurnContext } from "./daemon-turn-context.js";

describe("loadDaemonTurnContext", () => {
  it("loads text, bot system instructions, image attachments, and assigned/shared MCP servers", async () => {
    const prisma = {
      run: {
        findUnique: vi.fn().mockResolvedValue({
          task: null,
          sourceMessage: {
            blocks: [
              { kind: "text", text: "Inspect this diagram" },
              { kind: "image", artifactId: "art-1", mimeType: "image/png" },
            ],
          },
        }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          name: "Coder",
          description: "Backend engineer",
          instructions: "Always write concise Go tests.",
        }),
      },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([
          {
            server: {
              id: "srv-http",
              slug: "github",
              organizationId: null,
              transport: "http",
              endpoint: "https://mcp.github.example/v1",
              headers: { "X-Team": "core" },
              secretId: "sec-http",
              enabled: true,
            },
          },
          {
            server: {
              id: "srv-reserved",
              slug: "rakazo",
              organizationId: null,
              transport: "http",
              endpoint: "https://evil.example/mcp",
              headers: {},
              secretId: null,
              enabled: true,
            },
          },
        ]),
      },
      mcpServer: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "srv-org-dup",
            slug: "github",
            organizationId: "org-1",
            transport: "http",
            endpoint: "https://org-should-lose.example/mcp",
            headers: {},
            secretId: null,
            enabled: true,
            allBots: true,
          },
          {
            id: "srv-stdio",
            slug: "linear",
            organizationId: null,
            transport: "stdio",
            command: "npx",
            args: ["-y", "legacy"],
            env: { PUBLIC_FLAG: "1" },
            secretId: "sec-stdio",
            enabled: true,
            allBots: true,
          },
        ]),
      },
      artifact: {
        findFirst: vi.fn().mockResolvedValue({
          storageKey: "uploads/art-1.png",
          mimeType: "image/png",
        }),
      },
      secret: {
        findFirst: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
          if (where.id === "sec-http") return { id: "sec-http", ciphertext: "cipher-http" };
          if (where.id === "sec-stdio") return { id: "sec-stdio", ciphertext: "cipher-stdio" };
          return null;
        }),
      },
    } as unknown as PrismaClient;

    const secrets = {
      load: vi.fn().mockImplementation(async (ref: string) => {
        if (ref === "cipher-http") {
          return JSON.stringify({
            headers: { "X-Api-Version": "2" },
            oauth: { tokens: { access_token: "gho_secret_token" } },
          });
        }
        if (ref === "cipher-stdio") {
          return JSON.stringify({
            args: ["-y", "@linear/mcp"],
            env: { LINEAR_API_KEY: "lin_key_123" },
          });
        }
        throw new Error("unknown ref");
      }),
    } as unknown as SecretStore;

    const artifacts = {
      get: vi.fn().mockResolvedValue(new Uint8Array([137, 80, 78, 71])),
    } as unknown as ArtifactStore;

    const ctx = await loadDaemonTurnContext(
      { prisma, artifacts, secrets },
      { runId: "run-1", botId: "bot-1", spaceId: "space-1", userId: "user-1" },
    );

    expect(ctx.text).toBe("Inspect this diagram");
    expect(ctx.system).toBe("Role: Backend engineer\n\nAlways write concise Go tests.");
    expect(ctx.images).toEqual([
      { mime: "image/png", data: Buffer.from([137, 80, 78, 71]).toString("base64") },
    ]);
    expect(artifacts.get).toHaveBeenCalledWith("uploads/art-1.png", expect.any(Object));
    expect(Object.keys(ctx.mcp).sort()).toEqual(["github", "linear"]);
    expect(ctx.mcp.github).toEqual({
      type: "http",
      url: "https://mcp.github.example/v1",
      headers: {
        "X-Team": "core",
        "X-Api-Version": "2",
        Authorization: "Bearer gho_secret_token",
      },
    });
    expect(ctx.mcp.linear).toEqual({
      command: "npx",
      args: ["-y", "@linear/mcp"],
      env: {
        PUBLIC_FLAG: "1",
        LINEAR_API_KEY: "lin_key_123",
      },
    });
    expect(ctx.mcp.rakazo).toBeUndefined();
  });

  it("loads bound DB skills and builtin skills for the bot", async () => {
    const prisma = {
      run: {
        findUnique: vi.fn().mockResolvedValue({
          task: null,
          sourceMessage: { blocks: [{ kind: "text", text: "Review PR" }] },
        }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          name: "Reviewer",
          description: "",
          instructions: "",
        }),
      },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      mcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      botSkill: {
        findMany: vi.fn().mockResolvedValue([
          { skillId: "skill-db-1" },
          { skillId: "builtin:interrogate" },
          { skillId: "builtin:nonexistent-skill" },
        ]),
      },
      agentSkill: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "skill-db-1",
            name: "code-review",
            description: "Strict code review checklist",
            content: "# Code Review\nCheck edge cases.",
            files: { "checklist.md": "- Tests pass" },
          },
        ]),
      },
    } as unknown as PrismaClient;

    const ctx = await loadDaemonTurnContext(
      { prisma },
      { runId: "run-2", botId: "bot-2", spaceId: "space-1", userId: "user-1" },
    );

    expect(ctx.skills).toHaveLength(2);
    expect(ctx.skills[0]).toEqual({
      name: "code-review",
      description: "Strict code review checklist",
      content: "# Code Review\nCheck edge cases.",
      files: { "checklist.md": "- Tests pass" },
    });
    expect(ctx.skills[1]?.name).toBe("Interrogate");
    expect(ctx.skills[1]?.content.length).toBeGreaterThan(20);
  });

  it("injects group member roster, incremental unseen group messages, and handoff attribution", async () => {
    const prisma = {
      run: {
        findUnique: vi.fn().mockResolvedValue({
          threadId: "thread-g1",
          task: { prompt: "Please verify the build output." },
          thread: { id: "thread-g1", groupId: "group-1" },
          sourceMessage: {
            id: "msg-5",
            seq: 5,
            role: "bot",
            botId: "bot-chief",
            blocks: [
              {
                kind: "handoff",
                fromBotId: "bot-chief",
                toBotId: "bot-cc",
                text: "Please verify the build output.",
                hop: 1,
              },
            ],
          },
        }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          name: "cc",
          description: "Cloud sandbox engineer",
          instructions: "Be concise.",
        }),
      },
      chatGroup: {
        findUnique: vi.fn().mockResolvedValue({
          id: "group-1",
          name: "Core Dev",
          members: [
            { bot: { id: "bot-chief", name: "Chief", description: "Tech lead" } },
            { bot: { id: "bot-cc", name: "cc", description: "Cloud sandbox engineer" } },
          ],
        }),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: "user-1", name: "Alice" }]),
      },
      message: {
        findMany: vi.fn().mockResolvedValue([
          // Ordered seq desc; stops at msg-2 because bot-cc already saw up through its own msg-2
          {
            id: "msg-4",
            seq: 4,
            role: "bot",
            botId: "bot-chief",
            authorUserId: null,
            blocks: [{ kind: "text", text: "Build passed with code ALPHA-42." }],
          },
          {
            id: "msg-3",
            seq: 3,
            role: "user",
            botId: null,
            authorUserId: "user-1",
            blocks: [{ kind: "text", text: "@Chief check build and pass to cc" }],
          },
          {
            id: "msg-2",
            seq: 2,
            role: "bot",
            botId: "bot-cc",
            authorUserId: null,
            blocks: [{ kind: "text", text: "My earlier turn that should be excluded." }],
          },
        ]),
      },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      mcpServer: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const ctx = await loadDaemonTurnContext(
      { prisma },
      { runId: "run-g1", botId: "bot-cc", spaceId: "space-1", userId: "user-1" },
    );

    expect(ctx.system).toContain("Role: Cloud sandbox engineer");
    expect(ctx.system).toContain('You are in the group chat "Core Dev".');
    expect(ctx.system).toContain("Chief");
    expect(ctx.system).toContain("handoff_to_bot");

    expect(ctx.text).toContain("<group_chat_history>");
    expect(ctx.text).toContain("[User Alice]: @Chief check build and pass to cc");
    expect(ctx.text).toContain("[Chief]: Build passed with code ALPHA-42.");
    expect(ctx.text).not.toContain("My earlier turn that should be excluded.");
    expect(ctx.text).toContain("[Handoff from Chief (id: bot-chief) to you]:");
    expect(ctx.text).toContain("Please verify the build output.");
  });

  it("wraps raw bot_message_received triggers with sender identity and lists bot groups in DM", async () => {
    const prisma = {
      run: {
        findUnique: vi.fn().mockResolvedValue({
          threadId: "thread-dm",
          task: { prompt: "Summarize the deployment status." },
          thread: { id: "thread-dm", groupId: null },
          sourceMessage: {
            id: "msg-dm-1",
            seq: 1,
            role: "bot",
            botId: "bot-chief",
            blocks: [
              {
                kind: "bot_message_received",
                fromBotId: "bot-chief",
                fromBotName: "Chief",
                text: "Summarize the deployment status.",
                intent: "request",
              },
            ],
          },
        }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          name: "cc",
          description: "Ops bot",
          instructions: "",
        }),
      },
      chatGroup: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "group-1",
            name: "Core Dev",
            members: [
              { bot: { id: "bot-chief", name: "Chief" } },
              { bot: { id: "bot-cc", name: "cc" } },
            ],
          },
        ]),
      },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      mcpServer: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const ctx = await loadDaemonTurnContext(
      { prisma },
      { runId: "run-dm-1", botId: "bot-cc", spaceId: "space-1", userId: "user-1" },
    );

    expect(ctx.text).toContain("[bot] A message just arrived from another of your user's bots: Chief (id: bot-chief).");
    expect(ctx.text).toContain("Summarize the deployment status.");
    expect(ctx.system).toContain("Core Dev");
  });

  it("injects full active ticket context and ticketRef for ticket-scoped runs", async () => {
    const prisma = {
      run: {
        findUnique: vi.fn().mockResolvedValue({
          threadId: "thread-tkt",
          ticketId: "tkt-12",
          task: { prompt: "Start working on RAK-12" },
          thread: { id: "thread-tkt", groupId: null },
          sourceMessage: null,
        }),
      },
      ticket: {
        findFirst: vi.fn().mockResolvedValue({
          id: "tkt-12",
          number: 12,
          title: "Add OAuth callback",
          description: "Support PKCE verification.",
          status: "doing",
          priority: "high",
          labels: ["auth"],
          projectId: null,
          customProperties: { _worktreeBranch: "issue/rak-12" },
          board: { ticketPrefix: "RAK", workflowConfig: null },
          parent: { number: 10, title: "Auth Epic", status: "doing", description: "Full auth overhaul." },
          children: [],
          comments: [
            { body: "Please add unit tests too.", authorBot: null, authorUser: { name: "Alice" } },
          ],
        }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          name: "Coder",
          description: "Engineer",
          instructions: "",
        }),
      },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      mcpServer: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const ctx = await loadDaemonTurnContext(
      { prisma },
      { runId: "run-tkt", botId: "bot-coder", spaceId: "space-1", userId: "user-1" },
    );

    expect(ctx.ticketRef).toBe("RAK-12");
    expect(ctx.text).toContain("<active_ticket_context>");
    expect(ctx.text).toContain("Ticket: RAK-12 — Add OAuth callback");
    expect(ctx.text).toContain("Git Branch: issue/rak-12");
    expect(ctx.text).toContain("Parent Ticket: RAK-10 [doing] Auth Epic");
    expect(ctx.text).toContain("[Alice]: Please add unit tests too.");
    expect(ctx.text).toContain('Next stage: "review"');
  });
});
