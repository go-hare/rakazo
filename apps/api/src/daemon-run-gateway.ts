import { randomUUID } from "node:crypto";
import type { ArtifactStore, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import type { MachineHub, TicketChangeNotifier } from "@rakazo/adapters";
import {
  handleTicketRunCompleted,
  isSupportedDaemonAgent,
  markTicketDoingOnRunStart,
  notifyTicketChatBridge,
  reportBotMessageWait,
  returnBotMessageOutcome,
  RunJobPublisher,
  stripNoResponseReply,
} from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { normalizeBoardWorkflow, resolveProjectExecutionTarget } from "@rakazo/contracts";
import { isBackgroundRunTrigger } from "@rakazo/core";
import type { BoardEvents, FinalizeRunInput, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  createLiveDaemonAsk,
  finalizeRun,
  recordUsage,
  RunHistoryWriteError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { CloudSandboxManager } from "./cloud-sandbox-machines.js";
import { dockerReachableApiUrl } from "./cloud-sandbox-machines.js";
import type { TeamDaemonGateway } from "./daemon-gateway/index.js";
import type { DaemonModelProxy } from "./daemon-model-proxy.js";
import { loadDaemonTurnContext } from "./daemon-turn-context.js";

const LEASE_OWNER = "daemon";
/** Tracks turns whose LLM traffic goes through DaemonModelProxy so usage is not double-billed. */
const modelProxyTurns = new Set<string>();

function runAllowsSilentDaemonReply(trigger: string | null | undefined) {
  return (
    trigger === "reaction" ||
    trigger === "routine" ||
    trigger === "webhook" ||
    isBackgroundRunTrigger(trigger)
  );
}

/**
 * The server executor strips `NO_RESPONSE` and, for a turn a person is waiting on,
 * still writes a visible fallback. Daemon finalize used the stripped blocks as-is,
 * so a greeting that the model answered with only the sentinel completed with no
 * bot bubble — the open chat dropped "Thinking…" and stayed empty.
 */
export function daemonTurnCompletionBlocks(
  trigger: string | null | undefined,
  text: string,
  rawBlocks: MessageBlock[],
): MessageBlock[] {
  const stripped = stripNoResponseReply(text, rawBlocks);
  if (runAllowsSilentDaemonReply(trigger)) return stripped.blocks;
  if (stripped.blocks.some((block) => block.kind === "text" && block.text)) return stripped.blocks;
  return [...stripped.blocks, { kind: "text", text: "done." }];
}

export function attachDaemonRuns(
  jobs: JobPublisher,
  prisma: PrismaClient,
  _machines: MachineHub,
  events: Pick<ThreadEvents, "finalizeRun">,
) {
  if (!(jobs instanceof RunJobPublisher)) return;
  jobs.ownRun = async (runId) => {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: {
        id: true,
        status: true,
        spaceId: true,
        threadId: true,
        botId: true,
        taskId: true,
        leaseFence: true,
        leaseOwner: true,
        deviceId: true,
        deviceTurnId: true,
        attempts: { where: { status: "running" }, select: { id: true, fence: true } },
      },
    });
    if (!run) return false;
    let claim: { attemptId: string; fence: number } | null = null;
    if (run.status === "running" && run.leaseOwner === "daemon-unavailable") {
      const attempt = run.attempts.find((item) => item.fence === run.leaseFence);
      if (attempt) claim = { attemptId: attempt.id, fence: attempt.fence };
    } else {
      if (run.status !== "queued") {
        return run.leaseOwner === LEASE_OWNER || !!run.deviceId || !!run.deviceTurnId;
      }
      return false;
    }
    if (claim) {
      const result = await events.finalizeRun({
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        taskId: run.taskId,
        attemptId: claim.attemptId,
        leaseOwner: "daemon-unavailable",
        leaseFence: claim.fence,
        outcome: "failed",
        error: "Execution on this computer is temporarily unavailable.",
      });
      if (result !== false && result.continuationRunId) {
        await jobs.enqueue({ name: "run.continue", payload: { runId: result.continuationRunId } });
      }
    }
    return true;
  };
}

