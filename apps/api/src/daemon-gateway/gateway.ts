import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ArtifactStore, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import type { TicketChangeNotifier } from "@rakazo/adapters";
import { recordTicketWorktreeMetadata } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { normalizeBoardWorkflow } from "@rakazo/contracts";
import type { BoardEvents, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type { DaemonSessionReader } from "../daemon-bot-skills-routes.js";
import type { DaemonModelProxy } from "../daemon-model-proxy.js";
import { completeDaemonTurn } from "../daemon-run-gateway.js";
import {
  type AuthenticatedDaemonPrincipal,
  authenticateDaemonBearer,
  authenticateTaskCallbackBearer,
  issueTeamDaemonToken,
} from "./auth.js";
import { invokeRakazoPluginHook } from "./plugin-hooks.js";
import { buildTeamTaskPayload } from "./task-builder.js";
import {
  buildDaemonToolSteps,
  type DaemonToolRecord,
  extractDaemonToolSummary,
  formatDaemonToolInput,
  formatDaemonToolName,
  formatDaemonToolOutput,
} from "./tool-steps.js";
import {
  TEAM_CAPABILITY_MUSEAPP_CLEANUP_V1,
  TEAM_CAPABILITY_PI_CLEANUP_V1,
  TEAM_CAPABILITY_RPC_V1,
  TEAM_CAPABILITY_TASK_SUPPLEMENT_V1,
  type TeamCancelAckRequest,
  type TeamClaimRequest,
  type TeamClaimResponse,
  type TeamCompleteRequest,
  type TeamDeregisterRequest,
  type TeamFailRequest,
  type TeamHeartbeatAck,
  type TeamHeartbeatRequest,
  type TeamRegisterRequest,
  type TeamRegisterResponse,
  type TeamRepoData,
  type TeamSkillData,
  type TeamStartRequest,
  type TeamStartResponse,
  type TeamTaskMessage,
  type TeamUsageEntry,
} from "./types.js";
import {
  createTeamDaemonWsHub,
  shouldFlushRuntimeLeaseDb,
  type TeamDaemonWsHub,
  type TeamWsClientIdentity,
} from "./ws-hub.js";

const RUNTIME_ONLINE_TTL_MS = 120_000;
const CLAIM_DEFAULT_MAX_TASKS = 8;
const CLAIM_MAX_TASKS_CAP = 32;

interface ActiveTaskState {
  runId: string;
  spaceId: string;
  threadId: string;
  botId: string;
  machineId: string;
  runtimeId: string;
  text: string;
  reasoning: string;
  tools: Map<string, DaemonToolRecord>;
  usage?: { input: number; output: number };
  calledTicketUpdate: boolean;
  calledTicketComment: boolean;
  skillBundles: Map<string, TeamSkillData>;
  revokeModelProxy?: () => void;
  lastSeq: number;
}

export interface TeamDaemonGatewayDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify" | "finalizeRun">;
  artifacts?: ArtifactStore;
  secrets?: SecretStore;
  jobs?: JobPublisher;
  onTicketChange?: TicketChangeNotifier;
  boardEvents?: BoardEvents;
  modelProxy?: DaemonModelProxy;
  apiBaseUrl?: string;
}

export interface TeamDaemonGateway {
  wsHub: TeamDaemonWsHub;
  mount(app: Hono, session: DaemonSessionReader): void;
  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  resolveRuntimeForBot(input: {
    machineId: string;
    spaceId: string;
    agent?: string | null;
    runtimeId?: string | null;
  }): Promise<{ id: string; provider: string; machineId: string } | null>;
  isMachineOnline(machineId: string): Promise<boolean>;
  listMachineRuntimes(machineIds: string[]): Promise<
    Map<
      string,
      Array<{
        id: string;
        command?: string;
        version?: string;
        runtimeId: string;
        online: boolean;
      }>
    >
  >;
  dispatchRun(input: {
    runId: string;
    spaceId: string;
    threadId: string;
    botId: string;
    machineId: string;
    runtimeId: string;
    signal: AbortSignal;
  }): Promise<void>;
  notifySteering(runId: string): Promise<boolean>;
  enqueueRuntimeAction(input: {
    runtimeId: string;
    kind: "model_list" | "local_skills" | "local_skill_import" | "update" | "environment_command";
    requestPayload?: Record<string, unknown>;
    ttlMs?: number;
  }): Promise<{ id: string }>;
  close(): void;
}

function blocksFromActiveTask(task: ActiveTaskState, streaming: boolean): MessageBlock[] {
  const toolRecords: DaemonToolRecord[] = [...task.tools.values()].map((tool) =>
    !streaming && tool.phase === "started" ? { ...tool, phase: "completed" } : tool,
  );
  const steps = buildDaemonToolSteps(toolRecords);
  return [
    ...(streaming && !task.text && task.reasoning.trim()
      ? [
          {
            kind: "progress" as const,
            text: task.reasoning.trim().slice(-240),
            activity: true as const,
          },
        ]
      : []),
    ...(steps.length
      ? [
          {
            kind: "steps" as const,
            steps,
          },
        ]
      : []),
    ...(task.text ? [{ kind: "text" as const, text: task.text }] : []),
  ];
}

