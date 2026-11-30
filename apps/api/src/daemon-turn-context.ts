import type { ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { BUILTIN_AGENT_SKILLS } from "@rakazo/adapters";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { personalOrOrganizationItemIn, serverSecretIn } from "@rakazo/db";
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
const RESERVED_MCP_SLUGS = new Set(["rakazo"]);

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
    signal?: AbortSignal;
  },
): Promise<DaemonTurnContext> {
  const [run, bot, mcp, skills] = await Promise.all([
    deps.prisma.run.findUnique({
      where: { id: input.runId },
      select: {
        task: { select: { prompt: true } },
        sourceMessage: { select: { blocks: true } },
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

  const blocks = Array.isArray(run?.sourceMessage?.blocks) ? run.sourceMessage.blocks : [];
  const prompt = run?.task?.prompt.trim();
  const text =
    prompt ||
    blocks
      .flatMap((block) =>
        block &&
        typeof block === "object" &&
        "kind" in block &&
        block.kind === "text" &&
        "text" in block
          ? [String(block.text)]
          : [],
      )
      .join("\n");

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
    system: buildBotSystemPrompt(bot),
    images,
    mcp,
    skills,
  };
}
