import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import {
  findConnectedModelCredential,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  parseModelSecret,
  refreshExpiredModelCredential,
  resolveMemberMainModel,
  selectedOrganizationModelConnection,
  type StoredModelSecret,
} from "@rakazo/adapters";
import { canonicalPiProviderId, usableModelId } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { recordUsage, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";

export type DaemonModelProtocol = "anthropic" | "openai" | "google";

export interface DaemonModelProxyUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface DaemonModelProxyGrant {
  token: string;
  protocol: DaemonModelProtocol;
  provider: string;
  modelId: string;
  upstreamBaseUrl: string;
  headers: Record<string, string>;
  spaceId?: string;
  userId?: string;
  botId?: string;
  runId?: string;
  expiresAt: number;
}

export interface DaemonTurnModelInjection {
  ok: true;
  provider: string;
  protocol: DaemonModelProtocol;
  model: string;
  env: Record<string, string>;
  openCodeConfig?: Record<string, unknown>;
  revoke: () => void;
}

export interface DaemonTurnModelError {
  ok: false;
  error: string;
}

export type DaemonTurnModelResult = DaemonTurnModelInjection | DaemonTurnModelError;

const DEFAULT_GRANT_TTL_MS = 2 * 60 * 60 * 1000; // 2h safety cap; revoked immediately on turn end.

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "origin",
  "referer",
  "x-forwarded-for",
  "x-real-ip",
]);

const ALLOWED_POST_PATHS = [
  /^\/(v1\/)?messages(\/count_tokens)?$/,
  /^\/(v1\/)?chat\/completions$/,
  /^\/(v1\/)?completions$/,
  /^\/(v1\/)?responses$/,
  /^\/(v1\/)?embeddings$/,
  /^\/(v1beta\/)?models\/[a-zA-Z0-9._-]+:(generateContent|streamGenerateContent|countTokens)$/,
];

const ALLOWED_GET_PATHS = [/^\/(v1\/|v1beta\/)?models(\/[a-zA-Z0-9._-]+)?$/];