export function createDaemonRunGateway(
  machines: MachineHub,
  prisma: PrismaClient,
  events?: Pick<ThreadEvents, "append">,
  options?: {
    artifacts?: ArtifactStore;
    secrets?: SecretStore;
    modelProxy?: DaemonModelProxy;
    cloudSandboxes?: CloudSandboxManager;
    teamGateway?: TeamDaemonGateway;
    boardEvents?: BoardEvents;
    apiBaseUrl?: string;
    requireDaemon?: boolean;
  },
) {
  async function failRunDirectly(
    input: {
      runId: string;
      attemptId: string;
      leaseOwner: string;
      leaseFence: number;
      botId: string;
      spaceId: string;
      threadId: string;
    },
    errorMessage: string,
  ) {
    const runRow = await prisma.run.findUnique({
      where: { id: input.runId },
      select: { taskId: true },
    });
    if (runRow) {
      await finalizeRun(
        prisma,
        failed(
          {
            id: input.runId,
            spaceId: input.spaceId,
            threadId: input.threadId,
            botId: input.botId,
            taskId: runRow.taskId,
          },
          input.attemptId,
          input.leaseOwner,
          input.leaseFence,
          errorMessage,
          "",
        ),
      );
    }
    return "handled" as const;
  }

  return {
    async run(input: {
      runId: string;
      attemptId: string;
      leaseOwner: string;
      leaseFence: number;
      botId: string;
      spaceId: string;
      threadId: string;
      userId: string;
      signal: AbortSignal;
    }) {
      const pin = await machines.pinned(input.botId);
      if (!pin) {
        if (options?.requireDaemon) {
          return failRunDirectly(
            input,
            "当前 Bot 未绑定运行时。请在右侧 Bot 面板或「设置 → 电脑」中选择本机或云沙箱运行时。",
          );
        }
        return "unassigned" as const;
      }

      const machine =
        typeof machines.store.getMachine === "function"
          ? await machines.store.getMachine(pin.machineId)
          : {
              id: pin.machineId,
              name: pin.machineId,
              kind: "local" as const,
              sandboxProvider: null,
            };
      if (!machine) {
        return failRunDirectly(
          input,
          "当前 Bot 绑定的运行节点已被移除，请在右侧 Bot 面板重新绑定运行时。",
        );
      }

      if (machine.kind === "cloud" && options?.cloudSandboxes) {
        const isOnline =
          machines.isOnline(machine.id) ||
          (options.teamGateway ? await options.teamGateway.isMachineOnline(machine.id) : false);
        if (!isOnline) {
          const woke = await options.cloudSandboxes.wakeCloudSandbox(machine.id, 30_000);
          if (!woke) {
            return failRunDirectly(
              input,
              `云沙箱「${machine.name}」启动或唤醒失败，请在「设置 → 电脑」检查状态。`,
            );
          }
        }
        await machines.store.touchMachineActivity(machine.id).catch(() => undefined);
      }

      const agent = isSupportedDaemonAgent(pin.agent)
        ? pin.agent
        : machine.kind === "cloud"
          ? "opencode"
          : "claude";

      // Primary path: route through `team` /api/daemon/* Pull + WS-Wakeup/RPC gateway whenever
      // the target machine has registered a matching DaemonRuntime.
      if (options?.teamGateway) {
        const runtime = await options.teamGateway.resolveRuntimeForBot({
          machineId: pin.machineId,
          spaceId: input.spaceId,
          agent,
        });
        if (runtime) {
          const runTicket = await prisma.run.findUnique({
            where: { id: input.runId },
            select: { ticketId: true },
          });
          if (runTicket?.ticketId) {
            await markTicketDoingOnRunStart(
              { prisma, boardEvents: options?.boardEvents },
              { spaceId: input.spaceId, ticketId: runTicket.ticketId },
            );
          }
          await options.teamGateway.dispatchRun({
            runId: input.runId,
            spaceId: input.spaceId,
            threadId: input.threadId,
            botId: input.botId,
            machineId: pin.machineId,
            runtimeId: runtime.id,
            signal: input.signal,
          });
          if (machine.kind === "cloud") {
            await machines.store.touchMachineActivity(machine.id).catch(() => undefined);
          }
          return "handled" as const;
        }
      }

      const effectiveUseRakazoModel =
        pin.useRakazoModel !== null && pin.useRakazoModel !== undefined
          ? pin.useRakazoModel
          : machine.kind === "cloud";

      let modelInjection:
        | {
            model: string;
            env: Record<string, string>;
            openCodeConfig?: Record<string, unknown>;
            revoke: () => void;
          }
        | undefined;

      if (effectiveUseRakazoModel && options?.modelProxy && options.secrets) {
        const localApiBase = options.apiBaseUrl || "http://127.0.0.1:3100";
        const proxyOrigin =
          machine.kind === "cloud" && machine.sandboxProvider === "docker"
            ? dockerReachableApiUrl(localApiBase)
            : localApiBase;
        const resolved = await options.modelProxy.resolveTurnModel(
          { prisma, secrets: options.secrets, proxyOrigin },
          {
            botId: input.botId,
            spaceId: input.spaceId,
            userId: input.userId,
            runId: input.runId,
            agent,
          },
        );
        if (!resolved.ok) {
          return failRunDirectly(input, resolved.error);
        }
        modelInjection = resolved;
      }

      try {
        const turnContext = await loadDaemonTurnContext(
          { prisma, artifacts: options?.artifacts, secrets: options?.secrets },
          {
            runId: input.runId,
            botId: input.botId,
            spaceId: input.spaceId,
            userId: input.userId,
            leaseOwner: input.leaseOwner,
            leaseFence: input.leaseFence,
            signal: input.signal,
          },
        );
        const runTicket = await prisma.run.findUnique({
          where: { id: input.runId },
          select: {
            ticketId: true,
            ticket: {
              select: {
                permissionMode: true,
                projectId: true,
                board: { select: { workflowConfig: true } },
              },
            },
          },
        });
        if (runTicket?.ticketId) {
          await markTicketDoingOnRunStart(
            { prisma, boardEvents: options?.boardEvents },
            { spaceId: input.spaceId, ticketId: runTicket.ticketId },
          );
        }
        const ticketProject = runTicket?.ticket?.projectId
          ? (normalizeBoardWorkflow(runTicket.ticket.board?.workflowConfig).projects ?? []).find(
              (p) => p.id === runTicket.ticket?.projectId,
            )
          : undefined;
        const executionTarget = resolveProjectExecutionTarget({
          project: ticketProject,
          machineKind: machine.kind,
          fallbackCwd: pin.cwd,
        });
        if (!executionTarget.cwd) {
          return failRunDirectly(
            input,
            "未配置有效的工作目录（请在项目或 Bot 设置中指定工作目录）。",
          );
        }
        const effectivePermission =
          runTicket?.ticket?.permissionMode || pin.permission || "default";
        const turnId = randomUUID();
        if (modelInjection) {
          modelProxyTurns.add(turnId);
        }
        try {
          const submitted = await machines.store.submitTurn({
            runId: input.runId,
            attemptId: input.attemptId,
            leaseOwner: input.leaseOwner,
            leaseFence: input.leaseFence,
            botId: input.botId,
            spaceId: input.spaceId,
            threadId: input.threadId,
            userId: input.userId,
            machineId: pin.machineId,
            turnId,
            payload: {
              type: "turn",
              botId: input.botId,
              threadId: input.threadId,
              turnId,
              text: turnContext.text,
              cwd: executionTarget.cwd,
              ...(executionTarget.repoUrl ? { repoUrl: executionTarget.repoUrl } : {}),
              agent,
              permission: effectivePermission,
              ...(turnContext.ticketRef ? { ticketRef: turnContext.ticketRef } : {}),
              ...(modelInjection?.model ? { model: modelInjection.model } : {}),
              ...(modelInjection && Object.keys(modelInjection.env).length
                ? { env: modelInjection.env }
                : {}),
              ...(modelInjection?.openCodeConfig
                ? { openCodeConfig: modelInjection.openCodeConfig as Prisma.InputJsonObject }
                : {}),
              ...(turnContext.system ? { system: turnContext.system } : {}),
              ...(turnContext.images.length
                ? {
                    images: turnContext.images.map(({ mime, data }) => ({ mime, data })),
                  }
                : {}),
              ...(Object.keys(turnContext.mcp).length ? { mcp: turnContext.mcp } : {}),
              ...(turnContext.skills.length
                ? {
                    skills: turnContext.skills.map(({ name, description, content, files }) => ({
                      name,
                      description,
                      content,
                      ...(files ? { files } : {}),
                    })),
                  }
                : {}),
            },
          });
          if (!submitted) throw new Error("Daemon turn was not submitted");
          if (events) {
            await events.append({
              spaceId: input.spaceId,
              threadId: input.threadId,
              botId: input.botId,
              type: "run.started",
              runId: input.runId,
              payload: {},
            });
          }
          await waitWhile(
            async () =>
              (
                await prisma.run.findUnique({
                  where: { id: input.runId },
                  select: { status: true },
                })
              )?.status === "running",
            input.signal,
          );
          if (!input.signal.aborted) {
            await waitWhile(async () => {
              const bot = await prisma.bot.findUnique({
                where: { id: input.botId },
                select: { daemonUncertainUntil: true },
              });
              return !!bot?.daemonUncertainUntil && bot.daemonUncertainUntil.getTime() > Date.now();
            }, input.signal);
          }
          if (machine.kind === "cloud") {
            await machines.store.touchMachineActivity(machine.id).catch(() => undefined);
          }
          return "handled" as const;
        } finally {
          modelProxyTurns.delete(turnId);
        }
      } finally {
        modelInjection?.revoke();
      }
    },
  };
}

