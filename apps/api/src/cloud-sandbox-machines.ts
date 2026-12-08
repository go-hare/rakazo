import type { createMachines } from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";
import { buildAuthenticatedGuiUrl } from "./cloud-gui-proxy.js";
import type {
  CloudSandboxDriver,
  CloudSandboxProviderId,
  CloudSandboxProviderInfo,
} from "./cloud-sandbox-drivers.js";
import {
  CLOUD_SANDBOX_PROVIDER_IDS,
  createDefaultCloudSandboxDrivers,
  dockerReachableApiUrl,
  isCloudSandboxProviderId,
} from "./cloud-sandbox-drivers.js";

export { dockerReachableApiUrl, isCloudSandboxProviderId };
export type { CloudSandboxDriver, CloudSandboxProviderId, CloudSandboxProviderInfo };

const DEFAULT_CLOUD_CWD = "/workspace";
const DEFAULT_IDLE_TIMEOUT_SEC = 1800;
const MAX_CLOUD_SANDBOXES_PER_USER = Math.max(
  1,
  Number.parseInt(process.env.RAKAZO_MAX_CLOUD_SANDBOXES_PER_USER || "3", 10) || 3,
);

function sanitizeMachineName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/[\r\n\t\0]+/g, " ")
    .trim()
    .slice(0, 64);
  return cleaned || fallback;
}

export function sanitizeGitRepoUrl(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 500 || /[\s\r\n\0]/.test(trimmed) || trimmed.startsWith("-")) {
    throw new Error("Git 仓库地址格式无效");
  }
  if (/^https?:\/\/[^/]+\/.+/i.test(trimmed) || /^git@[^:]+:.+/i.test(trimmed)) {
    return trimmed;
  }
  throw new Error("Git 仓库地址仅支持 https:// 或 git@... 格式");
}

export type MachinesHub = ReturnType<typeof createMachines>;

async function waitForMachineOnline(
  isOnline: (machineId: string) => boolean,
  machineId: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isOnline(machineId)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return isOnline(machineId);
}