export function isAllowedModelProxyRequest(method: string, restPath: string): boolean {
  if (
    !restPath.startsWith("/") ||
    restPath.includes("..") ||
    restPath.includes("\\") ||
    restPath.includes("//") ||
    /%2e/i.test(restPath) ||
    /%2f/i.test(restPath)
  ) {
    return false;
  }
  const upper = method.toUpperCase();
  if (upper === "POST") {
    return ALLOWED_POST_PATHS.some((re) => re.test(restPath));
  }
  if (upper === "GET") {
    return ALLOWED_GET_PATHS.some((re) => re.test(restPath));
  }
  return false;
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function defaultUpstreamForProvider(provider: string): {
  protocol: DaemonModelProtocol;
  baseUrl: string;
} | null {
  const canonical = canonicalPiProviderId(provider).toLowerCase();
  if (canonical === "anthropic") {
    return { protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1" };
  }
  if (canonical === "openai" || canonical === "openai-codex") {
    return { protocol: "openai", baseUrl: "https://api.openai.com/v1" };
  }
  if (canonical === "openrouter") {
    return { protocol: "openai", baseUrl: "https://openrouter.ai/api/v1" };
  }
  if (canonical === "deepseek") {
    return { protocol: "openai", baseUrl: "https://api.deepseek.com/v1" };
  }
  if (canonical === "xai" || canonical === "grok") {
    return { protocol: "openai", baseUrl: "https://api.x.ai/v1" };
  }
  if (canonical === "groq") {
    return { protocol: "openai", baseUrl: "https://api.groq.com/openai/v1" };
  }
  if (canonical === "mistral") {
    return { protocol: "openai", baseUrl: "https://api.mistral.ai/v1" };
  }
  if (canonical === "minimax") {
    return { protocol: "openai", baseUrl: "https://api.minimax.io/v1" };
  }
  if (canonical === "moonshot" || canonical === "kimi") {
    return { protocol: "openai", baseUrl: "https://api.moonshot.ai/v1" };
  }
  if (canonical === "google" || canonical === "gemini" || canonical === "google-gemini-cli") {
    return { protocol: "google", baseUrl: "https://generativelanguage.googleapis.com/v1beta" };
  }
  return null;
}

function resolveUpstreamFromSecret(
  provider: string,
  secret: StoredModelSecret,
): { protocol: DaemonModelProtocol; baseUrl: string; headers: Record<string, string> } | null {
  if (secret.kind === "openai_compatible") {
    const baseUrl = normalizeBaseUrl(secret.baseUrl);
    if (!baseUrl) return null;
    const protocol: DaemonModelProtocol =
      secret.apiProtocol === "anthropic-messages" ? "anthropic" : "openai";
    const headers: Record<string, string> = { ...(secret.headers ?? {}) };
    if (secret.apiKey) {
      if (protocol === "anthropic") {
        headers["x-api-key"] = secret.apiKey;
      } else {
        headers.Authorization = `Bearer ${secret.apiKey}`;
      }
    }
    return { protocol, baseUrl, headers };
  }

  const defaults = defaultUpstreamForProvider(provider);
  if (!defaults) return null;

  if (secret.kind === "api_key") {
    const headers: Record<string, string> = {};
    if (defaults.protocol === "anthropic") {
      headers["x-api-key"] = secret.key;
    } else if (defaults.protocol === "google") {
      headers["x-goog-api-key"] = secret.key;
    } else {
      headers.Authorization = `Bearer ${secret.key}`;
    }
    return { ...defaults, headers };
  }

  if (secret.kind === "oauth" && !secret.reconnectRequired) {
    const access = secret.credential?.access;
    if (!access) return null;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${access}`,
    };
    return { ...defaults, headers };
  }

  return null;
}

export function resolveEnvFallbackUpstream(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): { protocol: DaemonModelProtocol; baseUrl: string; headers: Record<string, string> } | null {
  const canonical = canonicalPiProviderId(provider).toLowerCase();
  if (canonical === "anthropic" && env.ANTHROPIC_API_KEY?.trim()) {
    return {
      protocol: "anthropic",
      baseUrl: normalizeBaseUrl(env.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1"),
      headers: { "x-api-key": env.ANTHROPIC_API_KEY.trim() },
    };
  }
  if ((canonical === "openai" || canonical === "openai-codex") && env.OPENAI_API_KEY?.trim()) {
    return {
      protocol: "openai",
      baseUrl: normalizeBaseUrl(env.OPENAI_BASE_URL || "https://api.openai.com/v1"),
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY.trim()}` },
    };
  }
  if ((canonical === "google" || canonical === "gemini") && env.GEMINI_API_KEY?.trim()) {
    return {
      protocol: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      headers: { "x-goog-api-key": env.GEMINI_API_KEY.trim() },
    };
  }
  return null;
}

export function checkCliProtocolCompatibility(
  agent: string,
  protocol: DaemonModelProtocol,
  provider: string,
  modelId: string,
): string | null {
  const normalized = agent.trim().toLowerCase();
  if (normalized === "opencode" || normalized === "pi") {
    return null;
  }
  if (normalized === "claude") {
    if (protocol !== "anthropic") {
      return `当前模型（${provider}/${modelId}）使用 ${protocol} 协议，与 claude CLI 不兼容。请在「设置 → 模型」切换为 Anthropic 协议模型，或将 Bot 运行时切换为 opencode。`;
    }
    return null;
  }
  if (normalized === "codex") {
    if (protocol !== "openai") {
      return `当前模型（${provider}/${modelId}）使用 ${protocol} 协议，与 codex CLI 不兼容。请在「设置 → 模型」切换为 OpenAI 协议模型，或将 Bot 运行时切换为 opencode。`;
    }
    return null;
  }
  return null;
}

