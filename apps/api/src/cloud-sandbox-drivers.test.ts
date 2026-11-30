import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildKubernetesSandboxNetworkPolicy,
  createDaytonaSandboxDriver,
  createE2BSandboxDriver,
  createKubernetesSandboxDriver,
  type CloudSandboxDriver,
} from "./cloud-sandbox-drivers.js";
import { createCloudSandboxManager } from "./cloud-sandbox-machines.js";

describe("cloud-sandbox-drivers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports Kubernetes, E2B, and Daytona unavailable when credentials are missing", async () => {
    const k8s = createKubernetesSandboxDriver({});
    const e2b = createE2BSandboxDriver({});
    const daytona = createDaytonaSandboxDriver({});

    expect((await k8s.availability()).available).toBe(false);
    expect((await e2b.availability()).available).toBe(false);
    expect((await daytona.availability()).available).toBe(false);
  });

  it("creates, resumes, pauses, and destroys E2B sandboxes with GUI URL", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          method: init?.method || "GET",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (String(url).endsWith("/sandboxes") && init?.method === "POST") {
          return new Response(JSON.stringify({ sandboxID: "sbx-e2b-1" }), { status: 201 });
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const e2b = createE2BSandboxDriver({
      E2B_API_KEY: "e2b-secret",
      E2B_DOMAIN: "e2b.app",
    });
    expect((await e2b.availability()).available).toBe(true);

    const created = await e2b.create({
      machineId: "m-1",
      shortId: "abc",
      name: "Cloud Computer 1",
      token: "tok-1",
      serverUrl: "https://rakazo.example",
      cwd: "/workspace",
      workspaceVolume: "rakazo-ws-abc",
      gui: true,
    });
    expect(created.sandboxId).toBe("sbx-e2b-1");
    expect(created.guiUrl).toBe(
      "https://6080-sbx-e2b-1.e2b.app/vnc.html?autoconnect=true&resize=scale",
    );
    expect(calls[0]?.body).toMatchObject({
      templateID: "rakazo-sandbox-gui",
      envVars: { RAKAZO_MACHINE_TOKEN: "tok-1", RAKAZO_CWD: "/workspace" },
    });

    await e2b.stop("sbx-e2b-1");
    expect(calls[1]?.url).toContain("/sandboxes/sbx-e2b-1/pause");

    const resumed = await e2b.start({
      machineId: "m-1",
      sandboxId: "sbx-e2b-1",
      name: "Cloud Computer 1",
      gui: true,
    });
    expect(resumed.guiUrl).toContain("6080-sbx-e2b-1.e2b.app");

    await e2b.destroy("sbx-e2b-1");
    expect(calls[3]?.method).toBe("DELETE");
  });

  it("creates and destroys Kubernetes PVC + Pod with GUI port", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          method: init?.method || "GET",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response("{}", { status: 201 });
      }),
    );

    const k8s = createKubernetesSandboxDriver({
      KUBERNETES_API_URL: "https://k8s.internal:6443",
      KUBERNETES_TOKEN: "k8s-tok",
      RAKAZO_K8S_NAMESPACE: "rakazo",
      RAKAZO_K8S_GUI_URL_TEMPLATE: "https://{pod}.desktop.rakazo.internal/vnc.html",
    });
    expect((await k8s.availability()).available).toBe(true);

    const created = await k8s.create({
      machineId: "m-k1",
      shortId: "k9",
      name: "K8s GUI",
      token: "tok-k1",
      serverUrl: "https://rakazo.example",
      cwd: "/workspace",
      workspaceVolume: "rakazo-ws-k9",
      gui: true,
    });
    expect(created.sandboxId).toBe("rakazo-sandbox-k9");
    expect(created.guiUrl).toBe("https://rakazo-sandbox-k9.desktop.rakazo.internal/vnc.html");
    expect(calls[0]?.url).toContain("/namespaces/rakazo/persistentvolumeclaims");
    expect(calls[1]?.url).toContain("/namespaces/rakazo/pods");

    await k8s.destroy("rakazo-sandbox-k9", "rakazo-ws-k9");
    expect(calls[2]?.method).toBe("DELETE");
    expect(calls[3]?.method).toBe("DELETE");
  });

  it("creates and manages Daytona sandboxes with preview GUI URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/sandbox") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "day-1" }), { status: 201 });
        }
        if (String(url).includes("/ports/6080/preview-url")) {
          return new Response(JSON.stringify({ url: "https://6080-day-1.daytona.work" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const daytona = createDaytonaSandboxDriver({ DAYTONA_API_KEY: "day-key" });
    expect((await daytona.availability()).available).toBe(true);
    const created = await daytona.create({
      machineId: "m-d1",
      shortId: "d1",
      name: "Daytona Box",
      token: "tok-d1",
      serverUrl: "https://rakazo.example",
      cwd: "/workspace",
      workspaceVolume: "rakazo-ws-d1",
      gui: true,
    });
    expect(created.sandboxId).toBe("day-1");
    expect(created.guiUrl).toBe(
      "https://6080-day-1.daytona.work/vnc.html?autoconnect=true&resize=scale",
    );
  });

  it("routes CloudSandboxManager lifecycle through pluggable drivers", async () => {
    const fakeDriver: CloudSandboxDriver = {
      id: "docker",
      label: "Fake Docker",
      description: "Test driver",
      supportsGui: true,
      defaultImage: (gui) => (gui ? "rakazo-sandbox-gui:latest" : "rakazo-sandbox:latest"),
      availability: vi.fn(async () => ({ available: true, guiAvailable: true })),
      create: vi.fn(async () => ({
        sandboxId: "cid-1",
        image: "rakazo-sandbox-gui:latest",
        guiUrl: "http://127.0.0.1:59001/vnc.html?autoconnect=true&resize=scale",
      })),
      start: vi.fn(async () => ({
        sandboxId: "cid-1",
        guiUrl: "http://127.0.0.1:59002/vnc.html?autoconnect=true&resize=scale",
      })),
      stop: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
      logs: vi.fn(async () => "[daemon] connected\n[opencode] ready"),
    };

    const unavail = (id: "kubernetes" | "e2b" | "daytona"): CloudSandboxDriver => ({
      id,
      label: id,
      description: id,
      supportsGui: true,
      defaultImage: () => "img",
      availability: async () => ({
        available: false,
        reason: "unconfigured",
        guiAvailable: false,
      }),
      create: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      destroy: vi.fn(),
      logs: vi.fn(async () => ""),
    });

    let online = true;
    const store = {
      list: vi.fn(async () => []),
      issueCloud: vi.fn(async () => ({ id: "m-1", userId: "u-1", name: "Cloud Computer 1", token: "t-1" })),
      rotateToken: vi.fn(async () => "t-rotated"),
      hasActiveTurns: vi.fn(async () => false),
      updateCloudMachine: vi.fn(async () => undefined),
      getMachine: vi.fn(async () => ({
        id: "m-1",
        userId: "u-1",
        name: "Cloud Computer 1",
        kind: "cloud",
        sandboxProvider: "docker",
        sandboxId: "cid-1",
        sandboxImage: "rakazo-sandbox-gui:latest",
        workspaceVolume: "rakazo-ws-1",
        guiEnabled: true,
        guiUrl: "http://127.0.0.1:59001/vnc.html",
      })),
      revoke: vi.fn(async () => true),
    };

    const manager = createCloudSandboxManager({
      machines: {
        store,
        isOnline: () => online,
      } as never,
      apiBaseUrl: "http://127.0.0.1:3100",
      drivers: {
        docker: fakeDriver,
        kubernetes: unavail("kubernetes"),
        e2b: unavail("e2b"),
        daytona: unavail("daytona"),
      },
    });

    const providers = await manager.listProviders();
    expect(providers).toHaveLength(4);
    expect(providers.find((p) => p.id === "docker")?.guiAvailable).toBe(true);
    expect(providers.find((p) => p.id === "e2b")?.available).toBe(false);

    const created = await manager.createCloudSandbox("u-1", {
      provider: "docker",
      gui: true,
      repoUrl: "https://github.com/example/demo.git",
    });
    expect(created.guiEnabled).toBe(true);
    expect(created.guiUrl).toBe(
      "/api/machines/m-1/gui/vnc.html?autoconnect=true&resize=scale&path=api/machines/m-1/gui/websockify",
    );
    expect(fakeDriver.create).toHaveBeenCalledWith(
      expect.objectContaining({ repoUrl: "https://github.com/example/demo.git" }),
    );

    const logs = await manager.getCloudSandboxLogs("m-1", 120);
    expect(logs).toContain("[daemon] connected");
    expect(fakeDriver.logs).toHaveBeenCalledWith("cid-1", 120);

    await manager.sleepCloudSandbox("m-1");
    expect(fakeDriver.stop).toHaveBeenCalledWith("cid-1");

    online = false;
    setTimeout(() => {
      online = true;
    }, 30);
    const woke = await manager.wakeCloudSandbox("m-1", 2_000);
    expect(woke).toBe(true);
    expect(fakeDriver.start).toHaveBeenCalled();
    expect(store.updateCloudMachine).toHaveBeenCalledWith(
      "m-1",
      expect.objectContaining({
        guiUrl: "http://127.0.0.1:59002/vnc.html?autoconnect=true&resize=scale",
        status: "running",
      }),
    );

    // Lossless recreate preserves workspaceVolume, rotates token, and destroys ONLY the container (volume=null).
    online = false;
    setTimeout(() => {
      online = true;
    }, 30);
    const recreated = await manager.recreateCloudSandbox("m-1", 2_000);
    expect(recreated.ok).toBe(true);
    expect(store.rotateToken).toHaveBeenCalledWith("m-1");
    expect(fakeDriver.destroy).toHaveBeenCalledWith("cid-1", null);
    expect(fakeDriver.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        machineId: "m-1",
        token: "t-rotated",
        workspaceVolume: "rakazo-ws-1",
        reuseWorkspaceVolume: true,
      }),
    );

    // Recreate refuses when active turns are running.
    store.hasActiveTurns.mockResolvedValueOnce(true);
    await expect(manager.recreateCloudSandbox("m-1", 500)).rejects.toThrow(/正在执行的任务/);
  });

  it("recreates Kubernetes Pod attached to existing PVC when wake hits 404", async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method || "GET";
        calls.push({
          url: u,
          method,
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
        });
        if (method === "GET" && u.endsWith("/pods/rakazo-sandbox-k9")) {
          return new Response("not found", { status: 404 });
        }
        if (method === "GET" && u.includes("/pods/rakazo-sandbox-k9/log")) {
          return new Response("k8s daemon log line\n", { status: 200 });
        }
        return new Response("{}", { status: 201 });
      }),
    );

    const k8s = createKubernetesSandboxDriver({
      KUBERNETES_API_URL: "https://k8s.internal:6443",
      KUBERNETES_TOKEN: "k8s-tok",
      RAKAZO_K8S_NAMESPACE: "rakazo",
      RAKAZO_K8S_GUI_URL_TEMPLATE: "https://{pod}.desktop.rakazo.internal/vnc.html",
    });

    const started = await k8s.start({
      machineId: "m-k1",
      sandboxId: "rakazo-sandbox-k9",
      name: "K8s GUI",
      gui: true,
      workspaceVolume: "rakazo-ws-k9",
      token: "tok-rotated",
      serverUrl: "https://rakazo.example",
      cwd: "/workspace",
    });
    expect(started.sandboxId).toBe("rakazo-sandbox-k9");
    expect(started.guiUrl).toBe("https://rakazo-sandbox-k9.desktop.rakazo.internal/vnc.html");
    const postPod = calls.find((c) => c.method === "POST" && c.url.endsWith("/namespaces/rakazo/pods"));
    expect(postPod).toBeDefined();
    expect(JSON.stringify(postPod?.body)).toContain("rakazo-ws-k9");
    expect(JSON.stringify(postPod?.body)).toContain("tok-rotated");

    const podLogs = await k8s.logs("rakazo-sandbox-k9", 50);
    expect(podLogs).toContain("k8s daemon log line");

    const netpol = buildKubernetesSandboxNetworkPolicy({
      namespace: "rakazo",
      apiCidrs: ["10.96.0.10/32"],
    });
    expect(netpol.kind).toBe("NetworkPolicy");
    expect(JSON.stringify(netpol.spec)).toContain("169.254.0.0/16");
    expect(JSON.stringify(netpol.spec)).toContain("10.96.0.10/32");
  });
});