export async function completeDaemonTurn(
  prisma: PrismaClient,
  machineId: string,
  turnId: string,
  frame: {
    ok: boolean;
    error?: string;
    text: string;
    blocks?: MessageBlock[];
    usage?: { input: number; output: number };
    calledTicketUpdate?: boolean;
    calledTicketComment?: boolean;
    hasPendingAsk?: boolean;
  },
  boardEvents?: BoardEvents,
  events?: Pick<ThreadEvents, "append" | "notify" | "finalizeRun">,
  jobs?: JobPublisher,
  onTicketChange?: TicketChangeNotifier,
) {
  const run = await prisma.run.findFirst({
    where: {
      deviceId: machineId,
      deviceTurnId: turnId,
      status: "running",
    },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      threadId: true,
      botId: true,
      taskId: true,
      ticketId: true,
      trigger: true,
      sourceMessageId: true,
      leaseOwner: true,
      leaseFence: true,
      bot: { select: { name: true } },
      attempts: { where: { status: "running" }, select: { id: true, fence: true } },
    },
  });
  const attempt = run?.attempts.find((item) => item.fence === run.leaseFence) ?? run?.attempts[0];
  if (!run || !attempt || !run.leaseOwner) return;
  const rawBlocks: MessageBlock[] =
    frame.blocks ?? (frame.text ? [{ kind: "text", text: frame.text }] : []);
  const stripped = frame.ok
    ? {
        assembled: stripNoResponseReply(frame.text, rawBlocks).assembled,
        blocks: daemonTurnCompletionBlocks(run.trigger, frame.text, rawBlocks),
      }
    : { assembled: frame.text, blocks: rawBlocks };
  const input = frame.ok
    ? {
        spaceId: run.spaceId,
        threadId: run.threadId,
        botId: run.botId,
        runId: run.id,
        taskId: run.taskId,
        attemptId: attempt.id,
        leaseOwner: run.leaseOwner,
        leaseFence: run.leaseFence,
        outcome: "completed" as const,
        blocks: stripped.blocks,
      }
    : failed(
        run,
        attempt.id,
        run.leaseOwner,
        run.leaseFence,
        frame.error ?? "The agent failed.",
        frame.text,
        frame.blocks,
      );
  let finalized = false;
  try {
    // `events.finalizeRun` publishes the committed cursor. Calling the Prisma helper
    // alone stores the reply but never wakes the open chat, which then sits on
    // "Thinking…" until the 30s catch-up poll.
    const result = events?.finalizeRun
      ? await events.finalizeRun(input)
      : await finalizeRun(prisma, input);
    finalized = result !== false;
  } catch (error) {
    if (error instanceof RunHistoryWriteError) {
      getLogger().debug("daemon turn finalize skipped (stale lease)", {
        runId: run.id,
        turnId,
      });
    } else {
      throw error;
    }
  }
  if (finalized && run.trigger === "bot_message" && events && jobs) {
    const returnText = frame.ok
      ? stripped.assembled.trim() || "(completed without a message)"
      : `Failed: ${frame.error ?? "The agent failed."}`;
    await returnBotMessageOutcome(
      { prisma, events: events as ThreadEvents, jobs },
      run,
      { id: run.botId, name: run.bot?.name ?? "Bot" },
      returnText,
      frame.ok ? "result" : "status",
      { forceUnread: true },
    ).catch((err) => {
      getLogger().warn("daemon bot_message outcome return failed", { runId: run.id, error: err });
    });
  }
  const billedByModelProxy = modelProxyTurns.delete(turnId);
  if (
    !billedByModelProxy &&
    frame.usage &&
    (frame.usage.input > 0 || frame.usage.output > 0) &&
    typeof prisma.$transaction === "function"
  ) {
    await recordUsage(
      prisma,
      {
        type: "usage",
        provider: "daemon",
        model: "local-agent",
        inputTokens: frame.usage.input,
        outputTokens: frame.usage.output,
        totalTokens: frame.usage.input + frame.usage.output,
        callId: turnId,
      },
      {
        fundingSource: "customer",
        spaceId: run.spaceId,
        userId: run.userId,
        botId: run.botId,
        runId: run.id,
      },
    ).catch((err) => {
      getLogger().debug("daemon usage record skipped", { runId: run.id, turnId, error: err });
    });
  }
  if (run.ticketId) {
    if (finalized) {
      await handleTicketRunCompleted(
        { prisma, onTicketChange, events },
        {
          spaceId: run.spaceId,
          ticketId: run.ticketId,
          botId: run.botId,
          userId: run.userId,
          ok: frame.ok,
          text: stripped.assembled,
          error: frame.error,
          calledTicketUpdate: Boolean(frame.calledTicketUpdate),
          calledTicketComment: Boolean(frame.calledTicketComment),
          hasPendingAsk: Boolean(frame.hasPendingAsk),
        },
      ).catch((err) => {
        getLogger().warn("ticket run post-completion automation failed", {
          runId: run.id,
          ticketId: run.ticketId,
          error: err,
        });
      });
    }
    if (boardEvents) {
      await boardEvents.notify(run.spaceId, { ticketId: run.ticketId }).catch(() => undefined);
    }
  }
}