export function buildCliProxyConfig(input: {
  agent: string;
  protocol: DaemonModelProtocol;
  modelId: string;
  proxyBaseUrl: string;
  turnToken: string;
}): {
  model: string;
  env: Record<string, string>;
  openCodeConfig?: Record<string, unknown>;
} {
  const normalized = input.agent.trim().toLowerCase();
  const base = normalizeBaseUrl(input.proxyBaseUrl);

  if (normalized === "opencode") {
    const npmPkg =
      input.protocol === "anthropic"
        ? "@ai-sdk/anthropic"
        : input.protocol === "google"
          ? "@ai-sdk/google"
          : "@ai-sdk/openai-compatible";
    return {
      model: `rakazo/${input.modelId}`,
      env: {},
      openCodeConfig: {
        model: `rakazo/${input.modelId}`,
        small_model: `rakazo/${input.modelId}`,
        provider: {
          rakazo: {
            npm: npmPkg,
            name: "Rakazo",
            options: {
              baseURL: base,
              apiKey: input.turnToken,
            },
            models: {
              [input.modelId]: {
                name: input.modelId,
              },
            },
          },
        },
      },
    };
  }

  if (normalized === "claude") {
    // Claude Code appends /v1/messages to ANTHROPIC_BASE_URL.
    const claudeBase = base.endsWith("/v1") ? base.slice(0, -3) : base;
    return {
      model: input.modelId,
      env: {
        ANTHROPIC_BASE_URL: claudeBase,
        ANTHROPIC_API_KEY: input.turnToken,
      },
    };
  }

  if (normalized === "codex") {
    return {
      model: input.modelId,
      env: {
        OPENAI_BASE_URL: base,
        OPENAI_API_KEY: input.turnToken,
      },
    };
  }

  if (input.protocol === "anthropic") {
    const claudeBase = base.endsWith("/v1") ? base.slice(0, -3) : base;
    return {
      model: input.modelId,
      env: {
        ANTHROPIC_BASE_URL: claudeBase,
        ANTHROPIC_API_KEY: input.turnToken,
      },
    };
  }
  if (input.protocol === "google") {
    return {
      model: input.modelId,
      env: {
        GOOGLE_GENERATIVE_AI_API_KEY: input.turnToken,
        GEMINI_API_KEY: input.turnToken,
      },
    };
  }
  return {
    model: input.modelId,
    env: {
      OPENAI_BASE_URL: base,
      OPENAI_API_KEY: input.turnToken,
    },
  };
}

const STATELESS_TOKEN_PREFIX = "rmp1_";

function deriveProxyCipherKey(signingKey: string | Buffer): Buffer {
  return createHash("sha256")
    .update("rakazo:daemon-model-proxy:v1:")
    .update(signingKey)
    .digest();
}