function extractMessageText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (
      block &&
      typeof block === "object" &&
      "kind" in block &&
      (block as { kind?: unknown }).kind === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const t = ((block as { text: string }).text || "").trim();
      if (t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function isRuntimeFresh(lastSeenAt: Date | null | undefined, status: string): boolean {
  if (status !== "online" || !lastSeenAt) return false;
  return Date.now() - lastSeenAt.getTime() <= RUNTIME_ONLINE_TTL_MS;
}

function makeEtag(value: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
  return `"${hash}"`;
}

export function createTeamDaemonGateway(deps: TeamDaemonGatewayDeps): TeamDaemonGateway {
  const { prisma, events, artifacts, secrets, jobs, onTicketChange, boardEvents, modelProxy } = deps;
  const logger = getLogger();

  const activeTasks = new Map<string, ActiveTaskState>();
  const completionWaiters = new Map<string, Set<() => void>>();

  const notifyRunFinished = (runId: string) => {
    const waiters = completionWaiters.get(runId);
    if (!waiters) return;
    completionWaiters.delete(runId);
    for (const wake of waiters) wake();
  };

  const cleanupTaskState = (runId: string) => {
    const state = activeTasks.get(runId);
    if (state?.revokeModelProxy) {
      try {
        state.revokeModelProxy();
      } catch {
        // ignore
      }
    }
    activeTasks.delete(runId);
    notifyRunFinished(runId);
  };

  async function loadUserSpaces(userId: string) {
    const memberships = await runAsSystem("list spaces for team daemon user", () =>
      prisma.spaceMember.findMany({
        where: { userId, space: { deletingAt: null } },
        orderBy: { createdAt: "asc" },
        select: { space: { select: { id: true, name: true } } },
      }),
    );
    return memberships.map((m) => ({ id: m.space.id, name: m.space.name }));
  }

  async function loadSpaceRepos(spaceId: string): Promise<{ repos: TeamRepoData[]; version: string }> {
    const board = await runAsSystem("load board project repos for team daemon", () =>
      prisma.board.findUnique({
        where: { spaceId },
        select: { workflowConfig: true },
      }),
    );
    const wf = normalizeBoardWorkflow(board?.workflowConfig);
    const seen = new Set<string>();
    const repos: TeamRepoData[] = [];
    for (const project of wf.projects ?? []) {
      const url = project.repoUrl?.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      repos.push({
        url,
        ...(project.description?.trim() ? { description: project.description.trim() } : {}),
      });
    }
    const version = createHash("sha256").update(JSON.stringify(repos)).digest("hex").slice(0, 16);
    return { repos, version };
  }

  async function popPendingHeartbeatActions(
    runtimeId: string,
    supportsBatchImport: boolean,
  ): Promise<Partial<TeamHeartbeatAck>> {
    const now = new Date();
    const actions = await runAsSystem("pop pending runtime actions for heartbeat", () =>
      prisma.daemonRuntimeAction.findMany({
        where: {
          runtimeId,
          status: "pending",
          expiresAt: { gt: now },
          kind: { in: ["update", "model_list", "local_skills", "local_skill_import"] },
        },
        orderBy: { createdAt: "asc" },
        take: 16,
      }),
    );
    if (!actions.length) return {};

    const out: Partial<TeamHeartbeatAck> = {};
    const dispatchedIds: string[] = [];
    const batchImports: Array<{ id: string; skill_key: string }> = [];

    for (const act of actions) {
      const payload =
        act.requestPayload && typeof act.requestPayload === "object" && !Array.isArray(act.requestPayload)
          ? (act.requestPayload as Record<string, unknown>)
          : {};
      if (act.kind === "update" && !out.pending_update) {
        out.pending_update = {
          id: act.id,
          target_version: typeof payload.target_version === "string" ? payload.target_version : "",
          deferrable: payload.deferrable === true,
        };
        dispatchedIds.push(act.id);
      } else if (act.kind === "model_list" && !out.pending_model_list) {
        out.pending_model_list = { id: act.id };
        dispatchedIds.push(act.id);
      } else if (act.kind === "local_skills" && !out.pending_local_skills) {
        out.pending_local_skills = { id: act.id };
        dispatchedIds.push(act.id);
      } else if (act.kind === "local_skill_import") {
        const skillKey = typeof payload.skill_key === "string" ? payload.skill_key : "";
        if (supportsBatchImport) {
          batchImports.push({ id: act.id, skill_key: skillKey });
          dispatchedIds.push(act.id);
        } else if (!out.pending_local_skill_import) {
          out.pending_local_skill_import = { id: act.id, skill_key: skillKey };
          dispatchedIds.push(act.id);
        }
      }
    }
    if (batchImports.length > 0) {
      out.pending_local_skill_imports = batchImports;
    }

    if (dispatchedIds.length > 0) {
      await runAsSystem("mark heartbeat runtime actions dispatched", () =>
        prisma.daemonRuntimeAction.updateMany({
          where: { id: { in: dispatchedIds }, status: "pending" },
          data: { status: "dispatched" },
        }),
      );
    }
    return out;
  }

  async function processHeartbeat(
    principal: AuthenticatedDaemonPrincipal,
    runtimeId: string,
    req: TeamHeartbeatRequest,
    wsIdentity?: TeamWsClientIdentity,
  ): Promise<{ status: 200; ack: TeamHeartbeatAck } | { status: 404; error: string }> {
    const now = new Date();
    const lease = wsIdentity?.runtimeLeases.get(runtimeId);

    if (wsIdentity && lease && !shouldFlushRuntimeLeaseDb(lease, now.getTime())) {
      const pending = await popPendingHeartbeatActions(runtimeId, Boolean(req.supports_batch_import));
      return {
        status: 200,
        ack: {
          runtime_id: runtimeId,
          status: "ok",
          server_capabilities: [TEAM_CAPABILITY_RPC_V1],
          ...pending,
        },
      };
    }

    const updated = await runAsSystem("update daemon runtime heartbeat", async () => {
      const existing = await prisma.daemonRuntime.findFirst({
        where: { id: runtimeId, userId: principal.userId, machine: { revokedAt: null } },
        select: { id: true, machineId: true },
      });
      if (!existing) return null;
      await prisma.daemonRuntime.update({
        where: { id: existing.id },
        data: { status: "online", lastSeenAt: now, offlineReason: undefined },
      });
      await prisma.daemonMachine.updateMany({
        where: { id: existing.machineId, revokedAt: null },
        data: {
          status: "running",
          connectionId: `team:${existing.machineId}`,
          lastActiveAt: now,
          leaseExpiresAt: new Date(now.getTime() + RUNTIME_ONLINE_TTL_MS),
        },
      });
      return existing;
    });

    if (!updated) {
      return { status: 404, error: "runtime not found" };
    }

    if (lease) {
      lease.status = "online";
      lease.lastDbFlushAt = now.getTime();
    }

    const pending = await popPendingHeartbeatActions(runtimeId, Boolean(req.supports_batch_import));
    return {
      status: 200,
      ack: {
        runtime_id: runtimeId,
        status: "ok",
        server_capabilities: [TEAM_CAPABILITY_RPC_V1],
        ...pending,
      },
    };
  }

  async function processBatchClaim(
    principal: AuthenticatedDaemonPrincipal,
    body: TeamClaimRequest,
    capabilitiesHeader: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; body?: TeamClaimResponse; error?: string }> {
    const requestedRuntimeIds = Array.isArray(body.runtime_ids)
      ? body.runtime_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    if (requestedRuntimeIds.length === 0) {
      return {
        status: 200,
        body: {
          tasks: [],
          claim_poll_hint_supported: capabilitiesHeader.includes("claim-poll-hints-v1"),
          force_rechecked_runtime_ids: [],
        },
      };
    }

    const maxTasks = Math.max(
      1,
      Math.min(
        CLAIM_MAX_TASKS_CAP,
        typeof body.max_tasks === "number" && Number.isFinite(body.max_tasks)
          ? Math.floor(body.max_tasks)
          : CLAIM_DEFAULT_MAX_TASKS,
      ),
    );
    const supportsSkillBundles = capabilitiesHeader.includes("skill-bundles-v1");
    const supportsPollHints = capabilitiesHeader.includes("claim-poll-hints-v1");
    const heldSet = new Set(
      Array.isArray(body.held_task_ids)
        ? body.held_task_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [],
    );

    // Authorize requested runtimes for this daemon principal.
    const runtimes = await runAsSystem("authorize runtimes for team batch claim", () =>
      prisma.daemonRuntime.findMany({
        where: {
          id: { in: requestedRuntimeIds },
          userId: principal.userId,
          machine: { revokedAt: null },
        },
        select: {
          id: true,
          spaceId: true,
          provider: true,
          machineId: true,
          machine: {
            select: {
              id: true,
              daemonId: true,
              kind: true,
              sandboxProvider: true,
              defaultCwd: true,
            },
          },
        },
      }),
    );
    if (runtimes.length === 0) {
      return {
        status: 200,
        body: {
          tasks: [],
          claim_poll_hint_supported: supportsPollHints,
          force_rechecked_runtime_ids: [],
        },
      };
    }

    const runtimeById = new Map(runtimes.map((r) => [r.id, r]));
    const allowedRuntimeIds = [...runtimeById.keys()];

    if (signal?.aborted) {
      return { status: 408, error: "claim timed out before commit" };
    }

    // Atomically claim undispatched running runs bound to these runtimes (FOR UPDATE SKIP LOCKED).
    // Also recover stale dispatched-but-not-started runs if absent from held_task_ids (after 30s).
    const now = new Date();
    const staleDispatchCutoff = new Date(now.getTime() - 30_000);
    const claimedRuns = await runAsSystem("atomically claim runs for team daemon", () =>
      prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            spaceId: string;
            botId: string;
            threadId: string;
            userId: string;
            leaseOwner: string | null;
            leaseFence: number;
            daemonRuntimeId: string;
          }>
        >`
          SELECT r.id, r."spaceId", r."botId", r."threadId", r."userId",
                 r."leaseOwner", r."leaseFence", r."daemonRuntimeId"
          FROM runs r
          WHERE r."daemonRuntimeId" = ANY(${allowedRuntimeIds}::text[])
            AND r.status = 'running'
            AND (
              r."daemonDispatchedAt" IS NULL
              OR (
                r."daemonDispatchedAt" <= ${staleDispatchCutoff}
                AND r."startedAt" IS NULL
              )
            )
          ORDER BY r."createdAt" ASC, r.id ASC
          FOR UPDATE OF r SKIP LOCKED
          LIMIT ${maxTasks}
        `;
        const picked = rows.filter((r) => !heldSet.has(r.id));
        if (picked.length === 0) return [];
        const pickedIds = picked.map((r) => r.id);
        await tx.run.updateMany({
          where: { id: { in: pickedIds } },
          data: { daemonDispatchedAt: now },
        });
        return picked;
      }),
    );

    if (signal?.aborted) {
      // Roll back dispatch stamp if WS RPC timed out right after commit so next poll reclaims cleanly.
      if (claimedRuns.length > 0) {
        await runAsSystem("rollback timed-out team claim", () =>
          prisma.run.updateMany({
            where: {
              id: { in: claimedRuns.map((r) => r.id) },
              daemonDispatchedAt: now,
              startedAt: null,
            },
            data: { daemonDispatchedAt: null },
          }),
        );
      }
      return { status: 408, error: "claim timed out" };
    }

    const tasks = [];
    for (const run of claimedRuns) {
      const rt = runtimeById.get(run.daemonRuntimeId);
      if (!rt) continue;
      try {
        const built = await buildTeamTaskPayload(
          {
            prisma,
            artifacts,
            secrets,
            modelProxy,
            apiBaseUrl: deps.apiBaseUrl,
          },
          {
            runId: run.id,
            spaceId: run.spaceId,
            botId: run.botId,
            threadId: run.threadId,
            userId: run.userId,
            leaseOwner: run.leaseOwner || "daemon",
            leaseFence: run.leaseFence,
            runtimeId: rt.id,
            provider: rt.provider,
            dispatchedAt: now,
            machine: rt.machine,
            supportsSkillBundles,
          },
        );
        await runAsSystem("persist claimed team task token hashes", () =>
          prisma.run.update({
            where: { id: run.id },
            data: {
              deviceId: rt.machineId,
              deviceTurnId: run.id,
              daemonAuthTokenHash: built.authTokenHash,
              daemonMcpTokenHash: built.mcpTokenHash,
            },
          }),
        );
        activeTasks.set(run.id, {
          runId: run.id,
          spaceId: run.spaceId,
          threadId: run.threadId,
          botId: run.botId,
          machineId: rt.machineId,
          runtimeId: rt.id,
          text: "",
          reasoning: "",
          tools: new Map(),
          calledTicketUpdate: false,
          calledTicketComment: false,
          skillBundles: built.skillBundles,
          revokeModelProxy: built.revokeModelProxy,
          lastSeq: -1,
        });
        tasks.push(built.task);
      } catch (err) {
        logger.error("failed to build team task payload for claimed run", {
          runId: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
        await runAsSystem("release failed claim build", () =>
          prisma.run.updateMany({
            where: { id: run.id, daemonDispatchedAt: now },
            data: { daemonDispatchedAt: null },
          }),
        );
      }
    }

    const forceRechecked = Array.isArray(body.force_recheck_runtime_ids)
      ? body.force_recheck_runtime_ids.filter((id) => runtimeById.has(id))
      : [];

    return {
      status: 200,
      body: {
        tasks,
        claim_poll_hint_supported: supportsPollHints,
        force_rechecked_runtime_ids: forceRechecked,
      },
    };
  }

  const wsHub = createTeamDaemonWsHub({
    prisma,
    onHeartbeat: async (identity, runtimeId, req) => {
      const res = await processHeartbeat(identity.principal, runtimeId, req, identity);
      if (res.status === 404) {
        return {
          runtime_id: runtimeId,
          status: "runtime_gone",
          runtime_gone: true,
        };
      }
      return res.ack;
    },
    onRpc: async (identity, method, body, signal) => {
      if (method === "tasks.claim") {
        const reqBody =
          body && typeof body === "object" && !Array.isArray(body)
            ? (body as TeamClaimRequest)
            : { runtime_ids: identity.runtimeIds };
        return processBatchClaim(identity.principal, reqBody, identity.capabilities, signal);
      }
      return { status: 404, error: `unknown rpc method "${method}"` };
    },
  });

  async function requireDaemon(authorization: string | undefined) {
    return authenticateDaemonBearer(prisma, authorization);
  }

  async function ensureActiveTaskState(runId: string): Promise<ActiveTaskState | null> {
    const existing = activeTasks.get(runId);
    if (existing) return existing;
    const run = await runAsSystem("hydrate team daemon task state from DB", () =>
      prisma.run.findUnique({
        where: { id: runId },
        select: {
          id: true,
          spaceId: true,
          threadId: true,
          botId: true,
          deviceId: true,
          daemonRuntimeId: true,
          status: true,
        },
      }),
    );
    if (!run || !run.deviceId) return null;
    const hydrated: ActiveTaskState = {
      runId: run.id,
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      machineId: run.deviceId,
      runtimeId: run.daemonRuntimeId ?? "",
      text: "",
      reasoning: "",
      tools: new Map(),
      calledTicketUpdate: false,
      calledTicketComment: false,
      skillBundles: new Map(),
      lastSeq: -1,
    };
    if (run.status === "running") {
      activeTasks.set(run.id, hydrated);
    }
    return hydrated;
  }

  async function upsertSessionCursor(input: {
    botId: string;
    threadId: string;
    runtimeId: string;
    sessionId?: string | null;
    workDir?: string | null;
    durableWorkDir?: string | null;
    branchName?: string | null;
    retireSession?: boolean;
  }) {
    if (!input.runtimeId) return;
    await runAsSystem("upsert daemon session cursor", async () => {
      if (input.retireSession) {
        await prisma.daemonSessionCursor.deleteMany({
          where: {
            botId: input.botId,
            threadId: input.threadId,
            runtimeId: input.runtimeId,
          },
        });
        return;
      }
      const patch: Record<string, unknown> = {};
      if (input.sessionId) patch.sessionId = input.sessionId;
      if (input.workDir) patch.workDir = input.workDir;
      if (input.durableWorkDir) patch.durableWorkDir = input.durableWorkDir;
      if (input.branchName) patch.branchName = input.branchName;
      if (Object.keys(patch).length === 0) return;

      await prisma.daemonSessionCursor.upsert({
        where: {
          botId_threadId_runtimeId: {
            botId: input.botId,
            threadId: input.threadId,
            runtimeId: input.runtimeId,
          },
        },
        create: {
          botId: input.botId,
          threadId: input.threadId,
          runtimeId: input.runtimeId,
          sessionId: input.sessionId ?? null,
          workDir: input.workDir ?? null,
          durableWorkDir: input.durableWorkDir ?? null,
          branchName: input.branchName ?? null,
        },
        update: patch,
      });
    });
  }

  return {
    wsHub,

    acceptUpgrade(req, socket, head) {
      return wsHub.handleUpgrade(req, socket, head);
    },

    async resolveRuntimeForBot(input) {
      const rows = await runAsSystem("resolve online team daemon runtime for bot", () =>
        prisma.daemonRuntime.findMany({
          where: {
            machineId: input.machineId,
            spaceId: input.spaceId,
            machine: { revokedAt: null },
            ...(input.runtimeId ? { id: input.runtimeId } : {}),
            ...(input.agent && !input.runtimeId ? { provider: input.agent } : {}),
          },
          orderBy: [{ lastSeenAt: "desc" }, { updatedAt: "desc" }],
          select: { id: true, provider: true, machineId: true, status: true, lastSeenAt: true },
        }),
      );
      const preferred =
        rows.find((r) => wsHub.isRuntimeConnected(r.id)) ??
        rows.find((r) => isRuntimeFresh(r.lastSeenAt, r.status)) ??
        rows[0];
      if (!preferred) return null;
      return { id: preferred.id, provider: preferred.provider, machineId: preferred.machineId };
    },

    async isMachineOnline(machineId) {
      if (wsHub.isMachineConnected(machineId)) return true;
      const rt = await runAsSystem("check fresh team daemon runtime", () =>
        prisma.daemonRuntime.findFirst({
          where: {
            machineId,
            status: "online",
            lastSeenAt: { gt: new Date(Date.now() - RUNTIME_ONLINE_TTL_MS) },
            machine: { revokedAt: null },
          },
          select: { id: true },
        }),
      );
      return Boolean(rt);
    },

    async listMachineRuntimes(machineIds) {
      const result = new Map<
        string,
        Array<{ id: string; command?: string; version?: string; runtimeId: string; online: boolean }>
      >();
      if (machineIds.length === 0) return result;
      const rows = await runAsSystem("list team daemon runtimes for machines", () =>
        prisma.daemonRuntime.findMany({
          where: { machineId: { in: machineIds } },
          orderBy: [{ lastSeenAt: "desc" }, { provider: "asc" }],
          select: {
            id: true,
            machineId: true,
            provider: true,
            name: true,
            version: true,
            status: true,
            lastSeenAt: true,
          },
        }),
      );
      const seenPerMachine = new Map<string, Set<string>>();
      for (const row of rows) {
        let seen = seenPerMachine.get(row.machineId);
        if (!seen) {
          seen = new Set();
          seenPerMachine.set(row.machineId, seen);
        }
        if (seen.has(row.provider)) continue;
        seen.add(row.provider);
        const list = result.get(row.machineId) ?? [];
        list.push({
          id: row.provider,
          ...(row.version ? { version: row.version } : {}),
          runtimeId: row.id,
          online: wsHub.isRuntimeConnected(row.id) || isRuntimeFresh(row.lastSeenAt, row.status),
        });
        result.set(row.machineId, list);
      }
      return result;
    },

    async dispatchRun(input) {
      await runAsSystem("bind run to team daemon runtime", () =>
        prisma.run.update({
          where: { id: input.runId },
          data: {
            deviceId: input.machineId,
            deviceTurnId: input.runId,
            daemonRuntimeId: input.runtimeId,
            daemonDispatchedAt: null,
          },
        }),
      );
      await events.append({
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "run.started",
        runId: input.runId,
        payload: {},
      });

      // Instant WS wakeup (<5ms) while HTTP claim poller remains the durable safety net.
      wsHub.notifyTaskAvailable(input.runtimeId, input.runId);

      // Wait reactively for completion (woken immediately by /complete, /fail, or /cancel-ack)
      // with a 5s DB safety check in case another replica finalized the run.
      await new Promise<void>((resolve) => {
        let settled = false;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (pollTimer) clearInterval(pollTimer);
          input.signal.removeEventListener("abort", done);
          const set = completionWaiters.get(input.runId);
          if (set) {
            set.delete(done);
            if (set.size === 0) completionWaiters.delete(input.runId);
          }
          resolve();
        };

        if (input.signal.aborted) {
          done();
          return;
        }
        let set = completionWaiters.get(input.runId);
        if (!set) {
          set = new Set();
          completionWaiters.set(input.runId, set);
        }
        set.add(done);
        input.signal.addEventListener("abort", done, { once: true });

        pollTimer = setInterval(() => {
          void runAsSystem("poll team daemon run status", () =>
            prisma.run.findUnique({ where: { id: input.runId }, select: { status: true } }),
          )
            .then((row) => {
              if (!row || row.status !== "running") done();
            })
            .catch(() => undefined);
        }, 5_000);
        pollTimer.unref?.();
      });
    },

    async notifySteering(runId) {
      const state = activeTasks.get(runId);
      if (state?.runtimeId) {
        return wsHub.notifyTaskSupplementAvailable(state.runtimeId, runId);
      }
      const run = await runAsSystem("lookup runtimeId for steering wakeup", () =>
        prisma.run.findUnique({
          where: { id: runId },
          select: { daemonRuntimeId: true, status: true },
        }),
      );
      if (!run?.daemonRuntimeId || run.status !== "running") return false;
      return wsHub.notifyTaskSupplementAvailable(run.daemonRuntimeId, runId);
    },

    async enqueueRuntimeAction(input) {
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + (input.ttlMs ?? 120_000));
      await runAsSystem("enqueue team daemon runtime action", () =>
        prisma.daemonRuntimeAction.create({
          data: {
            id,
            runtimeId: input.runtimeId,
            kind: input.kind,
            status: "pending",
            requestPayload: (input.requestPayload ?? {}) as Prisma.InputJsonValue,
            expiresAt,
          },
        }),
      );
      wsHub.notifyPendingWork(input.runtimeId, input.kind);
      return { id };
    },

    close() {
      for (const runId of [...activeTasks.keys()]) {
        cleanupTaskState(runId);
      }
      wsHub.close();
    },

    mount(app, session) {
      // ---------------------------------------------------------------------
      // 1. CLI Auth & Workspace Discovery
      // ---------------------------------------------------------------------
      app.get("/api/me", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (principal) {
          return c.json({
            id: principal.userId,
            name: principal.userName || principal.name,
            email: principal.userEmail || "",
          });
        }
        const userSession = await session(c.req.raw);
        if (!userSession) return c.json({ error: "unauthorized" }, 401);
        const user = await runAsSystem("load user for /api/me", () =>
          prisma.user.findUnique({
            where: { id: userSession.userId },
            select: { id: true, name: true, email: true },
          }),
        );
        if (!user) return c.json({ error: "unauthorized" }, 401);
        return c.json(user);
      });

      app.post("/api/tokens", async (c) => {
        const userSession = await session(c.req.raw);
        const principal = userSession ? null : await requireDaemon(c.req.header("authorization"));
        const userId = userSession?.userId ?? principal?.userId;
        if (!userId) return c.json({ error: "unauthorized" }, 401);
        const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
        const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim() : "CLI";
        const issued = await issueTeamDaemonToken(prisma, { userId, name });
        return c.json({
          id: issued.id,
          token: issued.token,
          name: issued.name,
          expires_at: new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString(),
        });
      });

      app.post("/api/tokens/current/renew", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        return c.json({
          expires_at: new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString(),
          renewed: true,
        });
      });

      const handleWorkspaces = async (c: Context) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const spaces = await loadUserSpaces(principal.userId);
        const etag = makeEtag(spaces);
        if (c.req.header("if-none-match") === etag) {
          return c.body(null, 304, { ETag: etag });
        }
        c.header("ETag", etag);
        return c.json(spaces);
      };

      app.get("/api/daemon/workspaces", handleWorkspaces);
      app.get("/api/workspaces", handleWorkspaces);

      // ---------------------------------------------------------------------
      // 2. Runtime Registration, Deregistration, Profiles, Repos & Heartbeat
      // ---------------------------------------------------------------------
      app.get("/api/daemon/workspaces/:workspaceId/runtime-profiles", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const workspaceId = c.req.param("workspaceId");
        return c.json({ workspace_id: workspaceId, runtime_profiles: [] });
      });

      app.get("/api/daemon/workspaces/:workspaceId/repos", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const workspaceId = c.req.param("workspaceId");
        const member = await runAsSystem("verify space membership for daemon repos", () =>
          prisma.spaceMember.findFirst({
            where: { userId: principal.userId, spaceId: workspaceId },
            select: { id: true },
          }),
        );
        if (!member) return c.json({ error: "workspace not found" }, 404);
        const { repos, version } = await loadSpaceRepos(workspaceId);
        return c.json({ workspace_id: workspaceId, repos, repos_version: version });
      });

      app.post("/api/daemon/register", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const body = (await c.req.json().catch(() => null)) as TeamRegisterRequest | null;
        if (!body?.workspace_id || !body?.daemon_id) {
          return c.json({ error: "workspace_id and daemon_id are required" }, 400);
        }

        const member = await runAsSystem("verify workspace membership for daemon register", () =>
          prisma.spaceMember.findFirst({
            where: { userId: principal.userId, spaceId: body.workspace_id },
            select: { id: true },
          }),
        );
        if (!member) return c.json({ error: "workspace not found" }, 404);

        const now = new Date();
        await runAsSystem("update machine metadata on team daemon register", () =>
          prisma.daemonMachine.update({
            where: { id: principal.machineId },
            data: {
              daemonId: body.daemon_id,
              ...(body.device_name?.trim()
                ? { deviceName: body.device_name.trim(), name: body.device_name.trim() }
                : {}),
              ...(body.cli_version ? { cliVersion: body.cli_version } : {}),
              ...(body.launched_by ? { launchedBy: body.launched_by } : {}),
              status: "running",
              connectionId: `team:${body.daemon_id || principal.machineId}`,
              lastActiveAt: now,
              leaseExpiresAt: new Date(now.getTime() + RUNTIME_ONLINE_TTL_MS),
            },
          }),
        );

        const runtimeInputs = Array.isArray(body.runtimes) ? body.runtimes : [];
        const registered: TeamRegisterResponse["runtimes"] = [];

        for (const rt of runtimeInputs) {
          const provider = (rt.type || "").trim();
          if (!provider) continue;
          const profileId = rt.profile_id?.trim() || null;
          const row = await runAsSystem("upsert daemon runtime on register", async () => {
            const existing = await prisma.daemonRuntime.findFirst({
              where: {
                machineId: principal.machineId,
                spaceId: body.workspace_id,
                provider,
                profileId,
              },
              select: { id: true },
            });
            if (existing) {
              return prisma.daemonRuntime.update({
                where: { id: existing.id },
                data: {
                  name: rt.name?.trim() || provider,
                  version: rt.version?.trim() || null,
                  runtimeMode: rt.runtime_mode?.trim() || null,
                  status: rt.status === "offline" ? "offline" : "online",
                  offlineReason: undefined,
                  lastSeenAt: now,
                },
              });
            }
            return prisma.daemonRuntime.create({
              data: {
                id: randomUUID(),
                machineId: principal.machineId,
                spaceId: body.workspace_id,
                userId: principal.userId,
                provider,
                name: rt.name?.trim() || provider,
                version: rt.version?.trim() || null,
                profileId,
                runtimeMode: rt.runtime_mode?.trim() || null,
                status: rt.status === "offline" ? "offline" : "online",
                lastSeenAt: now,
              },
            });
          });
          registered.push({
            id: row.id,
            name: row.name,
            provider: row.provider,
            status: row.status,
            ...(row.profileId ? { profile_id: row.profileId } : {}),
          });
        }

        const { repos, version } = await loadSpaceRepos(body.workspace_id);
        const resp: TeamRegisterResponse = {
          runtimes: registered,
          repos,
          repos_version: version,
        };
        return c.json(resp);
      });

      app.post("/api/daemon/deregister", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const body = (await c.req.json().catch(() => null)) as TeamDeregisterRequest | null;
        const ids = Array.isArray(body?.runtime_ids)
          ? body.runtime_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        if (ids.length > 0) {
          await runAsSystem("deregister daemon runtimes", async () => {
            for (const rid of ids) {
              const reason = body?.offline_reasons?.[rid];
              await prisma.daemonRuntime.updateMany({
                where: { id: rid, userId: principal.userId },
                data: {
                  status: "offline",
                  ...(reason ? { offlineReason: reason as Prisma.InputJsonValue } : {}),
                },
              });
            }
            const remainingOnline = await prisma.daemonRuntime.count({
              where: { machineId: principal.machineId, status: "online" },
            });
            if (remainingOnline === 0) {
              await prisma.daemonMachine.updateMany({
                where: { id: principal.machineId },
                data: { connectionId: null, leaseExpiresAt: null },
              });
            }
          });
        }
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/runtimes/:runtimeId/recover-orphans", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const runtimeId = c.req.param("runtimeId");
        await runAsSystem("recover orphan dispatched runs for daemon runtime", () =>
          prisma.run.updateMany({
            where: {
              daemonRuntimeId: runtimeId,
              userId: principal.userId,
              status: "running",
              startedAt: null,
              daemonDispatchedAt: { not: null },
            },
            data: { daemonDispatchedAt: null },
          }),
        );
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/heartbeat", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const body = (await c.req.json().catch(() => null)) as TeamHeartbeatRequest | null;
        if (!body?.runtime_id) return c.json({ error: "runtime_id is required" }, 400);
        const res = await processHeartbeat(principal, body.runtime_id, body);
        if (res.status === 404) {
          return c.json({ error: "runtime not found" }, 404);
        }
        return c.json(res.ack);
      });

      // ---------------------------------------------------------------------
      // 3. Task Claiming, Skill Bundles & Preparation
      // ---------------------------------------------------------------------
      const handleBatchClaimHttp = async (c: Context) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const body = (await c.req.json().catch(() => null)) as TeamClaimRequest | null;
        const caps = c.req.header("x-client-capabilities") ?? "";
        const res = await processBatchClaim(
          principal,
          body ?? { runtime_ids: [] },
          caps,
          c.req.raw.signal,
        );
        if (res.status !== 200) {
          return c.json({ error: res.error ?? "claim failed" }, res.status as 400 | 408 | 500);
        }
        return c.json(res.body);
      };

      app.post("/api/daemon/tasks/claim", handleBatchClaimHttp);
      app.post("/api/daemon/claim", handleBatchClaimHttp);

      app.post("/api/daemon/runtimes/:runtimeId/tasks/claim", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const runtimeId = c.req.param("runtimeId");
        const caps = c.req.header("x-client-capabilities") ?? "";
        const res = await processBatchClaim(
          principal,
          { runtime_ids: [runtimeId], max_tasks: 1 },
          caps,
          c.req.raw.signal,
        );
        if (res.status !== 200) {
          return c.json({ error: res.error ?? "claim failed" }, res.status as 400 | 408 | 500);
        }
        return c.json({ task: res.body?.tasks[0] ?? null });
      });

      app.post("/api/daemon/runtimes/:runtimeId/tasks/:taskId/skill-bundles/resolve", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => null)) as {
          skills?: Array<{ id?: string; name?: string }>;
        } | null;
        const state = activeTasks.get(taskId);
        const requested = Array.isArray(body?.skills) ? body.skills : [];
        const bundles: TeamSkillData[] = [];
        for (const ref of requested) {
          const found =
            (ref.id ? state?.skillBundles.get(ref.id) : undefined) ??
            (ref.name
              ? [...(state?.skillBundles.values() ?? [])].find((b) => b.name === ref.name)
              : undefined);
          if (found) bundles.push(found);
        }
        if (bundles.length === 0 && requested.length > 0) {
          return c.json({ error: "skill bundle not found" }, 404);
        }
        return c.json({ bundles });
      });

      app.post("/api/daemon/runtimes/:runtimeId/tasks/:taskId/prepare-lease", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        await runAsSystem("extend daemon task prepare lease", () =>
          prisma.run.updateMany({
            where: { id: taskId, status: "running" },
            data: { leaseExpiresAt: new Date(Date.now() + 60_000) },
          }),
        );
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/wait-local-directory", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => null)) as { reason?: string } | null;
        const state = await ensureActiveTaskState(taskId);
        if (state && body?.reason) {
          await events.append({
            spaceId: state.spaceId,
            threadId: state.threadId,
            botId: state.botId,
            runId: state.runId,
            type: "thread.progress",
            payload: {
              blocks: [{ kind: "progress", text: body.reason, activity: true }],
              streaming: true,
            },
          });
        }
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/start", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => null)) as TeamStartRequest | null;

        const run = await runAsSystem("load run for team daemon start", () =>
          prisma.run.findFirst({
            where: { id: taskId, userId: principal.userId },
            select: {
              id: true,
              status: true,
              daemonRuntimeId: true,
              daemonDispatchedAt: true,
              startedAt: true,
            },
          }),
        );
        if (!run) return c.json({ error: "task not found" }, 404);
        if (run.status !== "running") {
          return c.json({ error: "task is no longer active" }, 409);
        }
        if (body?.runtime_id && run.daemonRuntimeId && body.runtime_id !== run.daemonRuntimeId) {
          return c.json({ error: "task claimed by another runtime" }, 409);
        }
        if (body?.dispatched_at && run.daemonDispatchedAt) {
          const reqMs = Date.parse(body.dispatched_at);
          const curMs = run.daemonDispatchedAt.getTime();
          if (Number.isFinite(reqMs) && Math.abs(reqMs - curMs) > 5_000) {
            return c.json({ error: "stale dispatch claim" }, 409);
          }
        }

        const offered = Array.isArray(body?.capabilities) ? body.capabilities : [];
        const supplementCap = offered.includes(TEAM_CAPABILITY_TASK_SUPPLEMENT_V1)
          ? TEAM_CAPABILITY_TASK_SUPPLEMENT_V1
          : undefined;
        const processCleanupCap = offered.includes(TEAM_CAPABILITY_MUSEAPP_CLEANUP_V1)
          ? TEAM_CAPABILITY_MUSEAPP_CLEANUP_V1
          : offered.includes(TEAM_CAPABILITY_PI_CLEANUP_V1)
            ? TEAM_CAPABILITY_PI_CLEANUP_V1
            : undefined;

        await runAsSystem("mark team daemon run started", () =>
          prisma.run.update({
            where: { id: run.id },
            data: {
              startedAt: run.startedAt ?? new Date(),
              daemonCapabilities: offered,
            },
          }),
        );

        const resp: TeamStartResponse = {
          status: "ok",
          ...(supplementCap ? { supplement_capability: supplementCap } : {}),
          ...(processCleanupCap ? { process_cleanup_capability: processCleanupCap } : {}),
        };
        return c.json(resp);
      });

      // ---------------------------------------------------------------------
      // 4. Streaming Messages, Progress, Session Pin, Status, Usage, Supplements
      // ---------------------------------------------------------------------
      app.post("/api/daemon/tasks/:taskId/progress", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/context-receipt", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/messages", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => null)) as {
          messages?: TeamTaskMessage[];
        } | null;
        const messages = Array.isArray(body?.messages) ? body.messages : [];
        if (messages.length === 0) return c.json({ status: "ok" });

        const state = await ensureActiveTaskState(taskId);
        if (!state) return c.json({ status: "ok" });

        let changed = false;
        for (const msg of messages) {
          if (typeof msg.seq === "number" && msg.seq <= state.lastSeq) continue;
          if (typeof msg.seq === "number") state.lastSeq = msg.seq;

          if (msg.type === "text" && typeof msg.content === "string" && msg.content) {
            state.text += msg.content;
            changed = true;
          } else if (msg.type === "thinking" && typeof msg.content === "string" && msg.content) {
            state.reasoning = (state.reasoning + msg.content).slice(-1000);
            changed = true;
          } else if (msg.type === "tool_use") {
            const key = msg.call_id || `tool-${msg.seq}`;
            const rawTool = msg.tool || "tool";
            const summary = extractDaemonToolSummary(rawTool, msg.input);
            const inputPreview = formatDaemonToolInput(rawTool, msg.input);
            state.tools.set(key, {
              rawTool,
              label: formatDaemonToolName(rawTool),
              phase: "started",
              ...(summary ? { summary } : {}),
              ...(inputPreview ? { input: inputPreview } : {}),
            });
            changed = true;
          } else if (msg.type === "tool_result") {
            const key = msg.call_id || `tool-${msg.seq}`;
            const prior = state.tools.get(key);
            const rawTool = prior?.rawTool || msg.tool || "tool";
            const failed =
              typeof msg.output === "string" &&
              (msg.output.startsWith("Error:") ||
                msg.output.startsWith("Tool error:") ||
                msg.output.startsWith("Command failed"));
            const outputPreview = formatDaemonToolOutput(msg.output, Boolean(msg.output_truncated));
            state.tools.set(key, {
              rawTool,
              label: prior?.label || formatDaemonToolName(rawTool),
              phase: "completed",
              ok: !failed,
              ...(prior?.summary ? { summary: prior.summary } : {}),
              ...(prior?.input ? { input: prior.input } : {}),
              ...(outputPreview ? { output: outputPreview } : {}),
            });
            changed = true;
          }
        }

        if (changed) {
          await events.append({
            spaceId: state.spaceId,
            threadId: state.threadId,
            botId: state.botId,
            runId: state.runId,
            type: "thread.progress",
            payload: {
              blocks: blocksFromActiveTask(state, true),
              streaming: true,
            },
          });
        }
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/session", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => null)) as {
          session_id?: string;
          work_dir?: string;
        } | null;
        const state = await ensureActiveTaskState(taskId);
        if (state && (body?.session_id || body?.work_dir)) {
          await upsertSessionCursor({
            botId: state.botId,
            threadId: state.threadId,
            runtimeId: state.runtimeId,
            sessionId: body.session_id,
            workDir: body.work_dir,
          });
          if (body.work_dir) {
            await runAsSystem("pin daemon workDir on run", () =>
              prisma.run.updateMany({
                where: { id: taskId },
                data: { daemonWorkDir: body.work_dir },
              }),
            );
          }
        }
        return c.json({ status: "ok" });
      });

      app.get("/api/daemon/tasks/:taskId/status", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const run = await runAsSystem("read team daemon task status", () =>
          prisma.run.findFirst({
            where: { id: taskId, userId: principal.userId },
            select: { status: true },
          }),
        );
        if (!run) {
          // Exact 404 body string expected by `isTaskNotFoundError` in team daemon!
          return c.json({ error: "task not found" }, 404);
        }
        return c.json({ status: run.status });
      });

      app.post("/api/daemon/tasks/:taskId/usage", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => null)) as {
          usage?: TeamUsageEntry[];
        } | null;
        const entries = Array.isArray(body?.usage) ? body.usage : [];
        let inputTotal = 0;
        let outputTotal = 0;
        for (const u of entries) {
          inputTotal +=
            (Number(u.input_tokens) || 0) +
            (Number(u.cache_read_tokens) || 0) +
            (Number(u.cache_write_tokens) || 0);
          outputTotal += Number(u.output_tokens) || 0;
        }
        const state = activeTasks.get(taskId);
        if (state && (inputTotal > 0 || outputTotal > 0)) {
          state.usage = {
            input: Math.max(state.usage?.input ?? 0, Math.round(inputTotal)),
            output: Math.max(state.usage?.output ?? 0, Math.round(outputTotal)),
          };
        }
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/rate-limits", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/supplements/claim", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const run = await runAsSystem("load run for supplement claim", () =>
          prisma.run.findFirst({
            where: { id: taskId, userId: principal.userId, status: "running" },
            select: { id: true, botId: true, threadId: true },
          }),
        );
        if (!run) return c.json({});

        const steering = await runAsSystem("claim pending steering supplement", async () => {
          const found = await prisma.steeringMessage.findFirst({
            where: {
              botId: run.botId,
              claimedAt: null,
              OR: [{ runId: run.id }, { runId: null }],
              message: { threadId: run.threadId },
            },
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              message: {
                select: {
                  role: true,
                  blocks: true,
                  authorUserId: true,
                  botId: true,
                },
              },
            },
          });
          if (!found) return null;
          const claimed = await prisma.steeringMessage.updateMany({
            where: { id: found.id, claimedAt: null },
            data: { claimedAt: new Date(), runId: run.id },
          });
          if (claimed.count !== 1) return null;
          return found;
        });

        if (!steering) return c.json({});
        const content = extractMessageText(steering.message.blocks);
        if (!content) return c.json({});
        const isBot = steering.message.role === "bot";
        let authorName = isBot ? "Bot" : "User";
        if (isBot && steering.message.botId) {
          const b = await runAsSystem("load steering bot name", () =>
            prisma.bot.findUnique({ where: { id: steering.message.botId! }, select: { name: true } }),
          );
          if (b?.name) authorName = b.name;
        } else if (!isBot && steering.message.authorUserId) {
          const u = await runAsSystem("load steering user name", () =>
            prisma.user.findUnique({
              where: { id: steering.message.authorUserId! },
              select: { name: true },
            }),
          );
          if (u?.name) authorName = u.name;
        }
        return c.json({
          comment_id: steering.id,
          author_type: isBot ? "agent" : "member",
          author_name: authorName,
          content,
        });
      });

      app.post("/api/daemon/tasks/:taskId/supplements/:commentId/ack", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const commentId = c.req.param("commentId");
        const body = (await c.req.json().catch(() => null)) as {
          delivered?: boolean;
          error?: string;
        } | null;
        // If delivery failed before the turn ended (e.g. turn_not_started), unclaim so next poll retries.
        if (body && body.delivered === false && body.error === "turn_not_started") {
          await runAsSystem("requeue undelivered steering supplement", () =>
            prisma.steeringMessage.updateMany({
              where: { id: commentId },
              data: { claimedAt: null },
            }),
          );
        }
        return c.json({ status: "ok" });
      });

      // ---------------------------------------------------------------------
      // 5. Terminal Callbacks (Idempotent Complete / Fail / Cancel-Ack)
      // ---------------------------------------------------------------------
      app.post("/api/daemon/tasks/:taskId/complete", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => ({}))) as TeamCompleteRequest;

        const run = await runAsSystem("load run for team daemon complete", () =>
          prisma.run.findFirst({
            where: { id: taskId, userId: principal.userId },
            select: {
              id: true,
              status: true,
              spaceId: true,
              botId: true,
              threadId: true,
              ticketId: true,
              deviceId: true,
              daemonRuntimeId: true,
            },
          }),
        );
        if (!run) return c.json({ error: "task not found" }, 404);

        const state = activeTasks.get(taskId);
        const machineId = run.deviceId || principal.machineId;
        const runtimeId = run.daemonRuntimeId || state?.runtimeId || "";

        if (body.session_rollout_missing && !body.session_id) {
          await upsertSessionCursor({
            botId: run.botId,
            threadId: run.threadId,
            runtimeId,
            retireSession: true,
          });
        } else if (body.session_id || body.work_dir || body.durable_work_dir || body.branch_name) {
          await upsertSessionCursor({
            botId: run.botId,
            threadId: run.threadId,
            runtimeId,
            sessionId: body.session_id,
            workDir: body.work_dir,
            durableWorkDir: body.durable_work_dir,
            branchName: body.branch_name,
          });
        }

        if (body.branch_name || body.durable_work_dir || body.work_dir) {
          await runAsSystem("persist worktree info on run & ticket", async () => {
            await prisma.run.update({
              where: { id: run.id },
              data: {
                ...(body.branch_name ? { daemonBranchName: body.branch_name } : {}),
                ...(body.durable_work_dir || body.work_dir
                  ? { daemonWorkDir: body.durable_work_dir || body.work_dir }
                  : {}),
              },
            });
            if (run.ticketId && body.branch_name) {
              await recordTicketWorktreeMetadata(
                { prisma, boardEvents },
                {
                  spaceId: run.spaceId,
                  ticketId: run.ticketId,
                  branch: body.branch_name,
                  worktreePath: body.durable_work_dir || body.work_dir,
                  machineId,
                },
              );
            }
          });
        }

        // Idempotent: if already settled, return 200 so daemon clears its terminal_report_queue.
        if (run.status !== "running") {
          cleanupTaskState(taskId);
          return c.json({ status: run.status });
        }

        const finalText =
          typeof body.output === "string" && body.output.trim().length > 0
            ? body.output
            : state?.text ?? "";
        const finalSteps = state
          ? buildDaemonToolSteps(
              [...state.tools.values()].map((tool) =>
                tool.phase === "started" ? { ...tool, phase: "completed" } : tool,
              ),
            )
          : [];
        const finalBlocks: MessageBlock[] = [
          ...(finalSteps.length ? [{ kind: "steps" as const, steps: finalSteps }] : []),
          ...(finalText ? [{ kind: "text" as const, text: finalText }] : []),
        ];

        await completeDaemonTurn(
          prisma,
          machineId,
          run.id,
          {
            ok: true,
            text: finalText,
            blocks: finalBlocks,
            usage: state?.usage,
            calledTicketUpdate: Boolean(state?.calledTicketUpdate),
            calledTicketComment: Boolean(state?.calledTicketComment),
            hasPendingAsk: false,
          },
          boardEvents,
          events,
          jobs,
          onTicketChange,
        );
        cleanupTaskState(taskId);
        return c.json({ status: "completed" });
      });

      app.post("/api/daemon/tasks/:taskId/fail", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => ({ error: "Task failed" }))) as TeamFailRequest;

        const run = await runAsSystem("load run for team daemon fail", () =>
          prisma.run.findFirst({
            where: { id: taskId, userId: principal.userId },
            select: {
              id: true,
              status: true,
              spaceId: true,
              botId: true,
              threadId: true,
              ticketId: true,
              deviceId: true,
              daemonRuntimeId: true,
            },
          }),
        );
        if (!run) return c.json({ error: "task not found" }, 404);

        const state = activeTasks.get(taskId);
        const machineId = run.deviceId || principal.machineId;
        const runtimeId = run.daemonRuntimeId || state?.runtimeId || "";

        if (body.session_rollout_missing || body.retired_session_id) {
          await upsertSessionCursor({
            botId: run.botId,
            threadId: run.threadId,
            runtimeId,
            retireSession: true,
          });
        } else if (body.session_id || body.durable_work_dir || body.work_dir || body.branch_name) {
          await upsertSessionCursor({
            botId: run.botId,
            threadId: run.threadId,
            runtimeId,
            sessionId: body.session_id,
            workDir: body.work_dir,
            durableWorkDir: body.durable_work_dir,
            branchName: body.branch_name,
          });
        }

        if (run.status !== "running") {
          cleanupTaskState(taskId);
          return c.json({ status: run.status });
        }

        await completeDaemonTurn(
          prisma,
          machineId,
          run.id,
          {
            ok: false,
            error: body.error || "The agent failed.",
            text: state?.text ?? "",
            blocks: state ? blocksFromActiveTask(state, false) : [],
            usage: state?.usage,
            calledTicketUpdate: Boolean(state?.calledTicketUpdate),
            calledTicketComment: Boolean(state?.calledTicketComment),
            hasPendingAsk: false,
          },
          boardEvents,
          events,
          jobs,
          onTicketChange,
        );
        cleanupTaskState(taskId);
        return c.json({ status: "failed" });
      });

      app.post("/api/daemon/tasks/:taskId/cancel-ack", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const body = (await c.req.json().catch(() => ({}))) as TeamCancelAckRequest;
        const state = activeTasks.get(taskId);
        if (state && body.retired_session_id) {
          await upsertSessionCursor({
            botId: state.botId,
            threadId: state.threadId,
            runtimeId: state.runtimeId,
            retireSession: true,
          });
        }
        cleanupTaskState(taskId);
        return c.json({ status: "ok" });
      });

      // ---------------------------------------------------------------------
      // 6. Remote MCP Credentials, Plugin Hooks & Local Environments
      // ---------------------------------------------------------------------
      const handleMcpCredential = async (c: Context) => {
        const taskId = c.req.param("taskId") ?? "";
        const taskPrincipal = await authenticateTaskCallbackBearer(
          prisma,
          taskId,
          c.req.header("authorization"),
        );
        if (!taskPrincipal) return c.json({ error: "unauthorized" }, 401);
        return c.json({ error: "credential not found" }, 404);
      };
      app.get("/api/daemon/tasks/:taskId/remote-mcp/:contributionId/credential", handleMcpCredential);
      app.get("/api/daemon/tasks/:taskId/plugin-mcp/:contributionId/credential", handleMcpCredential);

      app.post("/api/daemon/tasks/:taskId/plugin-hooks", async (c) => {
        const taskId = c.req.param("taskId");
        const taskPrincipal = await authenticateTaskCallbackBearer(
          prisma,
          taskId,
          c.req.header("authorization"),
        );
        if (!taskPrincipal) return c.json({ error: "unauthorized" }, 401);
        const body = (await c.req.json().catch(() => null)) as {
          installation_id?: string;
          hook_key?: string;
          input?: Record<string, unknown>;
        } | null;
        if (!body?.installation_id || !body?.hook_key) {
          return c.json({ status: "error", error: "installation_id and hook_key are required" });
        }
        const res = await invokeRakazoPluginHook({
          prisma,
          events,
          jobs,
          onTicketChange,
          onTicketToolCalled: (runId, tool) => {
            const st = activeTasks.get(runId);
            if (!st) return;
            if (tool === "ticket_update") st.calledTicketUpdate = true;
            if (tool === "ticket_comment") st.calledTicketComment = true;
          },
          runId: taskPrincipal.runId,
          installationId: body.installation_id,
          hookKey: body.hook_key,
          input:
            body.input && typeof body.input === "object" && !Array.isArray(body.input)
              ? body.input
              : {},
        });
        return c.json(res);
      });

      app.post("/api/daemon/tasks/:taskId/environments", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/tasks/:taskId/environment-configs", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        return c.json({ status: "ok" });
      });

      app.post("/api/daemon/runtimes/:runtimeId/environment-commands/claim", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const runtimeId = c.req.param("runtimeId");
        const actions = await runAsSystem("claim daemon environment commands", async () => {
          const rows = await prisma.daemonRuntimeAction.findMany({
            where: {
              runtimeId,
              kind: "environment_command",
              status: "pending",
              expiresAt: { gt: new Date() },
            },
            orderBy: { createdAt: "asc" },
            take: 10,
          });
          if (rows.length > 0) {
            await prisma.daemonRuntimeAction.updateMany({
              where: { id: { in: rows.map((r) => r.id) } },
              data: { status: "dispatched" },
            });
          }
          return rows;
        });
        return c.json({
          commands: actions.map((a) => ({
            id: a.id,
            ...(a.requestPayload && typeof a.requestPayload === "object"
              ? (a.requestPayload as Record<string, unknown>)
              : {}),
          })),
        });
      });

      const handleRuntimeActionResult = async (c: Context) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const runtimeId = c.req.param("runtimeId");
        const actionId =
          c.req.param("requestId") || c.req.param("updateId") || c.req.param("commandId");
        const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        const status =
          body.status === "failed" || body.ok === false
            ? "failed"
            : body.status === "running" || body.status === "scheduled"
              ? "dispatched"
              : "completed";
        if (actionId) {
          await runAsSystem("store team daemon runtime action result", () =>
            prisma.daemonRuntimeAction.updateMany({
              where: { id: actionId, runtimeId },
              data: {
                status,
                resultPayload: body as Prisma.InputJsonValue,
              },
            }),
          );
        }
        return c.json({ status: "ok" });
      };

      app.post(
        "/api/daemon/runtimes/:runtimeId/environment-commands/:commandId/result",
        handleRuntimeActionResult,
      );
      app.post(
        "/api/daemon/runtimes/:runtimeId/update/:updateId/result",
        handleRuntimeActionResult,
      );
      app.post(
        "/api/daemon/runtimes/:runtimeId/models/:requestId/result",
        handleRuntimeActionResult,
      );
      app.post(
        "/api/daemon/runtimes/:runtimeId/local-skills/:requestId/result",
        handleRuntimeActionResult,
      );
      app.post(
        "/api/daemon/runtimes/:runtimeId/local-skills/import/:requestId/result",
        handleRuntimeActionResult,
      );

      // ---------------------------------------------------------------------
      // 7. Garbage Collection Status Checks (all 5 endpoints)
      // ---------------------------------------------------------------------
      app.post("/api/daemon/workspaces/:workspaceId/issues/gc-check", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const workspaceId = c.req.param("workspaceId");
        const body = (await c.req.json().catch(() => null)) as { issue_ids?: string[] } | null;
        const ids = Array.isArray(body?.issue_ids)
          ? body.issue_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        if (ids.length === 0) return c.json({ issues: [] });
        const rows = await runAsSystem("batch gc-check tickets", () =>
          prisma.ticket.findMany({
            where: { spaceId: workspaceId, id: { in: ids } },
            select: { id: true, status: true, updatedAt: true },
          }),
        );
        const byId = new Map(rows.map((r) => [r.id, r]));
        return c.json({
          issues: ids.map((id) => {
            const row = byId.get(id);
            if (!row) return { id, found: false };
            const category =
              row.status === "done"
                ? "done"
                : row.status === "closed"
                  ? "cancelled"
                  : "started";
            return {
              id,
              found: true,
              status: row.status,
              category,
              updated_at: row.updatedAt.toISOString(),
            };
          }),
        });
      });

      app.get("/api/daemon/issues/:issueId/gc-check", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const issueId = c.req.param("issueId");
        const row = await runAsSystem("single gc-check ticket", () =>
          prisma.ticket.findUnique({
            where: { id: issueId },
            select: { status: true, updatedAt: true },
          }),
        );
        if (!row) return c.json({ error: "issue not found" }, 404);
        return c.json({
          status: row.status,
          category: row.status === "done" ? "done" : row.status === "closed" ? "cancelled" : "started",
          updated_at: row.updatedAt.toISOString(),
        });
      });

      app.get("/api/daemon/chat-sessions/:sessionId/gc-check", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const sessionId = c.req.param("sessionId");
        const thread = await runAsSystem("gc-check chat session thread", () =>
          prisma.thread.findUnique({
            where: { id: sessionId },
            select: { id: true, createdAt: true },
          }),
        );
        if (!thread) return c.json({ error: "chat session not found" }, 404);
        return c.json({
          status: "active",
          updated_at: thread.createdAt.toISOString(),
        });
      });

      app.get("/api/daemon/autopilot-runs/:runId/gc-check", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const runId = c.req.param("runId");
        const run = await runAsSystem("gc-check autopilot run", () =>
          prisma.run.findUnique({
            where: { id: runId },
            select: { status: true, completedAt: true },
          }),
        );
        if (!run) return c.json({ error: "run not found" }, 404);
        return c.json({
          status: run.status,
          ...(run.completedAt ? { completed_at: run.completedAt.toISOString() } : {}),
        });
      });

      app.get("/api/daemon/tasks/:taskId/gc-check", async (c) => {
        const principal = await requireDaemon(c.req.header("authorization"));
        if (!principal) return c.json({ error: "unauthorized" }, 401);
        const taskId = c.req.param("taskId");
        const run = await runAsSystem("gc-check task run", () =>
          prisma.run.findUnique({
            where: { id: taskId },
            select: { status: true, completedAt: true },
          }),
        );
        if (!run) return c.json({ error: "task not found" }, 404);
        return c.json({
          status: run.status,
          ...(run.completedAt ? { completed_at: run.completedAt.toISOString() } : {}),
        });
      });
    },
  };
}