export function createCloudSandboxManager(deps: {
  machines: MachinesHub;
  apiBaseUrl: string;
  isMachineOnline?: (machineId: string) => boolean;
  drivers?: Record<CloudSandboxProviderId, CloudSandboxDriver>;
  defaultProvider?: CloudSandboxProviderId;
}) {
  const checkMachineOnline = (machineId: string) =>
    deps.isMachineOnline ? deps.isMachineOnline(machineId) : deps.machines.isOnline(machineId);
  const drivers = deps.drivers ?? createDefaultCloudSandboxDrivers();
  const envDefault = process.env.RAKAZO_CLOUD_SANDBOX_PROVIDER?.trim();
  const defaultProvider: CloudSandboxProviderId =
    deps.defaultProvider ??
    (isCloudSandboxProviderId(envDefault) ? envDefault : "docker");
  const waking = new Map<string, Promise<boolean>>();

  function getDriver(providerId: string | null | undefined): CloudSandboxDriver {
    if (isCloudSandboxProviderId(providerId)) return drivers[providerId];
    return drivers[defaultProvider];
  }

  async function listProviders(): Promise<CloudSandboxProviderInfo[]> {
    return Promise.all(
      CLOUD_SANDBOX_PROVIDER_IDS.map(async (id) => {
        const driver = drivers[id];
        const status = await driver.availability();
        return {
          id,
          label: driver.label,
          description: driver.description,
          available: status.available,
          ...(status.reason ? { reason: status.reason } : {}),
          supportsGui: driver.supportsGui,
          guiAvailable: status.guiAvailable,
          ...(status.guiReason ? { guiReason: status.guiReason } : {}),
          isDefault: id === defaultProvider,
        };
      }),
    );
  }

  async function createCloudSandbox(
    userId: string,
    input: {
      provider?: CloudSandboxProviderId;
      gui?: boolean;
      name?: string;
      repoUrl?: string;
      spaceId?: string | null;
      idleTimeoutSec?: number;
    } = {},
  ) {
    const providerId = input.provider ?? defaultProvider;
    const driver = drivers[providerId];
    if (!driver) {
      throw new Error(`不支持的云沙箱驱动：${String(providerId)}`);
    }

    const repoUrl = sanitizeGitRepoUrl(input.repoUrl);
    const gui = Boolean(input.gui);
    const avail = await driver.availability();
    if (gui && !avail.guiAvailable) {
      throw new Error(avail.guiReason || `${driver.label} 暂未就绪 GUI 桌面镜像。`);
    }
    if (!gui && !avail.available) {
      throw new Error(avail.reason || `${driver.label} 当前不可用。`);
    }

    const existing = await deps.machines.store.list(userId);
    const cloudCount = existing.filter((m) => m.kind === "cloud").length;
    if (cloudCount >= MAX_CLOUD_SANDBOXES_PER_USER) {
      throw new Error(
        `每个账号最多同时创建 ${MAX_CLOUD_SANDBOXES_PER_USER} 个云沙箱，请先移除闲置云沙箱后再创建。`,
      );
    }

    const defaultPrefix = gui ? "Cloud Computer" : "Cloud Sandbox";
    const name = sanitizeMachineName(input.name, `${defaultPrefix} ${cloudCount + 1}`);
    const shortId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const volumeName = `rakazo-ws-${shortId}`;
    const idleTimeoutSec = Math.min(
      86_400,
      Math.max(60, input.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC),
    );

    const issued = await deps.machines.store.issueCloud({
      userId,
      spaceId: input.spaceId ?? null,
      name,
      sandboxProvider: providerId,
      sandboxImage: driver.defaultImage(gui),
      workspaceVolume: volumeName,
      defaultCwd: DEFAULT_CLOUD_CWD,
      guiEnabled: gui,
      idleTimeoutSec,
    });

    try {
      const created = await driver.create({
        machineId: issued.id,
        shortId,
        name,
        token: issued.token,
        serverUrl: deps.apiBaseUrl,
        cwd: DEFAULT_CLOUD_CWD,
        workspaceVolume: volumeName,
        gui,
        repoUrl,
      });

      await deps.machines.store.updateCloudMachine(issued.id, {
        sandboxId: created.sandboxId,
        guiUrl: created.guiUrl ?? null,
        status: "starting",
        lastActiveAt: new Date(),
      });

      const online = await waitForMachineOnline(checkMachineOnline, issued.id, 18_000);
      await deps.machines.store.updateCloudMachine(issued.id, {
        status: online ? "running" : "starting",
        lastActiveAt: new Date(),
      });

      return {
        id: issued.id,
        name,
        kind: "cloud" as const,
        sandboxProvider: providerId,
        sandboxId: created.sandboxId,
        guiEnabled: gui,
        guiUrl: online && gui && created.guiUrl ? buildAuthenticatedGuiUrl(issued.id) : null,
        cwd: DEFAULT_CLOUD_CWD,
        online,
        status: online ? ("running" as const) : ("starting" as const),
      };
    } catch (error) {
      await deps.machines.store.revoke(userId, issued.id).catch(() => undefined);
      throw error;
    }
  }

  async function sleepCloudSandbox(machineId: string) {
    const machine = await deps.machines.store.getMachine(machineId);
    if (!machine || machine.kind !== "cloud") return false;
    const driver = getDriver(machine.sandboxProvider);
    if (machine.sandboxId) {
      await driver.stop(machine.sandboxId).catch((error) => {
        getLogger().warn("cloud sandbox stop failed", {
          machineId,
          provider: driver.id,
          error,
        });
      });
    }
    await deps.machines.store.updateCloudMachine(machineId, {
      status: "sleeping",
      guiUrl: null,
    });
    return true;
  }

  async function wakeCloudSandbox(machineId: string, waitMs = 25_000): Promise<boolean> {
    if (checkMachineOnline(machineId)) {
      await deps.machines.store.updateCloudMachine(machineId, {
        status: "running",
        lastActiveAt: new Date(),
      });
      return true;
    }

    const inFlight = waking.get(machineId);
    if (inFlight) return inFlight;

    const task = (async () => {
      const machine = await deps.machines.store.getMachine(machineId);
      if (!machine || machine.kind !== "cloud" || !machine.sandboxId) return false;
      const driver = getDriver(machine.sandboxProvider);

      await deps.machines.store.updateCloudMachine(machineId, {
        status: "starting",
        lastActiveAt: new Date(),
      });
      let guiUrl: string | null = machine.guiUrl ?? null;
      let nextSandboxId: string | undefined;
      try {
        let rotatedToken: string | undefined;
        if (driver.id === "kubernetes" && typeof deps.machines.store.rotateToken === "function") {
          rotatedToken = (await deps.machines.store.rotateToken(machineId)) ?? undefined;
        }
        const started = await driver.start({
          machineId,
          sandboxId: machine.sandboxId,
          name: machine.name,
          workspaceVolume: machine.workspaceVolume,
          image: machine.sandboxImage,
          gui: Boolean(machine.guiEnabled),
          token: rotatedToken,
          serverUrl: deps.apiBaseUrl,
          cwd: machine.defaultCwd || DEFAULT_CLOUD_CWD,
        });
        if (started.sandboxId) nextSandboxId = started.sandboxId;
        if (started.guiUrl !== undefined) guiUrl = started.guiUrl;
      } catch (error) {
        getLogger().warn("cloud sandbox wake failed", {
          machineId,
          provider: driver.id,
          error,
        });
        await deps.machines.store.updateCloudMachine(machineId, { status: "error" });
        return false;
      }
      const online = await waitForMachineOnline(checkMachineOnline, machineId, waitMs);
      await deps.machines.store.updateCloudMachine(machineId, {
        ...(nextSandboxId ? { sandboxId: nextSandboxId } : {}),
        guiUrl: online ? guiUrl : null,
        status: online ? "running" : "error",
        lastActiveAt: new Date(),
      });
      return online;
    })().finally(() => {
      waking.delete(machineId);
    });

    waking.set(machineId, task);
    return task;
  }

  async function recreateCloudSandbox(machineId: string, waitMs = 35_000) {
    const machine = await deps.machines.store.getMachine(machineId);
    if (!machine || machine.kind !== "cloud") {
      throw new Error("未找到对应的云沙箱。");
    }
    if (await deps.machines.store.hasActiveTurns(machineId)) {
      throw new Error("当前云沙箱有正在执行的任务，请等待完成或停止后再重建。");
    }
    const driver = getDriver(machine.sandboxProvider);
    const gui = Boolean(machine.guiEnabled);
    const avail = await driver.availability();
    if (gui && !avail.guiAvailable) {
      throw new Error(avail.guiReason || `${driver.label} 暂未就绪 GUI 桌面镜像。`);
    }
    if (!gui && !avail.available) {
      throw new Error(avail.reason || `${driver.label} 当前不可用。`);
    }

    const rotatedToken =
      typeof deps.machines.store.rotateToken === "function"
        ? await deps.machines.store.rotateToken(machineId)
        : null;
    if (!rotatedToken) {
      throw new Error("无法轮换云沙箱凭据，重建已中止。");
    }

    await deps.machines.store.updateCloudMachine(machineId, {
      status: "starting",
      guiUrl: null,
      lastActiveAt: new Date(),
    });

    // Destroy ONLY the container/pod, passing `null` for workspaceVolume so `/workspace` is preserved!
    if (machine.sandboxId) {
      await driver.destroy(machine.sandboxId, null).catch((error) => {
        getLogger().warn("cloud sandbox container destroy before recreate failed", {
          machineId,
          provider: driver.id,
          error,
        });
      });
    }

    const shortId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const workspaceVolume = machine.workspaceVolume || `rakazo-ws-${shortId}`;
    const cwd = machine.defaultCwd || DEFAULT_CLOUD_CWD;

    try {
      const created = await driver.create({
        machineId,
        shortId,
        name: machine.name,
        token: rotatedToken,
        serverUrl: deps.apiBaseUrl,
        cwd,
        workspaceVolume,
        reuseWorkspaceVolume: Boolean(machine.workspaceVolume),
        gui,
      });

      await deps.machines.store.updateCloudMachine(machineId, {
        sandboxId: created.sandboxId,
        sandboxImage: created.image,
        guiUrl: created.guiUrl ?? null,
        status: "starting",
        lastActiveAt: new Date(),
      });

      const online = await waitForMachineOnline(checkMachineOnline, machineId, waitMs);
      await deps.machines.store.updateCloudMachine(machineId, {
        status: online ? "running" : "error",
        guiUrl: online ? (created.guiUrl ?? null) : null,
        lastActiveAt: new Date(),
      });

      return {
        ok: online,
        online,
        sandboxId: created.sandboxId,
        image: created.image,
        guiUrl: online && gui && created.guiUrl ? buildAuthenticatedGuiUrl(machineId) : null,
      };
    } catch (error) {
      getLogger().warn("cloud sandbox recreate failed", {
        machineId,
        provider: driver.id,
        error,
      });
      await deps.machines.store.updateCloudMachine(machineId, { status: "error", guiUrl: null });
      throw error;
    }
  }

  async function cleanupCloudSandbox(machine: {
    id: string;
    kind: string;
    sandboxProvider?: string | null;
    sandboxId?: string | null;
    workspaceVolume?: string | null;
  }) {
    if (machine.kind !== "cloud") return;
    const driver = getDriver(machine.sandboxProvider);
    await driver.destroy(machine.sandboxId ?? "", machine.workspaceVolume).catch(() => undefined);
  }

  function startIdleReaper(intervalMs = 60_000) {
    const timer = setInterval(() => {
      void (async () => {
        try {
          const running = await deps.machines.store.listRunningCloudMachines();
          const now = Date.now();
          for (const machine of running) {
            const last = machine.lastActiveAt?.getTime() ?? now;
            const timeoutMs =
              Math.max(60, machine.idleTimeoutSec || DEFAULT_IDLE_TIMEOUT_SEC) * 1000;
            if (now - last < timeoutMs) continue;
            if (await deps.machines.store.hasActiveTurns(machine.id)) continue;
            getLogger().info("sleeping idle cloud sandbox", {
              machineId: machine.id,
              name: machine.name,
            });
            await sleepCloudSandbox(machine.id);
          }
        } catch (error) {
          getLogger().warn("cloud sandbox idle reaper tick failed", { error });
        }
      })();
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async function getCloudSandboxLogs(machineId: string, tail = 200): Promise<string> {
    const machine = await deps.machines.store.getMachine(machineId);
    if (!machine || machine.kind !== "cloud" || !machine.sandboxId) return "";
    const driver = getDriver(machine.sandboxProvider);
    return driver.logs(machine.sandboxId, tail);
  }

  return {
    listProviders,
    createCloudSandbox,
    sleepCloudSandbox,
    wakeCloudSandbox,
    recreateCloudSandbox,
    cleanupCloudSandbox,
    getCloudSandboxLogs,
    startIdleReaper,
  };
}

export type CloudSandboxManager = ReturnType<typeof createCloudSandboxManager>;