function sealStatelessGrant(
  key: Buffer,
  payload: Omit<DaemonModelProxyGrant, "token"> & { jti: string },
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${STATELESS_TOKEN_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64url")}`;
}

function openStatelessGrant(
  key: Buffer,
  token: string,
): (DaemonModelProxyGrant & { jti: string }) | null {
  if (!token.startsWith(STATELESS_TOKEN_PREFIX)) return null;
  try {
    const raw = Buffer.from(token.slice(STATELESS_TOKEN_PREFIX.length), "base64url");
    if (raw.length < 12 + 16 + 2) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decoded = JSON.parse(
      Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"),
    ) as Partial<DaemonModelProxyGrant & { jti: string }>;
    if (
      typeof decoded.jti !== "string" ||
      typeof decoded.protocol !== "string" ||
      typeof decoded.provider !== "string" ||
      typeof decoded.modelId !== "string" ||
      typeof decoded.upstreamBaseUrl !== "string" ||
      !decoded.headers ||
      typeof decoded.headers !== "object" ||
      typeof decoded.expiresAt !== "number"
    ) {
      return null;
    }
    return {
      jti: decoded.jti,
      token,
      protocol: decoded.protocol as DaemonModelProtocol,
      provider: decoded.provider,
      modelId: decoded.modelId,
      upstreamBaseUrl: decoded.upstreamBaseUrl,
      headers: decoded.headers,
      spaceId: decoded.spaceId,
      userId: decoded.userId,
      botId: decoded.botId,
      runId: decoded.runId,
      expiresAt: decoded.expiresAt,
    };
  } catch {
    return null;
  }
}

export function createDaemonModelProxy(options?: { signingKey?: string | Buffer }) {
  const cipherKey = options?.signingKey ? deriveProxyCipherKey(options.signingKey) : null;
  const grants = new Map<string, DaemonModelProxyGrant>();
  const revokedJtis = new Map<string, number>();

  function sweepExpired() {
    const now = Date.now();
    for (const [token, grant] of grants.entries()) {
      if (grant.expiresAt <= now) grants.delete(token);
    }
    for (const [jti, expiresAt] of revokedJtis.entries()) {
      if (expiresAt <= now) revokedJtis.delete(jti);
    }
  }

  function issueGrant(input: Omit<DaemonModelProxyGrant, "token" | "expiresAt">): {
    token: string;
    revoke: () => void;
  } {
    sweepExpired();
    const expiresAt = Date.now() + DEFAULT_GRANT_TTL_MS;
    const jti = randomBytes(12).toString("hex");
    const token = cipherKey
      ? sealStatelessGrant(cipherKey, { ...input, expiresAt, jti })
      : `rmp_${randomBytes(24).toString("hex")}`;
    grants.set(token, {
      ...input,
      token,
      expiresAt,
    });
    return {
      token,
      revoke: () => {
        grants.delete(token);
        if (cipherKey) revokedJtis.set(jti, expiresAt);
      },
    };
  }

  function lookupGrant(token: string): DaemonModelProxyGrant | null {
    const now = Date.now();
    const grant = grants.get(token);
    if (grant) {
      if (grant.expiresAt <= now) {
        grants.delete(token);
        return null;
      }
      return grant;
    }
    if (!cipherKey) return null;
    const opened = openStatelessGrant(cipherKey, token);
    if (!opened || opened.expiresAt <= now || revokedJtis.has(opened.jti)) {
      return null;
    }
    return opened;
  }

  async function resolveTurnModel(
    deps: {
      prisma: PrismaClient;
      secrets: SecretStore;
      proxyOrigin: string;
    },
    input: {
      botId: string;
      spaceId: string;
      userId: string;
      runId?: string;
      agent: string;
    },
  ): Promise<DaemonTurnModelResult> {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId },
      select: {
        modelProvider: true,
        modelId: true,
      },
    });

    let provider: string | null = null;
    let modelId: string | null = null;
    let secretCiphertext: string | null = null;
    let secretRecordId: string | null = null;
    let canRefreshUserOAuth = false;

    const loadUserSecretRow = async (secretId: string) => {
      const row = await deps.prisma.secret.findFirst({
        where: { id: secretId, userId: input.userId, spaceId: null },
        select: { id: true, ciphertext: true },
      });
      return row ?? null;
    };

    if (bot?.modelProvider && usableModelId(bot.modelId)) {
      provider = bot.modelProvider;
      modelId = usableModelId(bot.modelId);
      const cred = await findConnectedModelCredential(
        deps.prisma,
        deps.secrets,
        { userId: input.userId, spaceId: input.spaceId },
        provider,
        modelId!,
      );
      if (cred) {
        const secretRow = await loadUserSecretRow(cred.secretId);
        if (secretRow) {
          secretCiphertext = secretRow.ciphertext;
          secretRecordId = secretRow.id;
          canRefreshUserOAuth = true;
        }
      }
    }

    if (!provider || !modelId || !secretCiphertext) {
      const main = await resolveMemberMainModel(
        { prisma: deps.prisma, secretStore: deps.secrets },
        { userId: input.userId, spaceId: input.spaceId },
      );
      if (main?.provider && usableModelId(main.modelId)) {
        provider = main.provider;
        modelId = usableModelId(main.modelId);
        if (main.organizationConnectionId) {
          const orgConn = await selectedOrganizationModelConnection(
            deps.prisma,
            { userId: input.userId, spaceId: input.spaceId },
            `${ORGANIZATION_MODEL_CONNECTION_PREFIX}${main.organizationConnectionId}`,
            provider,
            modelId!,
          );
          if (orgConn) {
            secretCiphertext = orgConn.ciphertext;
            secretRecordId = orgConn.secretId;
            canRefreshUserOAuth = false;
          }
        } else if (main.credential) {
          const secretRow = await loadUserSecretRow(main.credential.secretId);
          if (secretRow) {
            secretCiphertext = secretRow.ciphertext;
            secretRecordId = secretRow.id;
            canRefreshUserOAuth = true;
          }
        }
      }
    }

    if (!provider || !modelId) {
      return {
        ok: false,
        error: "尚未在「设置 → 模型」中配置默认模型，请先添加模型连接后再使用云沙箱或模型代理。",
      };
    }

    let upstream: {
      protocol: DaemonModelProtocol;
      baseUrl: string;
      headers: Record<string, string>;
    } | null = null;

    if (secretCiphertext && secretRecordId) {
      try {
        let plaintext = await deps.secrets.load(secretCiphertext, {
          recordId: secretRecordId,
        });
        let secret = parseModelSecret(plaintext);
        if (
          secret.kind === "oauth" &&
          !secret.reconnectRequired &&
          canRefreshUserOAuth &&
          typeof secret.credential?.expires === "number" &&
          secret.credential.expires <= Date.now() + 60_000
        ) {
          await refreshExpiredModelCredential(
            deps.prisma,
            deps.secrets,
            { userId: input.userId, spaceId: input.spaceId },
            secretRecordId,
            provider,
          ).catch(() => undefined);
          const freshRow = await loadUserSecretRow(secretRecordId);
          if (freshRow) {
            plaintext = await deps.secrets.load(freshRow.ciphertext, {
              recordId: freshRow.id,
            });
            secret = parseModelSecret(plaintext);
          }
        }
        upstream = resolveUpstreamFromSecret(provider, secret);
      } catch (error) {
        getLogger().warn("daemon model proxy failed to load model secret", {
          provider,
          modelId,
          error,
        });
      }
    }

    if (!upstream) {
      upstream = resolveEnvFallbackUpstream(provider);
    }

    if (!upstream) {
      return {
        ok: false,
        error: `无法解析模型（${provider}/${modelId}）的可用凭据，请前往「设置 → 模型」检查或重新连接。`,
      };
    }

    const compatError = checkCliProtocolCompatibility(
      input.agent,
      upstream.protocol,
      provider,
      modelId,
    );
    if (compatError) {
      return { ok: false, error: compatError };
    }

    const { token, revoke } = issueGrant({
      protocol: upstream.protocol,
      provider,
      modelId,
      upstreamBaseUrl: upstream.baseUrl,
      headers: upstream.headers,
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      runId: input.runId,
    });

    const origin = normalizeBaseUrl(deps.proxyOrigin);
    const proxyBaseUrl =
      upstream.protocol === "anthropic"
        ? `${origin}/api/daemon-model-proxy/${token}/v1`
        : `${origin}/api/daemon-model-proxy/${token}`;

    const cliConfig = buildCliProxyConfig({
      agent: input.agent,
      protocol: upstream.protocol,
      modelId,
      proxyBaseUrl,
      turnToken: token,
    });

    return {
      ok: true,
      provider,
      protocol: upstream.protocol,
      model: cliConfig.model,
      env: cliConfig.env,
      openCodeConfig: cliConfig.openCodeConfig,
      revoke,
    };
  }

  return {
    issueGrant,
    lookupGrant,
    resolveTurnModel,
  };
}