export async function openDaemonAsk(
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "append" | "notify">,
  frame: Record<string, unknown>,
  boardEvents?: BoardEvents,
  jobs?: JobPublisher,
) {
  const machineId = typeof frame.machineId === "string" ? frame.machineId : "";
  const connectionId = typeof frame.connectionId === "string" ? frame.connectionId : "";
  const threadId = typeof frame.threadId === "string" ? frame.threadId : "";
  const turnId = typeof frame.turnId === "string" ? frame.turnId : "";
  const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
  const runId = typeof frame.runId === "string" ? frame.runId : "";
  const attemptId = typeof frame.attemptId === "string" ? frame.attemptId : "";
  const spaceId = typeof frame.spaceId === "string" ? frame.spaceId : "";
  const leaseFence = typeof frame.leaseFence === "number" ? frame.leaseFence : Number.NaN;
  const kind =
    frame.kind === "question" ? "question" : frame.kind === "permission" ? "permission" : null;
  const summary = typeof frame.summary === "string" ? frame.summary : "";
  if (
    !machineId ||
    !connectionId ||
    !threadId ||
    !turnId ||
    !requestId ||
    !runId ||
    !attemptId ||
    !spaceId ||
    !kind ||
    !summary ||
    !Number.isInteger(leaseFence)
  )
    return;
  const command = typeof frame.command === "string" ? frame.command : undefined;
  const created = await createLiveDaemonAsk(prisma, {
    spaceId,
    threadId,
    runId,
    attemptId,
    leaseFence,
    machineId,
    connectionId,
    turnId,
    requestId,
    expiresAt: new Date(Date.now() + 10 * 60_000),
    kind,
    block:
      kind === "permission"
        ? {
            kind: "ask",
            text: summary,
            ...(command ? { detail: command, detailFormat: "code" as const } : {}),
            status: "pending",
            actions: [
              { id: "allow", label: "Allow once" },
              { id: "deny", label: "Deny" },
            ],
          }
        : {
            kind: "ask",
            text: summary,
            status: "pending",
            input: "text",
            ...(Array.isArray(frame.choices) &&
            frame.choices.length <= 20 &&
            frame.choices.every(
              (choice) => typeof choice === "string" && choice.length > 0 && choice.length <= 200,
            )
              ? {
                  actions: frame.choices.map((choice, index) => ({
                    id: `choice-${index}`,
                    label: choice as string,
                  })),
                }
              : {}),
          },
  });
  if (created) {
    await events.notify(threadId, created.seq).catch((error) => {
      getLogger().error("daemon ask realtime notification", error);
    });
    const run = await prisma.run
      .findUnique({
        where: { id: runId },
        select: {
          id: true,
          spaceId: true,
          threadId: true,
          botId: true,
          userId: true,
          trigger: true,
          sourceMessageId: true,
          ticketId: true,
          bot: { select: { name: true } },
        },
      })
      .catch(() => null);
    if (run?.ticketId) {
      if (boardEvents) {
        await boardEvents.notify(spaceId, { ticketId: run.ticketId }).catch(() => undefined);
      }
      await notifyTicketChatBridge(
        { prisma, events },
        {
          spaceId,
          ticketId: run.ticketId,
          eventKind: "waiting_input",
          detail: summary,
          botId: run.botId,
        },
      ).catch(() => undefined);
    }
    if (run && run.trigger === "bot_message" && jobs) {
      await reportBotMessageWait(
        { prisma, events: events as ThreadEvents, jobs },
        run,
        { id: run.botId, name: run.bot?.name ?? "Bot" },
        summary,
        attemptId,
      ).catch(() => undefined);
    }
  }
}

function failed(
  run: { id: string; spaceId: string; threadId: string; botId: string; taskId: string },
  attemptId: string,
  leaseOwner: string,
  fence: number,
  error: string,
  text = "",
  blocks?: MessageBlock[],
): FinalizeRunInput {
  return {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    taskId: run.taskId,
    attemptId,
    leaseOwner,
    leaseFence: fence,
    outcome: "failed",
    error,
    ...(blocks?.length
      ? { partialReply: blocks }
      : text
        ? { partialReply: [{ kind: "text" as const, text }] }
        : {}),
  };
}

async function waitWhile(predicate: () => Promise<boolean>, signal: AbortSignal) {
  while (!signal.aborted && (await predicate())) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
