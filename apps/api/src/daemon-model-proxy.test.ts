import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCliProxyConfig,
  checkCliProtocolCompatibility,
  createDaemonModelProxy,
  isAllowedModelProxyRequest,
  mountDaemonModelProxyRoutes,
} from "./daemon-model-proxy.js";

describe("daemon-model-proxy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks CLI protocol compatibility without silent translation", () => {
    expect(checkCliProtocolCompatibility("opencode", "anthropic", "anthropic", "claude-sonnet-4-5")).toBeNull();
    expect(checkCliProtocolCompatibility("opencode", "openai", "openai", "gpt-4o")).toBeNull();
    expect(checkCliProtocolCompatibility("opencode", "google", "google", "gemini-2.5-pro")).toBeNull();

    expect(checkCliProtocolCompatibility("claude", "anthropic", "anthropic", "claude-sonnet-4-5")).toBeNull();
    const claudeMismatch = checkCliProtocolCompatibility("claude", "openai", "openai", "gpt-4o");
    expect(claudeMismatch).toContain("不兼容");
    expect(claudeMismatch).toContain("opencode");

    expect(checkCliProtocolCompatibility("codex", "openai", "openai", "gpt-5")).toBeNull();
    const codexMismatch = checkCliProtocolCompatibility("codex", "anthropic", "anthropic", "claude-sonnet-4-5");
    expect(codexMismatch).toContain("不兼容");
    expect(codexMismatch).toContain("opencode");
  });

  it("builds CLI proxy config for opencode, claude, and codex", () => {
    const oc = buildCliProxyConfig({
      agent: "opencode",
      protocol: "openai",
      modelId: "deepseek-chat",
      proxyBaseUrl: "http://host.docker.internal:3100/api/daemon-model-proxy/tok-1",
      turnToken: "tok-1",
    });
    expect(oc.model).toBe("rakazo/deepseek-chat");
    expect(oc.openCodeConfig).toEqual({
      model: "rakazo/deepseek-chat",
      small_model: "rakazo/deepseek-chat",
      provider: {
        rakazo: {
          npm: "@ai-sdk/openai-compatible",
          name: "Rakazo",
          options: {
            baseURL: "http://host.docker.internal:3100/api/daemon-model-proxy/tok-1",
            apiKey: "tok-1",
          },
          models: {
            "deepseek-chat": { name: "deepseek-chat" },
          },
        },
      },
    });

    const cl = buildCliProxyConfig({
      agent: "claude",
      protocol: "anthropic",
      modelId: "claude-sonnet-4-5",
      proxyBaseUrl: "http://127.0.0.1:3100/api/daemon-model-proxy/tok-2/v1",
      turnToken: "tok-2",
    });
    expect(cl.model).toBe("claude-sonnet-4-5");
    expect(cl.env).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3100/api/daemon-model-proxy/tok-2",
      ANTHROPIC_API_KEY: "tok-2",
    });
  });

  it("forwards authenticated requests with real upstream credentials and rejects revoked tokens", async () => {
    const proxy = createDaemonModelProxy();
    const app = new Hono();
    mountDaemonModelProxyRoutes(app, proxy);

    const { token, revoke } = proxy.issueGrant({
      protocol: "openai",
      provider: "openai",
      modelId: "gpt-4o",
      upstreamBaseUrl: "https://api.openai.example/v1",
      headers: { Authorization: "Bearer sk-real-secret" },
    });

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.openai.example/v1/chat/completions");
      const sentHeaders = new Headers(init?.headers);
      expect(sentHeaders.get("authorization")).toBe("Bearer sk-real-secret");
      return new Response(JSON.stringify({ id: "cmpl-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(`http://127.0.0.1/api/daemon-model-proxy/${token}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ model: "gpt-4o", messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "cmpl-1" });

    revoke();
    const afterRevoke = await app.request(
      `http://127.0.0.1/api/daemon-model-proxy/${token}/chat/completions`,
      { method: "POST" },
    );
    expect(afterRevoke.status).toBe(401);
  });

  it("blocks path traversal, disallowed endpoints, and disallowed HTTP methods with 403", async () => {
    expect(isAllowedModelProxyRequest("POST", "/v1/messages")).toBe(true);
    expect(isAllowedModelProxyRequest("POST", "/chat/completions")).toBe(true);
    expect(isAllowedModelProxyRequest("GET", "/v1/models")).toBe(true);
    expect(isAllowedModelProxyRequest("POST", "/../billing/keys")).toBe(false);
    expect(isAllowedModelProxyRequest("POST", "/%2e%2e/organization/api_keys")).toBe(false);
    expect(isAllowedModelProxyRequest("POST", "/v1/organization/api_keys")).toBe(false);
    expect(isAllowedModelProxyRequest("DELETE", "/v1/messages")).toBe(false);

    const proxy = createDaemonModelProxy();
    const app = new Hono();
    mountDaemonModelProxyRoutes(app, proxy);
    const { token, revoke } = proxy.issueGrant({
      protocol: "openai",
      provider: "openai",
      modelId: "gpt-4o",
      upstreamBaseUrl: "https://api.openai.example/v1",
      headers: { Authorization: "Bearer sk-real-secret" },
    });

    try {
      const blockedAdmin = await app.request(
        `http://127.0.0.1/api/daemon-model-proxy/${token}/organization/api_keys`,
        { method: "GET" },
      );
      expect(blockedAdmin.status).toBe(403);

      const blockedMethod = await app.request(
        `http://127.0.0.1/api/daemon-model-proxy/${token}/chat/completions`,
        { method: "DELETE" },
      );
      expect(blockedMethod.status).toBe(403);
    } finally {
      revoke();
    }
  });
});