export type DaemonModelProxy = ReturnType<typeof createDaemonModelProxy>;

export function accumulateUsageFromPayload(
  acc: DaemonModelProxyUsage,
  payload: unknown,
): void {
  if (!payload || typeof payload !== "object") return;
  const obj = payload as Record<string, unknown>;

  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

  // Anthropic message_start: { message: { usage: { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } } }
  const msgUsage =
    obj.message && typeof obj.message === "object"
      ? (obj.message as Record<string, unknown>).usage
      : undefined;
  const rawUsage =
    (obj.usage && typeof obj.usage === "object"
      ? (obj.usage as Record<string, unknown>)
      : undefined) ??
    (msgUsage && typeof msgUsage === "object" ? (msgUsage as Record<string, unknown>) : undefined);

  if (rawUsage) {
    const inTok = num(rawUsage.input_tokens) || num(rawUsage.prompt_tokens);
    const outTok = num(rawUsage.output_tokens) || num(rawUsage.completion_tokens);
    const cacheRead = num(rawUsage.cache_read_input_tokens);
    const cacheWrite = num(rawUsage.cache_creation_input_tokens);
    if (inTok > acc.inputTokens) acc.inputTokens = inTok;
    if (outTok > acc.outputTokens) acc.outputTokens = outTok;
    if (cacheRead > acc.cacheReadTokens) acc.cacheReadTokens = cacheRead;
    if (cacheWrite > acc.cacheWriteTokens) acc.cacheWriteTokens = cacheWrite;
  }

  // OpenAI Responses API: { response: { usage: { input_tokens, output_tokens } } }
  const respUsage =
    obj.response && typeof obj.response === "object"
      ? (obj.response as Record<string, unknown>).usage
      : undefined;
  if (respUsage && typeof respUsage === "object") {
    const ru = respUsage as Record<string, unknown>;
    const inTok = num(ru.input_tokens) || num(ru.prompt_tokens);
    const outTok = num(ru.output_tokens) || num(ru.completion_tokens);
    if (inTok > acc.inputTokens) acc.inputTokens = inTok;
    if (outTok > acc.outputTokens) acc.outputTokens = outTok;
  }

  // Google Gemini: { usageMetadata: { promptTokenCount, candidatesTokenCount } }
  const geminiUsage =
    obj.usageMetadata && typeof obj.usageMetadata === "object"
      ? (obj.usageMetadata as Record<string, unknown>)
      : undefined;
  if (geminiUsage) {
    const inTok = num(geminiUsage.promptTokenCount);
    const outTok = num(geminiUsage.candidatesTokenCount);
    if (inTok > acc.inputTokens) acc.inputTokens = inTok;
    if (outTok > acc.outputTokens) acc.outputTokens = outTok;
  }
}

