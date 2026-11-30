import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { createMachines } from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";

const execFileAsync = promisify(execFile);

const DEFAULT_CLOUD_SANDBOX_IMAGE =
  process.env.RAKAZO_CLOUD_SANDBOX_IMAGE?.trim() || "rakazo-sandbox:latest";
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

export type MachinesHub = ReturnType<typeof createMachines>;

export function dockerReachableApiUrl(apiBaseUrl: string): string {
  const explicit = process.env.RAKAZO_DOCKER_SERVER_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  try {
    const parsed = new URL(apiBaseUrl);
    if (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1"
    ) {
      parsed.hostname = "host.docker.internal";
    }
    return parsed.origin;
  } catch {
    return "http://host.docker.internal:3100";
  }
}

async function runDocker(args: string[], timeoutMs = 30_000): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

async function waitForMachineOnline(
  machines: MachinesHub,
  machineId: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (machines.isOnline(machineId)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return machines.isOnline(machineId);
}

export function createCloudSandboxManager(deps: {
  machines: MachinesHub;
  apiBaseUrl: string;
}) {
  const waking = new Map<string, Promise<boolean>>();

  async function ensureDockerReady(image: string) {
    try {
      await runDocker(["info", "--format", "{{.ServerVersion}}"], 5_000);
    } catch {
      throw new Error("本机 Docker 服务未启动或不可访问，无法创建云沙箱。");
    }
    try {
      await runDocker(["image", "inspect", image], 5_000);
    } catch {
      throw new Error(
        `未找到云沙箱镜像 ${image}。请先运行 docker build -t ${image} -f daemon/Dockerfile.sandbox daemon 构建镜像。`,
      );
    }
  }

  async function createCloudSandbox(
    userId: string,
    input: { name?: string; idleTimeoutSec?: number } = {},
  ) {
    const image = DEFAULT_CLOUD_SANDBOX_IMAGE;
    await ensureDockerReady(image);

    const existing = await deps.machines.store.list(userId);
    const cloudCount = existing.filter((m) => m.kind === "cloud").length;
    if (cloudCount >= MAX_CLOUD_SANDBOXES_PER_USER) {
      throw new Error(
        `每个账号最多同时创建 ${MAX_CLOUD_SANDBOXES_PER_USER} 个云沙箱，请先移除闲置云沙箱后再创建。`,
      );
    }
    const name = sanitizeMachineName(input.name, `Cloud Sandbox ${cloudCount + 1}`);
    const shortId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const volumeName = `rakazo-ws-${shortId}`;
    const containerName = `rakazo-sandbox-${shortId}`;
    const idleTimeoutSec = Math.min(
      86_400,
      Math.max(60, input.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC),
    );

    const issued = await deps.machines.store.issueCloud({
      userId,
      name,
      sandboxProvider: "docker",
      sandboxImage: image,
      workspaceVolume: volumeName,
      defaultCwd: DEFAULT_CLOUD_CWD,
      idleTimeoutSec,
    });

    const serverUrl = dockerReachableApiUrl(deps.apiBaseUrl);
    try {
      const containerId = await runDocker(
        [
          "run",
          "-d",
          "--name",
          containerName,
          "--label",
          "rakazo.managed=true",
          "--label",
          `rakazo.machine_id=${issued.id}`,
          "--memory=2g",
          "--cpus=2",
          "--pids-limit=256",
          "--security-opt=no-new-privileges:true",
          "--add-host=host.docker.internal:host-gateway",
          "-v",
          `${volumeName}:${DEFAULT_CLOUD_CWD}`,
          "-e",
          `RAKAZO_SERVER_URL=${serverUrl}`,
          "-e",
          `RAKAZO_MACHINE_TOKEN=${issued.token}`,
          "-e",
          `RAKAZO_MACHINE_NAME=${name}`,
          "-e",
          `RAKAZO_CWD=${DEFAULT_CLOUD_CWD}`,
          image,
        ],
        30_000,
      );

      await deps.machines.store.updateCloudMachine(issued.id, {
        sandboxId: containerId,
        status: "starting",
        lastActiveAt: new Date(),
      });

      const online = await waitForMachineOnline(deps.machines, issued.id, 15_000);
      await deps.machines.store.updateCloudMachine(issued.id, {
        status: online ? "running" : "starting",
        lastActiveAt: new Date(),
      });

      return {
        id: issued.id,
        name,
        kind: "cloud" as const,
        sandboxProvider: "docker",
        sandboxId: containerId,
        cwd: DEFAULT_CLOUD_CWD,
        online,
        status: online ? ("running" as const) : ("starting" as const),
      };
    } catch (error) {
      await deps.machines.store.revoke(userId, issued.id).catch(() => undefined);
      await runDocker(["rm", "-f", containerName], 10_000).catch(() => undefined);
      await runDocker(["volume", "rm", volumeName], 10_000).catch(() => undefined);
      throw error;
    }
  }

  async function sleepCloudSandbox(machineId: string) {
    const machine = await deps.machines.store.getMachine(machineId);
    if (!machine || machine.kind !== "cloud") return false;
    if (machine.sandboxId) {
      await runDocker(["stop", "-t", "5", machine.sandboxId], 15_000).catch((error) => {
        getLogger().warn("cloud sandbox stop failed", { machineId, error });
      });
    }
    await deps.machines.store.updateCloudMachine(machineId, { status: "sleeping" });
    return true;
  }

  async function wakeCloudSandbox(machineId: string, waitMs = 25_000): Promise<boolean> {
    if (deps.machines.isOnline(machineId)) {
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

      await deps.machines.store.updateCloudMachine(machineId, {
        status: "starting",
        lastActiveAt: new Date(),
      });
      try {
        await runDocker(["start", machine.sandboxId], 20_000);
      } catch (error) {
        getLogger().warn("cloud sandbox wake failed", { machineId, error });
        await deps.machines.store.updateCloudMachine(machineId, { status: "error" });
        return false;
      }
      const online = await waitForMachineOnline(deps.machines, machineId, waitMs);
      await deps.machines.store.updateCloudMachine(machineId, {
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

  async function cleanupCloudSandbox(machine: {
    id: string;
    kind: string;
    sandboxId?: string | null;
    workspaceVolume?: string | null;
  }) {
    if (machine.kind !== "cloud") return;
    if (machine.sandboxId) {
      await runDocker(["rm", "-f", machine.sandboxId], 15_000).catch(() => undefined);
    }
    if (machine.workspaceVolume) {
      await runDocker(["volume", "rm", machine.workspaceVolume], 10_000).catch(() => undefined);
    }
  }

  function startIdleReaper(intervalMs = 60_000) {
    const timer = setInterval(() => {
      void (async () => {
        try {
          const running = await deps.machines.store.listRunningCloudMachines();
          const now = Date.now();
          for (const machine of running) {
            const last = machine.lastActiveAt?.getTime() ?? now;
            const timeoutMs = Math.max(60, machine.idleTimeoutSec || DEFAULT_IDLE_TIMEOUT_SEC) * 1000;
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

  return {
    createCloudSandbox,
    sleepCloudSandbox,
    wakeCloudSandbox,
    cleanupCloudSandbox,
    startIdleReaper,
  };
}

export type CloudSandboxManager = ReturnType<typeof createCloudSandboxManager>;
