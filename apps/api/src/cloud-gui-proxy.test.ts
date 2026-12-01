import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAuthenticatedGuiUrl,
  isAllowedGuiWsOrigin,
  isSafeGuiAssetPath,
  mountCloudGuiProxyRoutes,
} from "./cloud-gui-proxy.js";

describe("cloud-gui-proxy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds same-origin authenticated proxy URLs and validates asset paths", () => {
    expect(buildAuthenticatedGuiUrl("m-123")).toBe(
      "/api/machines/m-123/gui/vnc.html?autoconnect=true&resize=scale&path=api/machines/m-123/gui/websockify",
    );
    expect(isSafeGuiAssetPath("/vnc.html")).toBe(true);
    expect(isSafeGuiAssetPath("/app/ui.js")).toBe(true);
    expect(isSafeGuiAssetPath("/../etc/passwd")).toBe(false);
    expect(isSafeGuiAssetPath("/%2e%2e/secret")).toBe(false);
    expect(isSafeGuiAssetPath("/a\\b")).toBe(false);
    expect(isSafeGuiAssetPath("//evil.com/vnc.html")).toBe(false);
  });

  it("enforces session authentication and machine ownership on GUI HTTP proxy", async () => {
    let activeUser: { userId: string } | null = null;
    const store = {
      getMachine: vi.fn(async (id: string) =>
        id === "m-gui"
          ? {
              id: "m-gui",
              userId: "u-owner",
              name: "Cloud Computer 1",
              kind: "cloud",
              guiEnabled: true,
              guiUrl: "http://127.0.0.1:59001/vnc.html?autoconnect=true",
            }
          : null,
      ),
    };

    const app = new Hono();
    mountCloudGuiProxyRoutes(app, {
      machines: { store } as never,
      session: async () => activeUser,
    });

    // Unauthenticated -> 401
    const unauth = await app.request("http://127.0.0.1/api/machines/m-gui/gui/vnc.html");
    expect(unauth.status).toBe(401);

    // Different user -> 404
    activeUser = { userId: "u-attacker" };
    const wrongUser = await app.request("http://127.0.0.1/api/machines/m-gui/gui/vnc.html");
    expect(wrongUser.status).toBe(404);

    // Owner -> proxies to container noVNC with SAMEORIGIN header
    activeUser = { userId: "u-owner" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        expect(String(url)).toBe("http://127.0.0.1:59001/vnc.html?autoconnect=true");
        return new Response("<html><title>noVNC</title></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }),
    );

    const ok = await app.request("http://127.0.0.1/api/machines/m-gui/gui/vnc.html?autoconnect=true");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(await ok.text()).toContain("noVNC");
  });

  it("grants GUI HTTP proxy access to same-space teammates when machine is space-shared and denies outsiders", async () => {
    let activeUser: { userId: string } | null = null;
    const sharedMachine = {
      id: "m-shared-gui",
      userId: "u-owner",
      spaceId: "space-team",
      name: "Shared Cloud Computer",
      kind: "cloud",
      guiEnabled: true,
      guiUrl: "http://127.0.0.1:59002/vnc.html?autoconnect=true",
    };
    const store = {
      canAccessMachine: vi.fn(async (userId: string, id: string) => {
        if (id !== "m-shared-gui") return null;
        return userId === "u-owner" || userId === "u-teammate" ? sharedMachine : null;
      }),
    };

    const app = new Hono();
    mountCloudGuiProxyRoutes(app, {
      machines: { store } as never,
      session: async () => activeUser,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>shared-novnc</html>", { status: 200 })),
    );

    activeUser = { userId: "u-teammate" };
    const teammateRes = await app.request("http://127.0.0.1/api/machines/m-shared-gui/gui/vnc.html");
    expect(teammateRes.status).toBe(200);
    expect(await teammateRes.text()).toContain("shared-novnc");

    activeUser = { userId: "u-outsider" };
    const outsiderRes = await app.request("http://127.0.0.1/api/machines/m-shared-gui/gui/vnc.html");
    expect(outsiderRes.status).toBe(404);
  });

  it("rejects cross-site and missing Origin headers on GUI WebSocket upgrades (CSWSH guard)", () => {
    expect(isAllowedGuiWsOrigin("http://127.0.0.1:5173", "127.0.0.1:3100", ["http://127.0.0.1:5173"])).toBe(true);
    expect(isAllowedGuiWsOrigin("https://app.rakazo.dev", "app.rakazo.dev", [])).toBe(true);
    expect(isAllowedGuiWsOrigin("https://evil.example", "127.0.0.1:3100", ["http://127.0.0.1:5173"])).toBe(false);
    expect(isAllowedGuiWsOrigin(undefined, "127.0.0.1:3100", ["http://127.0.0.1:5173"])).toBe(false);
    expect(isAllowedGuiWsOrigin("null", "127.0.0.1:3100", ["http://127.0.0.1:5173"])).toBe(false);
  });
});