export function createUsageTapStream(
  contentType: string,
  onUsage: (usage: DaemonModelProxyUsage) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const isSse = contentType.toLowerCase().includes("text/event-stream");
  const isJson = contentType.toLowerCase().includes("application/json");
  const decoder = new TextDecoder();
  const usage: DaemonModelProxyUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let lineBuffer = "";
  let jsonChunks = "";
  const MAX_JSON_TAP_CHARS = 512 * 1024;
  const MAX_SSE_LINE_CHARS = 256 * 1024;

  function processSseLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      accumulateUsageFromPayload(usage, JSON.parse(data));
    } catch {
      // ignore partial/non-JSON SSE frames
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (isSse) {
        lineBuffer += decoder.decode(chunk, { stream: true });
        if (lineBuffer.length > MAX_SSE_LINE_CHARS) {
          const lastNewline = lineBuffer.lastIndexOf("\n");
          lineBuffer = lastNewline >= 0 ? lineBuffer.slice(lastNewline + 1) : "";
          if (lineBuffer.length > MAX_SSE_LINE_CHARS) {
            lineBuffer = "";
          }
        }
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) processSseLine(line);
      } else if (isJson && jsonChunks.length < MAX_JSON_TAP_CHARS) {
        jsonChunks += decoder.decode(chunk, { stream: true });
      }
    },
    flush() {
      if (isSse) {
        lineBuffer += decoder.decode();
        if (lineBuffer) processSseLine(lineBuffer);
      } else if (isJson && jsonChunks) {
        jsonChunks += decoder.decode();
        try {
          accumulateUsageFromPayload(usage, JSON.parse(jsonChunks));
        } catch {
          // ignore
        }
      }
      if (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cacheReadTokens > 0) {
        onUsage(usage);
      }
    },
  });
}

