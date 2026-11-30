import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { bridgeCloudGuiWebSocket } from "@rakazo/adapters";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import type { MachinesHub } from "./cloud-sandbox-machines.js";

const GUI_WS_PATH_RE = /^\/api\/machines\/([^/]+)\/gui\/(websockify(?:\/.*)?)$/;

export function buildAuthenticatedGuiUrl(machineId: string): string {
  const encoded = encodeURIComponent(machineId);
  return `/api/machines/${encoded}/gui/vnc.html?autoconnect=true&resize=scale&path=api/machines/${encoded}/gui/websockify`;
}

function resolveUpstreamGuiOrigin(rawGuiUrl: string): string | null {
  try {
    const parsed = new URL(rawGuiUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isSafeGuiAssetPath(restPath: string): boolean {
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
  return true;
}

export function mountCloudGuiProxyRoutes(
  app: Hono,
  deps: {
    machines: MachinesHub;
    session: (request: Request) => Promise<{ userId: string; sessionId?: string } | null>;
  },
) {
  app.get("/api/machines/:machineId/gui/*", async (c) => {
    const user = await deps.session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);

    const machineId = c.req.param("machineId");
    const machine = await runAsSystem("authorize cloud gui http proxy", () =>
      deps.machines.store.getMachine(machineId),
    );
    if (
      !machine ||
      machine.userId !== user.userId ||
      machine.kind !== "cloud" ||
      !machine.guiEnabled ||
      !machine.guiUrl
    ) {
      return c.json({ error: "Cloud desktop not available" }, 404);
    }

    const upstreamOrigin = resolveUpstreamGuiOrigin(machine.guiUrl);
    if (!upstreamOrigin) {
      return c.json({ error: "Invalid cloud desktop upstream" }, 502);
    }

    const reqUrl = new URL(c.req.url);
    const prefix = `/api/machines/${encodeURIComponent(machineId)}/gui`;
    const rawPrefix = `/api/machines/${machineId}/gui`;
    let restPath = reqUrl.pathname.startsWith(prefix)
      ? reqUrl.pathname.slice(prefix.length)
      : reqUrl.pathname.startsWith(rawPrefix)
        ? reqUrl.pathname.slice(rawPrefix.length)
        : "";
    if (!restPath) restPath = "/vnc.html";
    if (!isSafeGuiAssetPath(restPath)) {
      return c.json({ error: "Invalid path" }, 403);
    }

    const targetUrl = `${upstreamOrigin}${restPath}${reqUrl.search}`;
    try {
      const upstreamRes = await fetch(targetUrl, {
        method: "GET",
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
      // Allow embedding in our own Rakazo origin iframe only.
      resHeaders.set("X-Frame-Options", "SAMEORIGIN");
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: resHeaders,
      });
    } catch (error) {
      getLogger().warn("cloud gui http proxy failed", { machineId, targetUrl, error });
      return c.json({ error: "Cloud desktop unreachable" }, 502);
    }
  });
}

function nodeRequestToWebRequest(req: IncomingMessage): Request {
  const host = req.headers.host || "127.0.0.1";
  const url = `http://${host}${req.url || "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }
  return new Request(url, { method: req.method || "GET", headers });
}

export function acceptCloudGuiUpgrade(
  deps: {
    machines: MachinesHub;
    session: (request: Request) => Promise<{ userId: string; sessionId?: string } | null>;
  },
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const rawUrl = request.url || "";
  const pathname = rawUrl.split("?")[0] || "";
  const match = GUI_WS_PATH_RE.exec(pathname);
  if (!match?.[1]) return false;

  const machineId = decodeURIComponent(match[1]);
  const wsTail = match[2] || "websockify";

  void (async () => {
    try {
      const user = await deps.session(nodeRequestToWebRequest(request));
      if (!user) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      const machine = await runAsSystem("authorize cloud gui ws upgrade", () =>
        deps.machines.store.getMachine(machineId),
      );
      if (
        !machine ||
        machine.userId !== user.userId ||
        machine.kind !== "cloud" ||
        !machine.guiEnabled ||
        !machine.guiUrl
      ) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      const upstreamOrigin = resolveUpstreamGuiOrigin(machine.guiUrl);
      if (!upstreamOrigin) {
        socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      const upstreamWsUrl = `${upstreamOrigin.replace(/^http/, "ws")}/${wsTail}`;
      bridgeCloudGuiWebSocket({
        request,
        socket,
        head,
        upstreamWsUrl,
        machineId,
      });
    } catch (error) {
      getLogger().warn("cloud gui ws upgrade failed", { machineId, error });
      socket.destroy();
    }
  })();

  return true;
}
