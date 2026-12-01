import type { ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import {
  BUILTIN_AGENT_SKILLS,
  loadAgentTicketContext,
  loadBotGroupDirectory,
  loadGroupContext,
} from "@rakazo/adapters";
import {
  normalizeBoardWorkflow,
  resolveTicketWorkflow,
  resolveWorkflowNextStatusKey,
} from "@rakazo/contracts";
import {
  BOT_MESSAGE_WAKE_CUE,
  buildBotMessageWakePrompt,
  escapePromptData,
  STEERING_CONTINUATION_PROMPT,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { claimSteering, personalOrOrganizationItemIn, serverSecretIn } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

export interface DaemonTurnImage {
  mime: string;
  data: string;
}

export interface DaemonTurnSkill {
  name: string;
  description: string;
  content: string;
  files?: Record<string, string>;
}

export interface DaemonTurnContext {
  text: string;
  system?: string;
  ticketRef?: string;
  images: DaemonTurnImage[];
  mcp: Record<string, Prisma.InputJsonObject>;
  skills: DaemonTurnSkill[];
}

interface StoredMcpSecretMaterial {
  args?: unknown;
  env?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  oauth?: {
    tokens?: {
      access_token?: unknown;
    };
  };
}

const MAX_TURN_IMAGES = 6;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_GROUP_HISTORY_MESSAGES = 25;
const MAX_GROUP_HISTORY_CHARS = 12_000;
const RESERVED_MCP_SLUGS = new Set(["rakazo"]);

function extractBlockText(
  blocks: readonly unknown[],
  botNameMap: ReadonlyMap<string, string>,
): { text: string; handoffFromBotId?: string; handoffToBotId?: string; botMsg?: { fromBotId: string; fromBotName: string; text: string; intent?: "request" | "result" | "question" | "status" | "fyi" } } {
  const parts: string[] = [];
  let handoffFromBotId: string | undefined;
  let handoffToBotId: string | undefined;
  let botMsg: { fromBotId: string; fromBotName: string; text: string; intent?: "request" | "result" | "question" | "status" | "fyi" } | undefined;

  for (const block of blocks) {
    if (!block || typeof block !== "object" || !("kind" in block)) continue;
    const record = block as Record<string, unknown>;
    if (record.kind === "text" && typeof record.text === "string" && record.text.trim()) {
      parts.push(record.text.trim());
    } else if (record.kind === "handoff" && typeof record.text === "string") {
      handoffFromBotId = typeof record.fromBotId === "string" ? record.fromBotId : undefined;
      handoffToBotId = typeof record.toBotId === "string" ? record.toBotId : undefined;
      const fromName = (handoffFromBotId && botNameMap.get(handoffFromBotId)) || handoffFromBotId || "teammate";
      const toName = (handoffToBotId && botNameMap.get(handoffToBotId)) || handoffToBotId || "teammate";
      parts.push(`[Handoff ${fromName} -> ${toName}]: ${record.text.trim()}`);
    } else if (record.kind === "bot_message_received" && typeof record.text === "string") {
      const fromBotId = typeof record.fromBotId === "string" ? record.fromBotId : "";
      const fromBotName =
        (typeof record.fromBotName === "string" && record.fromBotName.trim()) ||
        (fromBotId && botNameMap.get(fromBotId)) ||
        "teammate";
      const intent =
        record.intent === "request" ||
        record.intent === "result" ||
        record.intent === "question" ||
        record.intent === "status" ||
        record.intent === "fyi"
          ? record.intent
          : undefined;
      botMsg = { fromBotId, fromBotName, text: record.text.trim(), intent };
      parts.push(record.text.trim());
    }
  }
  return { text: parts.join("\n"), handoffFromBotId, handoffToBotId, botMsg };
}

async function loadGroupIncrementalHistory(
  prisma: PrismaClient,
  input: {
    threadId: string;
    botId: string;
    selfName: string;
    beforeSeq?: number;
    botNameMap: Map<string, string>;
  },
): Promise<string | undefined> {
  if (typeof prisma.message?.findMany !== "function") return undefined;
  const rows: Array<{
    id: string;
    seq: number;
    role: string;
    botId: string | null;
    authorUserId: string | null;
    blocks: Prisma.JsonValue;
  }> = await prisma.message
    .findMany({
      where: {
        threadId: input.threadId,
        ...(typeof input.beforeSeq === "number" ? { seq: { lt: input.beforeSeq } } : {}),
      },
      orderBy: { seq: "desc" },
      take: MAX_GROUP_HISTORY_MESSAGES + 5,
      select: {
        id: true,
        seq: true,
        role: true,
        botId: true,
        authorUserId: true,
        blocks: true,
      },
    })
    .catch(() => []);
  if (!rows.length) return undefined;

  // Keep unseen messages since this bot's own previous turn in the group.
  const unseenDesc: typeof rows = [];
  for (const row of rows) {
    if (row.role === "bot" && row.botId === input.botId) {
      break;
    }
    unseenDesc.push(row);
    if (unseenDesc.length >= MAX_GROUP_HISTORY_MESSAGES) break;
  }
  if (!unseenDesc.length) return undefined;

  const userIds = Array.from(
    new Set(
      unseenDesc
        .map((row) => row.authorUserId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const missingBotIds = Array.from(
    new Set(
      unseenDesc
        .map((row) => row.botId)
        .filter(
          (id): id is string =>
            typeof id === "string" && id.length > 0 && !input.botNameMap.has(id),
        ),
    ),
  );

  const userNameMap = new Map<string, string>();
  const [users, extraBots] = await Promise.all([
    userIds.length && typeof prisma.user?.findMany === "function"
      ? prisma.user
          .findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
    missingBotIds.length && typeof prisma.bot?.findMany === "function"
      ? prisma.bot
          .findMany({
            where: { id: { in: missingBotIds } },
            select: { id: true, name: true },
          })
          .catch(() => [])
      : Promise.resolve([]),
  ]);
  for (const u of users) {
    if (u.id && u.name) userNameMap.set(u.id, u.name);
  }
  for (const b of extraBots) {
    if (b.id && b.name) input.botNameMap.set(b.id, b.name);
  }

  const lines: string[] = [];
  let totalChars = 0;
  for (const row of unseenDesc.reverse()) {
    const blocks = Array.isArray(row.blocks) ? row.blocks : [];
    const extracted = extractBlockText(blocks, input.botNameMap);
    const body = extracted.text.trim();
    if (!body) continue;

    let line: string;
    if (extracted.handoffFromBotId) {
      line = body;
    } else if (row.role === "user") {
      const userName = row.authorUserId ? userNameMap.get(row.authorUserId)?.trim() : undefined;
      const userLabel = userName ? `User ${userName}` : "User";
      line = `[${userLabel}]: ${body}`;
    } else if (row.role === "bot") {
      const botName = (row.botId ? input.botNameMap.get(row.botId) : undefined) || "Bot";
      line = `[${botName}]: ${body}`;
    } else {
      line = `[System]: ${body}`;
    }

    if (totalChars + line.length > MAX_GROUP_HISTORY_CHARS) {
      const remaining = MAX_GROUP_HISTORY_CHARS - totalChars;
      if (remaining > 120) {
        lines.push(`${line.slice(0, remaining - 3)}...`);
      }
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  if (!lines.length) return undefined;
  return [
    "<group_chat_history>",
    "Recent messages in this group chat since your last turn (for context only):",
    escapePromptData(lines.join("\n")),
    "</group_chat_history>",
  ].join("\n");
}

async function loadActiveTicketContext(
  prisma: PrismaClient,
  input: { ticketId: string; spaceId: string },
): Promise<{ ref: string; contextText: string } | undefined> {
  if (typeof prisma.ticket?.findFirst !== "function") return undefined;
  const ticket = await prisma.ticket
    .findFirst({
      where: { id: input.ticketId, spaceId: input.spaceId },
      select: {
        id: true,
        number: true,
        title: true,
        description: true,
        status: true,
        priority: true,
        labels: true,
        projectId: true,
        customProperties: true,
        board: { select: { ticketPrefix: true, workflowConfig: true } },
        parent: {
          select: { number: true, title: true, status: true, description: true },
        },
        children: {
          select: {
            number: true,
            title: true,
            status: true,
            assigneeBot: { select: { name: true } },
          },
          orderBy: [{ number: "asc" }],
          take: 30,
        },
        comments: {
          orderBy: [{ createdAt: "desc" }],
          take: 15,
          select: {
            body: true,
            authorBot: { select: { name: true } },
            authorUser: { select: { name: true } },
          },
        },
      },
    })
    .catch(() => null);
  if (!ticket) return undefined;

  const prefix = ticket.board.ticketPrefix;
  const ref = `${prefix}-${ticket.number}`;
  const baseWorkflow = normalizeBoardWorkflow(ticket.board.workflowConfig);
  const project = ticket.projectId
    ? (baseWorkflow.projects ?? []).find((p) => p.id === ticket.projectId)
    : undefined;
  const workflow = resolveTicketWorkflow(baseWorkflow, ticket.projectId);
  const step = workflow.steps.find((s) => s.statusKey === ticket.status);
  const statusMeta = workflow.statuses.find((s) => s.key === ticket.status);
  const nextStatusKey = resolveWorkflowNextStatusKey(workflow, ticket.status);
  const nextMeta = nextStatusKey
    ? workflow.statuses.find((s) => s.key === nextStatusKey)
    : undefined;
  const backStatusKey = step?.backStatusKey ?? null;
  const props =
    ticket.customProperties &&
    typeof ticket.customProperties === "object" &&
    !Array.isArray(ticket.customProperties)
      ? (ticket.customProperties as Record<string, unknown>)
      : {};
  const branch =
    (typeof (ticket as { worktreeBranch?: string | null }).worktreeBranch === "string" &&
    (ticket as { worktreeBranch?: string | null }).worktreeBranch?.trim()
      ? (ticket as { worktreeBranch?: string | null }).worktreeBranch!.trim()
      : undefined) ??
    (typeof props._worktreeBranch === "string" ? props._worktreeBranch : undefined);

  const lines: string[] = [
    "<active_ticket_context>",
    `Ticket: ${ref} — ${escapePromptData(ticket.title)}`,
    `Status: ${ticket.status}${statusMeta?.name ? ` (${statusMeta.name})` : ""} | Priority: ${ticket.priority ?? "normal"}${ticket.labels?.length ? ` | Labels: ${ticket.labels.join(", ")}` : ""}${branch ? ` | Git Branch: ${branch}` : ""}`,
  ];
  if (project) {
    const projectParts = [escapePromptData(project.name)];
    if (project.cwd?.trim()) projectParts.push(`cwd: ${escapePromptData(project.cwd.trim())}`);
    if (project.repoUrl?.trim()) projectParts.push(`repo: ${escapePromptData(project.repoUrl.trim())}`);
    lines.push(`Project: ${projectParts.join(" | ")}`);
  }
  if (ticket.description?.trim()) {
    lines.push("", "Description:", escapePromptData(ticket.description.trim().slice(0, 4000)));
  }
  if (ticket.parent) {
    lines.push(
      "",
      `Parent Ticket: ${prefix}-${ticket.parent.number} [${ticket.parent.status}] ${escapePromptData(ticket.parent.title)}`,
    );
    if (ticket.parent.description?.trim()) {
      lines.push(escapePromptData(ticket.parent.description.trim().slice(0, 800)));
    }
  }
  if (ticket.children?.length) {
    lines.push("", "Sub-issues:");
    for (const child of ticket.children) {
      const owner = child.assigneeBot?.name ? ` (${child.assigneeBot.name})` : "";
      lines.push(
        `- ${prefix}-${child.number} [${child.status}] ${escapePromptData(child.title)}${owner}`,
      );
    }
  }
  if (ticket.comments?.length) {
    lines.push("", "Recent Comments (oldest to newest):");
    for (const comment of [...ticket.comments].reverse()) {
      const author = comment.authorBot?.name || comment.authorUser?.name || "User";
      lines.push(`- [${escapePromptData(author)}]: ${escapePromptData(comment.body.trim().slice(0, 800))}`);
    }
  }
  const rules: string[] = [];
  if (step?.instructions?.trim()) {
    rules.push(`Stage instructions: ${step.instructions.trim()}`);
  }
  if (nextStatusKey) {
    rules.push(
      `Next stage: "${nextStatusKey}"${nextMeta?.name ? ` (${nextMeta.name})` : ""} (if you finish cleanly without changing status yourself, the board will auto-advance to this stage).`,
    );
  }
  if (backStatusKey) {
    rules.push(`Rework / reject stage: "${backStatusKey}" (call ticket_update if changes are needed).`);
  }
  if (rules.length) {
    lines.push("", "Workflow:", ...rules.map((r) => `- ${r}`));
  }
  lines.push("</active_ticket_context>");

  return { ref, contextText: lines.join("\n") };
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") result[key] = entry;
  }
  return result;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function buildBotSystemPrompt(
  bot: {
    name?: string | null;
    description?: string | null;
    instructions?: string | null;
  } | null,
): string | undefined {
  if (!bot) return undefined;
  const parts: string[] = [];
  const description = bot.description?.trim();
  const instructions = bot.instructions?.trim();
  if (description) parts.push(`Role: ${description}`);
  if (instructions) parts.push(instructions);
  if (!parts.length) return undefined;
  return parts.join("\n\n");
}

async function loadTurnMcpServers(
  prisma: PrismaClient,
  secrets: SecretStore | undefined,
  input: {
    botId: string;
    spaceId: string;
    userId: string;
    signal?: AbortSignal;
  },
): Promise<Record<string, Prisma.InputJsonObject>> {
  if (!prisma.botMcpServer?.findMany || !prisma.mcpServer?.findMany) return {};
  const actor = { spaceId: input.spaceId, userId: input.userId };
  const usable = { enabled: true, ...personalOrOrganizationItemIn(actor) };
  const [assigned, shared] = await Promise.all([
    prisma.botMcpServer.findMany({
      where: {
        botId: input.botId,
        spaceId: input.spaceId,
        userId: input.userId,
        server: usable,
      },
      include: { server: true },
    }),
    prisma.mcpServer.findMany({
      where: {
        ...usable,
        allBots: true,
        assignments: {
          none: { botId: input.botId, spaceId: input.spaceId, userId: input.userId },
        },
      },
    }),
  ]);
  const servers = [...assigned.map((row) => row.server), ...shared];
  if (!servers.length) return {};

  // Personal servers take precedence over organization servers sharing the same slug.
  const ownSlugs = new Set(servers.filter((s) => !s.organizationId).map((s) => s.slug));
  const selected = servers.filter((s) => !s.organizationId || !ownSlugs.has(s.slug));

  const mcp: Record<string, Prisma.InputJsonObject> = {};
  for (const server of selected) {
    const slug = server.slug.trim();
    if (!slug || RESERVED_MCP_SLUGS.has(slug)) continue;

    let material: StoredMcpSecretMaterial = {};
    if (server.secretId && secrets && prisma.secret?.findFirst) {
      try {
        const secretRow = await prisma.secret.findFirst({
          where: { id: server.secretId, ...serverSecretIn(actor) },
          select: { id: true, ciphertext: true },
        });
        if (secretRow) {
          const plaintext = await secrets.load(secretRow.ciphertext, {
            recordId: secretRow.id,
            signal: input.signal,
          });
          material = JSON.parse(plaintext) as StoredMcpSecretMaterial;
        }
      } catch (error) {
        getLogger().warn("daemon mcp secret load skipped", { serverId: server.id, slug, error });
        continue;
      }
    }

    if (server.transport === "stdio") {
      const command = server.command?.trim();
      if (!command) continue;
      const args = Array.isArray(material.args)
        ? stringList(material.args)
        : stringList(server.args);
      const env = { ...stringRecord(server.env), ...stringRecord(material.env) };
      mcp[slug] = {
        command,
        args,
        ...(Object.keys(env).length ? { env } : {}),
      };
      continue;
    }

    const endpoint = server.endpoint?.trim();
    if (!endpoint) continue;
    const headers = { ...stringRecord(server.headers), ...stringRecord(material.headers) };
    const oauthToken = material.oauth?.tokens?.access_token;
    if (
      typeof oauthToken === "string" &&
      oauthToken &&
      !Object.keys(headers).some((key) => key.toLowerCase() === "authorization")
    ) {
      headers.Authorization = `Bearer ${oauthToken}`;
    }
    mcp[slug] = {
      type: server.transport === "sse" ? "sse" : "http",
      url: endpoint,
      ...(Object.keys(headers).length ? { headers } : {}),
    };
  }
  return mcp;
}

async function loadTurnSkills(
  prisma: PrismaClient,
  input: {
    botId: string;
    spaceId: string;
    userId: string;
  },
): Promise<DaemonTurnSkill[]> {
  if (!prisma.botSkill?.findMany) return [];
  const bindings = await prisma.botSkill.findMany({
    where: { botId: input.botId, spaceId: input.spaceId },
    orderBy: [{ createdAt: "asc" }],
    select: { skillId: true },
  });
  if (!bindings.length) return [];

  const builtinNames = new Set<string>();
  const dbIds: string[] = [];
  for (const row of bindings) {
    if (row.skillId.startsWith("builtin:")) {
      builtinNames.add(row.skillId.slice("builtin:".length).toLowerCase());
    } else {
      dbIds.push(row.skillId);
    }
  }

  const dbSkills =
    dbIds.length && prisma.agentSkill?.findMany
      ? await prisma.agentSkill.findMany({
          where: {
            id: { in: dbIds },
            ...personalOrOrganizationItemIn({ spaceId: input.spaceId, userId: input.userId }),
          },
          select: { id: true, name: true, description: true, content: true, files: true },
        })
      : [];
  const byId = new Map(dbSkills.map((row) => [row.id, row]));
  const builtinByName = new Map(
    BUILTIN_AGENT_SKILLS.map((skill) => [skill.name.toLowerCase(), skill]),
  );

  const out: DaemonTurnSkill[] = [];
  const seenNames = new Set<string>();
  for (const row of bindings) {
    if (row.skillId.startsWith("builtin:")) {
      const key = row.skillId.slice("builtin:".length).toLowerCase();
      if (!builtinNames.has(key)) continue;
      const skill = builtinByName.get(key);
      if (!skill || seenNames.has(skill.name.toLowerCase())) continue;
      seenNames.add(skill.name.toLowerCase());
      out.push({
        name: skill.name,
        description: skill.description,
        content: skill.content,
      });
      continue;
    }
    const skill = byId.get(row.skillId);
    if (!skill || seenNames.has(skill.name.toLowerCase())) continue;
    seenNames.add(skill.name.toLowerCase());
    const files = stringRecord(skill.files);
    out.push({
      name: skill.name,
      description: skill.description,
      content: skill.content,
      ...(Object.keys(files).length ? { files } : {}),
    });
  }
  return out;
}

export async function loadDaemonTurnContext(
  deps: {
    prisma: PrismaClient;
    artifacts?: ArtifactStore;
    secrets?: SecretStore;
  },
  input: {
    runId: string;
    botId: string;
    spaceId: string;
    userId: string;
    leaseOwner?: string;
    leaseFence?: number;
    signal?: AbortSignal;
  },
): Promise<DaemonTurnContext> {
  const [run, bot, mcp, skills] = await Promise.all([
    deps.prisma.run.findUnique({
      where: { id: input.runId },
      select: {
        threadId: true,
        ticketId: true,
        task: { select: { prompt: true } },
        thread: { select: { id: true, groupId: true } },
        sourceMessage: { select: { id: true, seq: true, role: true, botId: true, blocks: true } },
      },
    }),
    deps.prisma.bot?.findFirst
      ? deps.prisma.bot.findFirst({
          where: { id: input.botId, spaceId: input.spaceId },
          select: { name: true, description: true, instructions: true },
        })
      : Promise.resolve(null),
    loadTurnMcpServers(deps.prisma, deps.secrets, input),
    loadTurnSkills(deps.prisma, input),
  ]);

  const selfName = bot?.name?.trim() || "Bot";
  const groupId = run?.thread?.groupId ?? null;
  const threadId = run?.thread?.id ?? run?.threadId;
  const botNameMap = new Map<string, string>([[input.botId, selfName]]);

  let groupSystemContext: string | undefined;
  let groupHistoryText: string | undefined;
  if (groupId && typeof deps.prisma.chatGroup?.findUnique === "function") {
    const groupRow = await deps.prisma.chatGroup
      .findUnique({
        where: { id: groupId },
        select: {
          members: {
            where: { bot: { archivedAt: null } },
            select: { bot: { select: { id: true, name: true } } },
          },
        },
      })
      .catch(() => null);
    for (const member of groupRow?.members ?? []) {
      if (member.bot?.id && member.bot.name) {
        botNameMap.set(member.bot.id, member.bot.name);
      }
    }
    const [ctxText, historyText] = await Promise.all([
      loadGroupContext(deps.prisma, groupId, { id: input.botId, name: selfName }).catch(
        () => undefined,
      ),
      threadId
        ? loadGroupIncrementalHistory(deps.prisma, {
            threadId,
            botId: input.botId,
            selfName,
            beforeSeq: run?.sourceMessage?.seq,
            botNameMap,
          })
        : Promise.resolve(undefined),
    ]);
    groupSystemContext = ctxText;
    groupHistoryText = historyText;
  } else if (!groupId && typeof deps.prisma.chatGroup?.findMany === "function") {
    groupSystemContext = await loadBotGroupDirectory(deps.prisma, {
      botId: input.botId,
      spaceId: input.spaceId,
    }).catch(() => undefined);
  }

  const blocks = Array.isArray(run?.sourceMessage?.blocks) ? run.sourceMessage.blocks : [];
  const extractedSource = extractBlockText(blocks, botNameMap);
  const prompt = run?.task?.prompt?.trim() ?? "";
  let triggerText = prompt || extractedSource.text;

  // Claim any pending steering messages attached to this run (e.g. `follow_up` runs created
  // when the user sent messages while a previous daemon turn was still running). Marking them
  // claimed ensures `finalizeRun` deletes them on completion instead of re-spawning follow-ups.
  if (
    threadId &&
    input.leaseOwner &&
    typeof input.leaseFence === "number" &&
    typeof deps.prisma.$transaction === "function" &&
    typeof deps.prisma.steeringMessage?.findMany === "function"
  ) {
    const claimedSteering = await claimSteering(deps.prisma, {
      runId: input.runId,
      threadId,
      botId: input.botId,
      leaseOwner: input.leaseOwner,
      leaseFence: input.leaseFence,
      seenIds: [],
    }).catch(() => []);
    if (claimedSteering.length > 0) {
      const steeringText = claimedSteering
        .map((item) => item.text.trim())
        .filter(Boolean)
        .join("\n\n");
      if (steeringText) {
        if (!triggerText || triggerText === STEERING_CONTINUATION_PROMPT) {
          triggerText = steeringText;
        } else {
          triggerText = `${triggerText}\n\n${steeringText}`;
        }
      }
    }
  }

  if (extractedSource.handoffFromBotId && triggerText) {
    const fromName =
      botNameMap.get(extractedSource.handoffFromBotId) || extractedSource.handoffFromBotId;
    if (!triggerText.startsWith("[Handoff ")) {
      triggerText = `[Handoff from ${fromName} (id: ${extractedSource.handoffFromBotId}) to you]:\n${triggerText}`;
    }
  } else if (
    !groupId &&
    extractedSource.botMsg &&
    !triggerText.startsWith(BOT_MESSAGE_WAKE_CUE)
  ) {
    triggerText = buildBotMessageWakePrompt({
      from: {
        id: extractedSource.botMsg.fromBotId,
        name: extractedSource.botMsg.fromBotName,
      },
      text: extractedSource.botMsg.text || triggerText,
      intent: extractedSource.botMsg.intent,
    });
  }

  let activeTicket: { ref: string; contextText: string } | undefined;
  let referencedTicketsText: string | undefined;
  if (run?.ticketId) {
    activeTicket = await loadActiveTicketContext(deps.prisma, {
      ticketId: run.ticketId,
      spaceId: input.spaceId,
    });
  } else if (triggerText && typeof deps.prisma.board?.findUnique === "function") {
    referencedTicketsText = await loadAgentTicketContext(
      { prisma: deps.prisma },
      { spaceId: input.spaceId, text: triggerText },
    ).catch(() => undefined);
  }

  const promptSections: string[] = [];
  if (activeTicket) promptSections.push(activeTicket.contextText);
  if (referencedTicketsText) promptSections.push(referencedTicketsText);
  if (groupHistoryText) promptSections.push(groupHistoryText);
  promptSections.push(
    groupHistoryText || activeTicket
      ? `Current message for you:\n${triggerText}`
      : triggerText,
  );
  const text = promptSections.filter(Boolean).join("\n\n");

  const systemParts = [buildBotSystemPrompt(bot), groupSystemContext].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  const system = systemParts.length ? systemParts.join("\n\n") : undefined;

  const images: DaemonTurnImage[] = [];
  if (deps.artifacts && blocks.length) {
    const baseContext = createAdapterContext(
      { spaceId: input.spaceId, userId: input.userId },
      input.botId,
      input.runId,
    );
    const adapterContext = input.signal ? { ...baseContext, signal: input.signal } : baseContext;
    for (const block of blocks) {
      if (images.length >= MAX_TURN_IMAGES) break;
      if (
        !block ||
        typeof block !== "object" ||
        !("kind" in block) ||
        block.kind !== "image" ||
        !("artifactId" in block) ||
        typeof block.artifactId !== "string"
      ) {
        continue;
      }
      let storageKey = block.artifactId;
      let resolvedMime =
        "mimeType" in block && typeof block.mimeType === "string" && block.mimeType
          ? block.mimeType
          : "image/png";
      if (deps.prisma.artifact?.findFirst) {
        const artifactRow = await deps.prisma.artifact.findFirst({
          where: { id: block.artifactId, spaceId: input.spaceId },
          select: { storageKey: true, mimeType: true },
        });
        if (!artifactRow?.storageKey) continue;
        storageKey = artifactRow.storageKey;
        if (artifactRow.mimeType) resolvedMime = artifactRow.mimeType;
      }
      try {
        const bytes = await deps.artifacts.get(storageKey, adapterContext);
        if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) continue;
        images.push({ mime: resolvedMime, data: Buffer.from(bytes).toString("base64") });
      } catch (error) {
        getLogger().warn("daemon turn image load skipped", {
          runId: input.runId,
          artifactId: block.artifactId,
          error,
        });
      }
    }
  }

  return {
    text,
    system,
    ...(activeTicket?.ref ? { ticketRef: activeTicket.ref } : {}),
    images,
    mcp,
    skills,
  };
}
