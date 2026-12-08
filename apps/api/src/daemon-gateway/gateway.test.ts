import { createServer } from "node:http";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { DaemonWebSocket } from "@rakazo/adapters";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createTeamDaemonGateway, hashDaemonToken, TEAM_WS_EVENTS } from "./index.js";

vi.mock("@rakazo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rakazo/db")>();
  return {
    ...actual,
    runAsSystem: async (_reason: string, fn: () => Promise<unknown>) => fn(),
  };
});

vi.mock("../daemon-run-gateway.js", () => ({
  completeDaemonTurn: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../daemon-turn-context.js", () => ({
  loadDaemonTurnContext: vi.fn().mockResolvedValue({
    text: "Fix bug in demo repo",
    system: "You are Coder.",
    ticketRef: "RAK-42",
    images: [],
    mcp: {},
    skills: [
      {
        name: "code-review",
        description: "Review diffs cleanly",
        content: "# Code Review\nCheck edge cases.",
      },
    ],
  }),
}));

vi.mock("../daemon-team.js", () => ({
  executeDaemonTeamToolForRun: vi.fn().mockResolvedValue({
    ok: true,
    text: JSON.stringify({ id: "comment-1", ok: true }),
  }),
}));

describe("TeamDaemonGateway full /api/daemon/* protocol", () => {
  function createFixture() {
    const token = "mul_test_daemon_token_1234567890";
    const tokenHash = hashDaemonToken(token);
    const machine = {
      id: "mach-1",
      userId: "user-1",
      daemonId: "daemon-mac-01",
      spaceId: null as string | null,
      name: "DevMac",
      kind: "local",
      sandboxProvider: null,
      defaultCwd: "/Users/apple/default",
      sessionId: null,
      revokedAt: null,
      tokenHash,
      user: { name: "Alice", email: "alice@rakazo.local", deactivatedAt: null },
    };

    const runtimes = new Map<
      string,
      {
        id: string;
        machineId: string;
        spaceId: string;
        userId: string;
        provider: string;
        name: string;
        version: string | null;
        profileId: string | null;
        runtimeMode: string | null;
        status: string;
        offlineReason: unknown;
        lastSeenAt: Date | null;
      }
    >();

    const runs = new Map<
      string,
      {
        id: string;
        spaceId: string;
        botId: string;
        threadId: string;
        userId: string;
        ticketId: string | null;
        status: string;
        leaseOwner: string | null;
        leaseFence: number;
        deviceId: string | null;
        deviceTurnId: string | null;
        daemonRuntimeId: string | null;
        daemonDispatchedAt: Date | null;
        daemonAuthTokenHash: string | null;
        daemonMcpTokenHash: string | null;
        daemonCapabilities: string[];
        daemonWorkDir: string | null;
        daemonBranchName: string | null;
        startedAt: Date | null;
        completedAt: Date | null;
        modelId: string | null;
        thinkingLevel: string | null;
      }
    >();

    const actions = new Map<
      string,
      {
        id: string;
        runtimeId: string;
        kind: string;
        status: string;
        requestPayload: Record<string, unknown>;
        resultPayload: unknown;
        createdAt: Date;
        expiresAt: Date;
      }
    >();

    const cursors = new Map<string, Record<string, unknown>>();
    const appendedEvents: Array<Record<string, unknown>> = [];

    const prisma = {
      daemonMachine: {
        findFirst: vi.fn(async ({ where }: { where: { tokenHash?: string } }) => {
          if (where.tokenHash === tokenHash && !machine.revokedAt) return machine;
          return null;
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(machine, data);
          return machine;
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      },
      spaceMember: {
        findMany: vi.fn(async () => [{ space: { id: "space-1", name: "Core Space" } }]),
        findFirst: vi.fn(async ({ where }: { where: { spaceId: string } }) =>
          where.spaceId === "space-1" ? { id: "sm-1" } : null,
        ),
      },
      board: {
        findUnique: vi.fn(async () => ({
          workflowConfig: {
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
                id: "prj-1",
                name: "Demo Repo",
                description: "Demo repo",
                color: "#3b82f6",
                cwd: "/Users/apple/repos/demo",
                repoUrl: "https://github.com/go-hare/demo.git",
              },
            ],
          },
        })),
      },
      daemonRuntime: {
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          for (const rt of runtimes.values()) {
            if (where.id && rt.id !== where.id) continue;
            if (where.machineId && rt.machineId !== where.machineId) continue;
            if (where.spaceId && rt.spaceId !== where.spaceId) continue;
            if (where.provider && rt.provider !== where.provider) continue;
            return rt;
          }
          return null;
        }),
        findMany: vi.fn(async ({ where }: { where: { id?: { in?: string[] } } }) => {
          const ids = where?.id?.in;
          return [...runtimes.values()]
            .filter((r) => !ids || ids.includes(r.id))
            .map((r) => ({ ...r, machine }));
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            id: String(data.id),
            machineId: String(data.machineId),
            spaceId: String(data.spaceId),
            userId: String(data.userId),
            provider: String(data.provider),
            name: String(data.name),
            version: (data.version as string | null) ?? null,
            profileId: (data.profileId as string | null) ?? null,
            runtimeMode: (data.runtimeMode as string | null) ?? null,
            status: String(data.status ?? "online"),
            offlineReason: null,
            lastSeenAt: (data.lastSeenAt as Date | null) ?? new Date(),
          };
          runtimes.set(row.id, row);
          return row;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const existing = runtimes.get(where.id)!;
          Object.assign(existing, data);
          return existing;
        }),
        updateMany: vi.fn(async ({ where, data }: { where: { id?: string }; data: Record<string, unknown> }) => {
          if (where.id && runtimes.has(where.id)) {
            Object.assign(runtimes.get(where.id)!, data);
            return { count: 1 };
          }
          return { count: 0 };
        }),
      },
      daemonRuntimeAction: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            id: String(data.id),
            runtimeId: String(data.runtimeId),
            kind: String(data.kind),
            status: String(data.status ?? "pending"),
            requestPayload: (data.requestPayload as Record<string, unknown>) ?? {},
            resultPayload: null,
            createdAt: new Date(),
            expiresAt: data.expiresAt as Date,
          };
          actions.set(row.id, row);
          return row;
        }),
        findMany: vi.fn(async ({ where }: { where: { runtimeId: string; status: string } }) =>
          [...actions.values()].filter(
            (a) => a.runtimeId === where.runtimeId && a.status === where.status,
          ),
        ),
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id?: string | { in: string[] } };
            data: Record<string, unknown>;
          }) => {
            const ids =
              typeof where.id === "string"
                ? [where.id]
                : Array.isArray(where.id?.in)
                  ? where.id.in
                  : [];
            let count = 0;
            for (const id of ids) {
              const row = actions.get(id);
              if (row) {
                Object.assign(row, data);
                count += 1;
              }
            }
            return { count };
          },
        ),
      },
      daemonSessionCursor: {
        findUnique: vi.fn(async () => ({
          sessionId: "sess-prev-1",
          workDir: "/tmp/prev-workdir",
          durableWorkDir: null,
        })),
        upsert: vi.fn(async ({ where, create, update }: { where: unknown; create: Record<string, unknown>; update: Record<string, unknown> }) => {
          const key = JSON.stringify(where);
          cursors.set(key, { ...(cursors.get(key) ?? create), ...update });
          return cursors.get(key);
        }),
        deleteMany: vi.fn(async () => ({ count: 1 })),
      },
      daemonAssignment: {
        findUnique: vi.fn(async () => ({
          cwd: "/Users/apple/bot-default",
          agent: "claude",
          useRakazoModel: false,
        })),
      },
      bot: {
        findFirst: vi.fn(async () => ({
          id: "bot-1",
          name: "Coder",
          description: "Coding specialist",
          instructions: "Write clean code.",
        })),
        findUnique: vi.fn(async () => ({ name: "Coder" })),
      },
      user: {
        findUnique: vi.fn(async () => ({ id: "user-1", name: "Alice", email: "alice@rakazo.local" })),
      },
      thread: {
        findFirst: vi.fn(async () => ({ groupId: null, group: null })),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "thread-1" ? { id: "thread-1", createdAt: new Date("2026-12-01T00:00:00Z") } : null,
        ),
      },
      ticket: {
        findMany: vi.fn(async () => [
          { id: "ticket-1", status: "done", updatedAt: new Date("2026-12-01T00:00:00Z") },
        ]),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "ticket-1"
            ? { status: "done", updatedAt: new Date("2026-12-01T00:00:00Z") }
            : null,
        ),
      },
      steeringMessage: {
        findFirst: vi.fn(async () => ({
          id: "steer-1",
          message: {
            role: "user",
            blocks: [{ kind: "text", text: "Also add a unit test!" }],
            authorUserId: "user-1",
            botId: null,
          },
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      run: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const r = runs.get(where.id);
          if (!r) return null;
          return {
            ...r,
            ticket: r.ticketId
              ? {
                  number: 42,
                  title: "Fix bug",
                  projectId: "prj-1",
                  board: {
                    ticketPrefix: "RAK",
                    workflowConfig: {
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
                          id: "prj-1",
                          name: "Demo Repo",
                          description: "Demo repo",
                          color: "#3b82f6",
                          cwd: "/Users/apple/repos/demo",
                          repoUrl: "https://github.com/go-hare/demo.git",
                        },
                      ],
                    },
                  },
                }
              : null,
          };
        }),
        findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
          for (const r of runs.values()) {
            if (where.id && r.id !== where.id) continue;
            if (where.OR && Array.isArray(where.OR)) {
              const matched = (where.OR as Array<Record<string, unknown>>).some(
                (cond) =>
                  (cond.daemonMcpTokenHash && cond.daemonMcpTokenHash === r.daemonMcpTokenHash) ||
                  (cond.daemonAuthTokenHash && cond.daemonAuthTokenHash === r.daemonAuthTokenHash),
              );
              if (!matched) continue;
            }
            return r;
          }
          return null;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const r = runs.get(where.id)!;
          Object.assign(r, data);
          return r;
        }),
        updateMany: vi.fn(async ({ where, data }: { where: { id?: string | { in: string[] } }; data: Record<string, unknown> }) => {
          const ids =
            typeof where.id === "string"
              ? [where.id]
              : Array.isArray(where.id?.in)
                ? where.id.in
                : [];
          for (const id of ids) {
            const r = runs.get(id);
            if (r) Object.assign(r, data);
          }
          return { count: ids.length };
        }),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          $queryRaw: vi.fn(async () =>
            [...runs.values()].filter(
              (r) => r.status === "running" && r.daemonRuntimeId && r.daemonDispatchedAt === null,
            ),
          ),
          run: {
            updateMany: vi.fn(
              async ({
                where,
                data,
              }: {
                where: { id: { in: string[] } };
                data: Record<string, unknown>;
              }) => {
                for (const id of where.id.in) {
                  const r = runs.get(id);
                  if (r) Object.assign(r, data);
                }
                return { count: where.id.in.length };
              },
            ),
          },
        };
        return fn(tx);
      }),
    } as unknown as PrismaClient;

    const events = {
      append: vi.fn(async (ev: Record<string, unknown>) => {
        appendedEvents.push(ev);
      }),
      notify: vi.fn(async () => undefined),
      finalizeRun: vi.fn(async () => ({ continuationRunId: null })),
    } as unknown as Pick<ThreadEvents, "append" | "notify" | "finalizeRun">;

    const gateway = createTeamDaemonGateway({ prisma, events });
    const app = new Hono();
    gateway.mount(app, async () => null);

    return { app, gateway, token, runs, runtimes, actions, cursors, appendedEvents };
  }

  it("handles auth, ETag workspaces, register, heartbeat (404 semantics + actions), claim, start, stream, supplements, plugin-hooks, complete, and gc-check", async () => {
    const { app, gateway, token, runs, actions, appendedEvents } = createFixture();
    const authHeader = { Authorization: `Bearer ${token}` };

    // 1. /api/me & /api/tokens/current/renew
    const meRes = await app.request("/api/me", { headers: authHeader });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({ id: "user-1", name: "Alice", email: "alice@rakazo.local" });

    const renewRes = await app.request("/api/tokens/current/renew", {
      method: "POST",
      headers: authHeader,
    });
    expect(renewRes.status).toBe(200);
    expect((await renewRes.json()).renewed).toBe(true);

    // 2. /api/daemon/workspaces ETag & 304
    const ws1 = await app.request("/api/daemon/workspaces", { headers: authHeader });
    expect(ws1.status).toBe(200);
    const etag = ws1.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(await ws1.json()).toEqual([{ id: "space-1", name: "Core Space" }]);

    const ws304 = await app.request("/api/daemon/workspaces", {
      headers: { ...authHeader, "If-None-Match": etag! },
    });
    expect(ws304.status).toBe(304);

    // 3. Register runtime
    const regRes = await app.request("/api/daemon/register", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace_id: "space-1",
        daemon_id: "daemon-mac-01",
        device_name: "DevMac",
        cli_version: "rakazo-team-v1",
        runtimes: [{ name: "Claude Code", type: "claude", version: "2.1.0", status: "online" }],
      }),
    });
    expect(regRes.status).toBe(200);
    const regJson = await regRes.json();
    expect(regJson.runtimes).toHaveLength(1);
    const runtimeId = regJson.runtimes[0].id as string;
    expect(regJson.repos).toEqual([
      { url: "https://github.com/go-hare/demo.git", description: "Demo repo" },
    ]);

    // 4. Heartbeat 404 exact error body + pending action delivery
    const missingHb = await app.request("/api/daemon/heartbeat", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ runtime_id: "does-not-exist" }),
    });
    expect(missingHb.status).toBe(404);
    expect((await missingHb.json()).error).toBe("runtime not found");

    const { id: modelActionId } = await gateway.enqueueRuntimeAction({
      runtimeId,
      kind: "model_list",
    });
    const hbRes = await app.request("/api/daemon/heartbeat", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ runtime_id: runtimeId, supports_batch_import: true }),
    });
    expect(hbRes.status).toBe(200);
    const hbJson = await hbRes.json();
    expect(hbJson.server_capabilities).toContain("rpc-v1");
    expect(hbJson.pending_model_list).toEqual({ id: modelActionId });

    // Report model_list result callback
    const modelResultRes = await app.request(
      `/api/daemon/runtimes/${runtimeId}/models/${modelActionId}/result`,
      {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "completed", models: [{ id: "claude-sonnet-4-6" }] }),
      },
    );
    expect(modelResultRes.status).toBe(200);
    expect(actions.get(modelActionId)?.status).toBe("completed");

    // 5. Enqueue a ticket run and claim via POST /api/daemon/tasks/claim
    runs.set("run-42", {
      id: "run-42",
      spaceId: "space-1",
      botId: "bot-1",
      threadId: "thread-1",
      userId: "user-1",
      ticketId: "ticket-1",
      status: "running",
      leaseOwner: "daemon",
      leaseFence: 1,
      deviceId: "mach-1",
      deviceTurnId: "run-42",
      daemonRuntimeId: runtimeId,
      daemonDispatchedAt: null,
      daemonAuthTokenHash: null,
      daemonMcpTokenHash: null,
      daemonCapabilities: [],
      daemonWorkDir: null,
      daemonBranchName: null,
      startedAt: null,
      completedAt: null,
      modelId: null,
      thinkingLevel: null,
    });

    const claimRes = await app.request("/api/daemon/tasks/claim", {
      method: "POST",
      headers: {
        ...authHeader,
        "Content-Type": "application/json",
        "X-Client-Capabilities": "skill-bundles-v1,claim-poll-hints-v1,rpc-v1",
      },
      body: JSON.stringify({
        daemon_id: "daemon-mac-01",
        runtime_ids: [runtimeId],
        max_tasks: 4,
      }),
    });
    expect(claimRes.status).toBe(200);
    const claimJson = await claimRes.json();
    expect(claimJson.tasks).toHaveLength(1);
    const task = claimJson.tasks[0];
    expect(task.id).toBe("run-42");
    expect(task.chat_session_id).toBe("thread-1");
    expect(task.auth_token.startsWith("mat_")).toBe(true);
    expect(task.remote_mcp_daemon_token.startsWith("mdt_")).toBe(true);
    expect(task.prior_session_id).toBe("sess-prev-1");
    expect(task.project_resources).toEqual([
      expect.objectContaining({
        resource_type: "local_directory",
        resource_ref: expect.objectContaining({
          daemon_id: "daemon-mac-01",
          local_path: "/Users/apple/repos/demo",
          label: "Demo Repo",
          execution_mode: "worktree",
        }),
      }),
    ]);
    expect(task.agent.skill_refs).toHaveLength(1);
    expect(task.plugin_hook_tools.length).toBeGreaterThan(0);

    // 6. Resolve skill bundle lazily
    const bundleRes = await app.request(
      `/api/daemon/runtimes/${runtimeId}/tasks/run-42/skill-bundles/resolve`,
      {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({ skills: [task.agent.skill_refs[0]] }),
      },
    );
    expect(bundleRes.status).toBe(200);
    expect((await bundleRes.json()).bundles[0].name).toBe("code-review");

    // 7. Start task (with stale timestamp 409 check, then valid start)
    const staleStart = await app.request("/api/daemon/tasks/run-42/start", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        runtime_id: runtimeId,
        dispatched_at: "2020-01-01T00:00:00.000Z",
        capabilities: ["task-supplement-v1"],
      }),
    });
    expect(staleStart.status).toBe(409);

    const startRes = await app.request("/api/daemon/tasks/run-42/start", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        runtime_id: runtimeId,
        dispatched_at: task.dispatched_at,
        capabilities: ["task-supplement-v1"],
      }),
    });
    expect(startRes.status).toBe(200);
    expect((await startRes.json()).supplement_capability).toBe("task-supplement-v1");

    // 8. Stream messages -> thread.progress
    const msgRes = await app.request("/api/daemon/tasks/run-42/messages", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { seq: 1, type: "thinking", content: "Checking repo..." },
          { seq: 2, type: "tool_use", call_id: "c1", tool: "Bash" },
          { seq: 3, type: "tool_result", call_id: "c1", tool: "Bash", output: "ok" },
          { seq: 4, type: "text", content: "Fixed the bug!" },
        ],
      }),
    });
    expect(msgRes.status).toBe(200);
    expect(appendedEvents.at(-1)?.type).toBe("thread.progress");

    // 9. Claim mid-run steering supplement
    const supRes = await app.request("/api/daemon/tasks/run-42/supplements/claim", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities: ["task-supplement-author-v1"] }),
    });
    expect(supRes.status).toBe(200);
    const supJson = await supRes.json();
    expect(supJson.comment_id).toBe("steer-1");
    expect(supJson.content).toBe("Also add a unit test!");

    // 10. Invoke Plugin Hook tool with per-task mdt_ token
    const hookRes = await app.request("/api/daemon/tasks/run-42/plugin-hooks", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${task.remote_mcp_daemon_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        installation_id: "rakazo-builtin",
        hook_key: "ticket_comment",
        input: { ref: "RAK-42", body: "Done!" },
      }),
    });
    expect(hookRes.status).toBe(200);
    expect((await hookRes.json()).status).toBe("ok");

    // 11. Status check (existing + 404 exact string)
    const statusOk = await app.request("/api/daemon/tasks/run-42/status", { headers: authHeader });
    expect(statusOk.status).toBe(200);
    expect(await statusOk.json()).toEqual({ status: "running" });

    const status404 = await app.request("/api/daemon/tasks/missing-id/status", {
      headers: authHeader,
    });
    expect(status404.status).toBe(404);
    expect((await status404.json()).error).toBe("task not found");

    // 12. Complete task (and verify idempotency on replay)
    const compRes = await app.request("/api/daemon/tasks/run-42/complete", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        output: "Fixed the bug!",
        session_id: "sess-new-2",
        work_dir: "/tmp/wt-42",
        branch_name: "issue/rak-42",
      }),
    });
    expect(compRes.status).toBe(200);

    runs.get("run-42")!.status = "completed";
    const replayRes = await app.request("/api/daemon/tasks/run-42/complete", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ output: "Fixed the bug!" }),
    });
    expect(replayRes.status).toBe(200);

    // 13. GC checks
    const gcBatch = await app.request("/api/daemon/workspaces/space-1/issues/gc-check", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ issue_ids: ["ticket-1", "ticket-missing"] }),
    });
    expect(gcBatch.status).toBe(200);
    const gcJson = await gcBatch.json();
    expect(gcJson.issues[0]).toMatchObject({ id: "ticket-1", found: true, category: "done" });
    expect(gcJson.issues[1]).toEqual({ id: "ticket-missing", found: false });

    const chatGc = await app.request("/api/daemon/chat-sessions/thread-1/gc-check", {
      headers: authHeader,
    });
    expect(chatGc.status).toBe(200);
    expect((await chatGc.json()).status).toBe("active");

    gateway.close();
  });

  it("supports WebSocket /api/daemon/ws heartbeat_ack (rpc-v1), task_available wakeup, and tasks.claim RPC", async () => {
    const { app, gateway, token, runs } = createFixture();
    const authHeader = { Authorization: `Bearer ${token}` };

    const regRes = await app.request("/api/daemon/register", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        workspace_id: "space-1",
        daemon_id: "daemon-mac-01",
        runtimes: [{ name: "Claude Code", type: "claude", version: "2.1.0" }],
      }),
    });
    const runtimeId = (await regRes.json()).runtimes[0].id as string;

    const server = createServer();
    server.on("upgrade", (req, socket, head) => {
      if (!gateway.acceptUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const ws = new DaemonWebSocket(
        `ws://127.0.0.1:${port}/api/daemon/ws?runtime_ids=${runtimeId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Client-Capabilities": "rpc-v1,skill-bundles-v1,claim-poll-hints-v1",
          },
        },
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const received: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const nextMsg = () =>
        new Promise<{ type: string; payload: Record<string, unknown> }>((resolve) => {
          ws.once("message", (raw) => {
            const parsed = JSON.parse(String(raw));
            received.push(parsed);
            resolve(parsed);
          });
        });

      // 1. WS Heartbeat -> heartbeat_ack with rpc-v1
      const hbAckPromise = nextMsg();
      ws.send(
        JSON.stringify({
          type: TEAM_WS_EVENTS.HEARTBEAT,
          payload: { runtime_id: runtimeId, supports_batch_import: true },
        }),
      );
      const hbAck = await hbAckPromise;
      expect(hbAck.type).toBe(TEAM_WS_EVENTS.HEARTBEAT_ACK);
      expect(hbAck.payload.server_capabilities).toContain("rpc-v1");

      // 2. Push task_available wakeup
      runs.set("run-ws-1", {
        id: "run-ws-1",
        spaceId: "space-1",
        botId: "bot-1",
        threadId: "thread-1",
        userId: "user-1",
        ticketId: null,
        status: "running",
        leaseOwner: "daemon",
        leaseFence: 1,
        deviceId: "mach-1",
        deviceTurnId: "run-ws-1",
        daemonRuntimeId: runtimeId,
        daemonDispatchedAt: null,
        daemonAuthTokenHash: null,
        daemonMcpTokenHash: null,
        daemonCapabilities: [],
        daemonWorkDir: null,
        daemonBranchName: null,
        startedAt: null,
        completedAt: null,
        modelId: null,
        thinkingLevel: null,
      });

      const wakeupPromise = nextMsg();
      expect(gateway.wsHub.notifyTaskAvailable(runtimeId, "run-ws-1")).toBe(true);
      const wakeup = await wakeupPromise;
      expect(wakeup.type).toBe(TEAM_WS_EVENTS.TASK_AVAILABLE);
      expect(wakeup.payload).toEqual({ runtime_id: runtimeId, task_id: "run-ws-1" });

      // 3. WS RPC tasks.claim
      const rpcRespPromise = nextMsg();
      ws.send(
        JSON.stringify({
          type: TEAM_WS_EVENTS.RPC_REQUEST,
          payload: {
            request_id: "rpc-1",
            method: "tasks.claim",
            timeout_ms: 5000,
            body: { daemon_id: "daemon-mac-01", runtime_ids: [runtimeId], max_tasks: 2 },
          },
        }),
      );
      const rpcResp = await rpcRespPromise;
      expect(rpcResp.type).toBe(TEAM_WS_EVENTS.RPC_RESPONSE);
      expect(rpcResp.payload.request_id).toBe("rpc-1");
      expect(rpcResp.payload.status).toBe(200);
      const rpcBody = rpcResp.payload.body as { tasks: Array<{ id: string }> };
      expect(rpcBody.tasks).toHaveLength(1);
      expect(rpcBody.tasks[0]?.id).toBe("run-ws-1");

      ws.close();
    } finally {
      gateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