export function mountDaemonModelProxyRoutes(
  app: Hono,
  proxy: DaemonModelProxy,
  options?: {
    prisma?: PrismaClient;
    onUsageRecorded?: (entry: {
      grant: DaemonModelProxyGrant;
      usage: DaemonModelProxyUsage;
    }) => void;
  },
) {
  app.all("/api/daemon-model-proxy/:turnToken/*", async (c) => {
    const turnToken = c.req.param("turnToken");
    const grant = proxy.lookupGrant(turnToken);
    if (!grant) {
      return c.json({ error: { message: "Model proxy token expired or invalid" } }, 401);
    }

    const url = new URL(c.req.url);
    const prefix = `/api/daemon-model-proxy/${turnToken}`;
    let restPath = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
    if (!restPath.startsWith("/")) restPath = `/${restPath}`;
    const method = c.req.method.toUpperCase();
    if (!isAllowedModelProxyRequest(method, restPath)) {
      return c.json({ error: { message: "Model proxy endpoint or method not allowed" } }, 403);
    }
    // Avoid double /v1 when both upstreamBaseUrl and client path include /v1.
    if (grant.upstreamBaseUrl.endsWith("/v1") && restPath.startsWith("/v1/")) {
      restPath = restPath.slice(3);
    }
    const targetUrl = `${grant.upstreamBaseUrl}${restPath}${url.search}`;

    const headers = new Headers();
    c.req.raw.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        headers.set(key, value);
      }
    });
    for (const [key, value] of Object.entries(grant.headers)) {
      headers.set(key, value);
    }
    if (grant.protocol === "anthropic" && !headers.has("anthropic-version")) {
      headers.set("anthropic-version", "2023-06-01");
    }

    const hasBody = method !== "GET" && method !== "HEAD";
    const body = hasBody ? await c.req.arrayBuffer() : undefined;

    try {
      const upstreamRes = await fetch(targetUrl, {
        method,
        headers,
        body: body && body.byteLength > 0 ? body : undefined,
        signal: c.req.raw.signal,
      });

      const resHeaders = new Headers();
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection" || lower === "content-encoding") {
          return;
        }
        resHeaders.set(key, value);
      });

      if (upstreamRes.status >= 400) {
        const errText = await upstreamRes.text().catch(() => "");
        let reqModel: unknown;
        if (body && body.byteLength > 0) {
          try {
            reqModel = (JSON.parse(new TextDecoder().decode(body)) as { model?: unknown }).model;
          } catch {
            // ignore non-json
          }
        }
        getLogger().warn("daemon model proxy upstream returned error", {
          provider: grant.provider,
          grantModelId: grant.modelId,
          requestModel: reqModel,
          targetUrl,
          status: upstreamRes.status,
          bodyPreview: errText.slice(0, 500),
        });
        return new Response(errText, {
          status: upstreamRes.status,
          headers: resHeaders,
        });
      }

      const resContentType = upstreamRes.headers.get("content-type") ?? "";
      const shouldTapUsage =
        method === "POST" &&
        upstreamRes.body !== null &&
        (options?.prisma !== undefined || options?.onUsageRecorded !== undefined);

      const responseBody =
        shouldTapUsage && upstreamRes.body
          ? upstreamRes.body.pipeThrough(
              createUsageTapStream(resContentType, (usage) => {
                options?.onUsageRecorded?.({ grant, usage });
                const prisma = options?.prisma;
                if (
                  prisma &&
                  grant.spaceId &&
                  grant.userId &&
                  typeof prisma.$transaction === "function"
                ) {
                  const inputTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
                  const outputTokens = usage.outputTokens;
                  void runAsSystem("record daemon model proxy usage", () =>
                    recordUsage(
                      prisma,
                      {
                        type: "usage",
                        provider: grant.provider,
                        model: grant.modelId,
                        inputTokens,
                        outputTokens,
                        totalTokens: inputTokens + outputTokens,
                        callId: `${grant.token}:${randomBytes(6).toString("hex")}`,
                      },
                      {
                        fundingSource: "customer",
                        spaceId: grant.spaceId!,
                        userId: grant.userId!,
                        botId: grant.botId,
                        runId: grant.runId,
                      },
                    ),
                  ).catch((err) => {
                    getLogger().debug("daemon model proxy usage record skipped", { err });
                  });
                }
              }),
            )
          : upstreamRes.body;

      return new Response(responseBody, {
        status: upstreamRes.status,
        headers: resHeaders,
      });
    } catch (error) {
      getLogger().warn("daemon model proxy upstream request failed", {
        provider: grant.provider,
        modelId: grant.modelId,
        targetUrl,
        error,
      });
      return c.json({ error: { message: "Upstream model request failed" } }, 502);
    }
  });
}
