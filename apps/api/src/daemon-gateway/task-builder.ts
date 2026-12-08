import { createHash } from "node:crypto";
import type { ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import { normalizeBoardWorkflow, resolveProjectExecutionTarget } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { dockerReachableApiUrl } from "../cloud-sandbox-machines.js";
import type { DaemonModelProxy } from "../daemon-model-proxy.js";
import { loadDaemonTurnContext } from "../daemon-turn-context.js";
import { mintTaskTokens } from "./auth.js";
import { RAKAZO_PLUGIN_HOOK_TOOLS } from "./plugin-hooks.js";
import type {
  TeamProjectResourceData,
  TeamRepoData,
  TeamSkillData,
  TeamSkillRefData,
  TeamTaskPayload,
} from "./types.js";

export interface BuiltTeamTaskResult {
  task: TeamTaskPayload;
  authTokenHash: string;
  mcpTokenHash: string;
  skillBundles: Map<string, TeamSkillData>;
  revokeModelProxy?: () => void;
}

export function hashTeamSkillBundle(skill: {
  name: string;
  description?: string;
  content: string;
  files?: Array<{ path: string; content: string }>;
}): string {
  const h = createHash("sha256");
  h.update(skill.name);
  h.update("\0");
  h.update(skill.description ?? "");
  h.update("\0");
  h.update(skill.content);
  for (const f of [...(skill.files ?? [])].sort((a, b) => a.path.localeCompare(b.path))) {
    h.update("\0");
    h.update(f.path);
    h.update("\0");
    h.update(f.content);
  }
  return h.digest("hex");
}

/**
 * Builds a complete `team` Go Daemon `Task` payload from a claimed Rakazo `Run`.
 * Maps Bot + Thread + Ticket + Project into `team`'s native Chat-task + local_directory/worktree
 * + CustomEnv model proxy + PluginHookTools contract.
 */
export async function buildTeamTaskPayload(
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    secrets?: SecretStore;
    modelProxy?: DaemonModelProxy;
    apiBaseUrl?: string;
  },
  input: {
    runId: string;
    spaceId: string;
    botId: string;
    threadId: string;
    userId: string;
    leaseOwner: string;
    leaseFence: number;
    runtimeId: string;
    provider: string;
    dispatchedAt: Date;
    machine: {
      id: string;
      daemonId: string | null;
      kind: string;
      sandboxProvider: string | null;
      defaultCwd: string | null;
    };
    supportsSkillBundles: boolean;
  },
): Promise<BuiltTeamTaskResult> {
  const { prisma } = deps;
  const [runMeta, botRow, pin, cursor, threadRow] = await Promise.all([
    prisma.run.findUnique({
      where: { id: input.runId },
      select: {
        ticketId: true,
        modelId: true,
        thinkingLevel: true,
        ticket: {
          select: {
            number: true,
            title: true,
            projectId: true,
            customProperties: true,
            board: { select: { ticketPrefix: true, workflowConfig: true } },
          },
        },
      },
    }),
    prisma.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId },
      select: { id: true, name: true, description: true, instructions: true },
    }),
    prisma.daemonAssignment.findUnique({
      where: { botId: input.botId },
      select: { cwd: true, agent: true, useRakazoModel: true },
    }),
    prisma.daemonSessionCursor.findUnique({
      where: {
        botId_threadId_runtimeId: {
          botId: input.botId,
          threadId: input.threadId,
          runtimeId: input.runtimeId,
        },
      },
      select: { sessionId: true, workDir: true, durableWorkDir: true },
    }),
    prisma.thread.findFirst({
      where: { id: input.threadId, spaceId: input.spaceId },
      select: { groupId: true, group: { select: { name: true } } },
    }),
  ]);

  const turnContext = await loadDaemonTurnContext(
    { prisma, artifacts: deps.artifacts, secrets: deps.secrets },
    {
      runId: input.runId,
      botId: input.botId,
      spaceId: input.spaceId,
      userId: input.userId,
      leaseOwner: input.leaseOwner,
      leaseFence: input.leaseFence,
    },
  );

  // Resolve Project-level cwd & repoUrl (Project overrides Bot fallback cwd).
  // Board tickets may store projectId on the column or inside customProperties.projectId.
  const customProps =
    runMeta?.ticket?.customProperties &&
    typeof runMeta.ticket.customProperties === "object" &&
    !Array.isArray(runMeta.ticket.customProperties)
      ? (runMeta.ticket.customProperties as Record<string, unknown>)
      : null;
  const resolvedProjectId =
    runMeta?.ticket?.projectId ||
    (typeof customProps?.projectId === "string" && customProps.projectId.trim()
      ? customProps.projectId.trim()
      : null);
  const ticketProject = resolvedProjectId
    ? (normalizeBoardWorkflow(runMeta?.ticket?.board?.workflowConfig).projects ?? []).find(
        (p) => p.id === resolvedProjectId,
      )
    : undefined;
  const fallbackCwd = pin?.cwd?.trim() || input.machine.defaultCwd?.trim() || (input.machine.kind === "cloud" ? "/workspace" : "");
  const executionTarget = resolveProjectExecutionTarget({
    project: ticketProject,
    machineKind: input.machine.kind,
    fallbackCwd,
  });

  // Resolve ephemeral Rakazo Model Proxy credentials into Agent.CustomEnv
  const effectiveUseRakazoModel =
    pin?.useRakazoModel !== null && pin?.useRakazoModel !== undefined
      ? pin.useRakazoModel
      : input.machine.kind === "cloud";

  let modelOverride: string | undefined = runMeta?.modelId?.trim() || undefined;
  let customEnv: Record<string, string> | undefined;
  let revokeModelProxy: (() => void) | undefined;

  if (effectiveUseRakazoModel && deps.modelProxy && deps.secrets) {
    const localApiBase = deps.apiBaseUrl || "http://127.0.0.1:3100";
    const proxyOrigin =
      input.machine.kind === "cloud" && input.machine.sandboxProvider === "docker"
        ? dockerReachableApiUrl(localApiBase)
        : localApiBase;
    const resolved = await deps.modelProxy.resolveTurnModel(
      { prisma, secrets: deps.secrets, proxyOrigin },
      {
        botId: input.botId,
        spaceId: input.spaceId,
        userId: input.userId,
        runId: input.runId,
        agent: input.provider,
      },
    );
    if (resolved.ok) {
      modelOverride = resolved.model || modelOverride;
      if (Object.keys(resolved.env).length > 0) {
        customEnv = { ...resolved.env };
      }
      revokeModelProxy = resolved.revoke;
    }
  }

  // Build Skill bundles & skill_refs (honor skill-bundles-v1 when supported)
  const skillBundles = new Map<string, TeamSkillData>();
  const inlineSkills: TeamSkillData[] = [];
  const skillRefs: TeamSkillRefData[] = [];
  for (const s of turnContext.skills) {
    const files = s.files
      ? Object.entries(s.files).map(([path, content]) => ({ path, content }))
      : undefined;
    const hash = hashTeamSkillBundle({
      name: s.name,
      description: s.description,
      content: s.content,
      files,
    });
    const skillId = `skill-${hash.slice(0, 16)}`;
    const bundle: TeamSkillData = {
      id: skillId,
      name: s.name,
      description: s.description,
      content: s.content,
      ...(files?.length ? { files } : {}),
      hash,
    };
    skillBundles.set(skillId, bundle);
    if (input.supportsSkillBundles) {
      skillRefs.push({
        id: skillId,
        name: s.name,
        hash,
        size: Buffer.byteLength(s.content, "utf8"),
      });
    } else {
      inlineSkills.push(bundle);
    }
  }

  // Build local_directory resource (when daemon_id & absolute cwd are known) + Repos
  const projectResources: TeamProjectResourceData[] = [];
  const repos: TeamRepoData[] = [];
  if (executionTarget.repoUrl) {
    repos.push({
      url: executionTarget.repoUrl,
      ...(ticketProject?.description ? { description: ticketProject.description } : {}),
    });
  }
  if (executionTarget.cwd && input.machine.daemonId) {
    projectResources.push({
      id: `local-dir-${ticketProject?.id ?? input.botId}`,
      resource_type: "local_directory",
      resource_ref: {
        daemon_id: input.machine.daemonId,
        local_path: executionTarget.cwd,
        label: ticketProject?.name || "Workspace",
        execution_mode: runMeta?.ticketId ? "worktree" : "in_place",
      },
      label: ticketProject?.name || "Workspace",
    });
  }

  const tokens = mintTaskTokens();
  const isGroup = Boolean(threadRow?.groupId);
  const ticketRef =
    runMeta?.ticket?.board?.ticketPrefix && typeof runMeta.ticket.number === "number"
      ? `${runMeta.ticket.board.ticketPrefix}-${runMeta.ticket.number}`
      : undefined;

  const mcpConfig =
    Object.keys(turnContext.mcp).length > 0 ? { mcpServers: turnContext.mcp } : undefined;

  const task: TeamTaskPayload = {
    id: input.runId,
    agent_id: input.botId,
    runtime_id: input.runtimeId,
    issue_id: runMeta?.ticketId ?? "",
    workspace_id: input.spaceId,
    ...(ticketRef ? { issue_identifier: ticketRef } : {}),
    start_claim_supported: true,
    dispatched_at: input.dispatchedAt.toISOString(),
    auth_token: tokens.authToken,
    remote_mcp_daemon_token: tokens.mcpToken,
    plugin_hook_tools: [...RAKAZO_PLUGIN_HOOK_TOOLS],
    ...(turnContext.system ? { workspace_context: turnContext.system } : {}),
    thread_name:
      runMeta?.ticket?.title ||
      threadRow?.group?.name ||
      botRow?.name ||
      "Rakazo Chat",
    agent: {
      id: input.botId,
      name: botRow?.name || "Bot",
      ...(botRow?.instructions?.trim() ? { instructions: botRow.instructions.trim() } : {}),
      ...(modelOverride ? { model: modelOverride } : {}),
      ...(runMeta?.thinkingLevel ? { thinking_level: runMeta.thinkingLevel } : {}),
      ...(customEnv ? { custom_env: customEnv } : {}),
      ...(mcpConfig ? { mcp_config: mcpConfig } : {}),
      ...(inlineSkills.length ? { skills: inlineSkills } : {}),
      ...(skillRefs.length ? { skill_refs: skillRefs } : {}),
    },
    ...(input.provider === "openclaw" && modelOverride ? { model_override: modelOverride } : {}),
    ...(repos.length ? { repos } : {}),
    ...(ticketProject
      ? {
          project_id: ticketProject.id,
          project_title: ticketProject.name,
          ...(ticketProject.description ? { project_description: ticketProject.description } : {}),
        }
      : {}),
    ...(projectResources.length ? { project_resources: projectResources } : {}),
    docs_enabled: false,
    ...(cursor?.sessionId ? { prior_session_id: cursor.sessionId } : {}),
    ...(cursor?.durableWorkDir || cursor?.workDir
      ? { prior_work_dir: cursor.durableWorkDir || cursor.workDir || undefined }
      : {}),
    chat_session_id: input.threadId,
    chat_type: isGroup ? "group" : "p2p",
    chat_message: turnContext.text,
  };

  return {
    task,
    authTokenHash: tokens.authTokenHash,
    mcpTokenHash: tokens.mcpTokenHash,
    skillBundles,
    revokeModelProxy,
  };
}
