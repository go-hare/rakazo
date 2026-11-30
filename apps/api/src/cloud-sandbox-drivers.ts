import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type CloudSandboxProviderId = "docker" | "kubernetes" | "e2b" | "daytona";

export const CLOUD_SANDBOX_PROVIDER_IDS: readonly CloudSandboxProviderId[] = [
  "docker",
  "kubernetes",
  "e2b",
  "daytona",
];

export function isCloudSandboxProviderId(value: unknown): value is CloudSandboxProviderId {
  return (
    typeof value === "string" &&
    (CLOUD_SANDBOX_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

export interface CloudSandboxProviderInfo {
  id: CloudSandboxProviderId;
  label: string;
  description: string;
  available: boolean;
  reason?: string;
  supportsGui: boolean;
  guiAvailable: boolean;
  guiReason?: string;
  isDefault: boolean;
}

export interface CloudSandboxCreateRequest {
  machineId: string;
  shortId: string;
  name: string;
  token: string;
  serverUrl: string;
  cwd: string;
  workspaceVolume: string;
  reuseWorkspaceVolume?: boolean;
  gui: boolean;
  repoUrl?: string;
}

export interface CloudSandboxCreateResult {
  sandboxId: string;
  image: string;
  guiUrl?: string | null;
}

export interface CloudSandboxWakeRequest {
  machineId: string;
  sandboxId: string;
  name: string;
  workspaceVolume?: string | null;
  image?: string | null;
  gui: boolean;
  token?: string;
  serverUrl?: string;
  cwd?: string;
}

export interface CloudSandboxWakeResult {
  sandboxId?: string;
  guiUrl?: string | null;
}

export interface CloudSandboxDriver {
  readonly id: CloudSandboxProviderId;
  readonly label: string;
  readonly description: string;
  readonly supportsGui: boolean;
  defaultImage(gui: boolean): string;
  availability(): Promise<{
    available: boolean;
    reason?: string;
    guiAvailable: boolean;
    guiReason?: string;
  }>;
  create(req: CloudSandboxCreateRequest): Promise<CloudSandboxCreateResult>;
  start(req: CloudSandboxWakeRequest): Promise<CloudSandboxWakeResult>;
  stop(sandboxId: string): Promise<void>;
  destroy(sandboxId: string, workspaceVolume?: string | null): Promise<void>;
  logs(sandboxId: string, tail?: number): Promise<string>;
}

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

export function externalReachableApiUrl(apiBaseUrl: string): string {
  const explicit =
    process.env.RAKAZO_CLOUD_DAEMON_SERVER_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    apiBaseUrl;
  return explicit.replace(/\/+$/, "");
}

async function runDocker(args: string[], timeoutMs = 30_000): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

async function resolveDockerGuiUrl(containerId: string): Promise<string | null> {
  try {
    const out = await runDocker(["port", containerId, "6080/tcp"], 5_000);
    // Example: "127.0.0.1:55123"
    const match = /:(\d+)\s*$/.exec(out.split("\n")[0]?.trim() ?? "");
    if (!match?.[1]) return null;
    return `http://127.0.0.1:${match[1]}/vnc.html?autoconnect=true&resize=scale`;
  } catch {
    return null;
  }
}

export function createDockerSandboxDriver(
  env: NodeJS.ProcessEnv = process.env,
): CloudSandboxDriver {
  const cliImage = () => env.RAKAZO_CLOUD_SANDBOX_IMAGE?.trim() || "rakazo-sandbox:latest";
  const guiImage = () => env.RAKAZO_CLOUD_SANDBOX_GUI_IMAGE?.trim() || "rakazo-sandbox-gui:latest";

  return {
    id: "docker",
    label: "Docker（本机 / 自托管）",
    description: "通过 Docker Engine 拉起独立容器与持久卷 /workspace，支持 CLI 与 GUI 云电脑模式",
    supportsGui: true,
    defaultImage(gui) {
      return gui ? guiImage() : cliImage();
    },
    async availability() {
      try {
        await runDocker(["info", "--format", "{{.ServerVersion}}"], 4_000);
      } catch {
        return {
          available: false,
          reason: "Docker 服务未启动或不可访问",
          guiAvailable: false,
          guiReason: "Docker 服务未启动",
        };
      }
      let cliOk = false;
      let guiOk = false;
      try {
        await runDocker(["image", "inspect", cliImage()], 4_000);
        cliOk = true;
      } catch {
        cliOk = false;
      }
      try {
        await runDocker(["image", "inspect", guiImage()], 4_000);
        guiOk = true;
      } catch {
        guiOk = false;
      }
      return {
        available: cliOk || guiOk,
        reason: cliOk
          ? undefined
          : `未找到镜像 ${cliImage()}（执行 docker build -t ${cliImage()} -f daemon/Dockerfile.sandbox daemon）`,
        guiAvailable: guiOk,
        guiReason: guiOk
          ? undefined
          : `未找到 GUI 镜像 ${guiImage()}（执行 docker build -t ${guiImage()} -f daemon/Dockerfile.sandbox-gui daemon）`,
      };
    },
    async create(req) {
      const image = req.gui ? guiImage() : cliImage();
      const containerName = `rakazo-sandbox-${req.shortId}`;
      const dockerServerUrl = dockerReachableApiUrl(req.serverUrl);
      const sandboxNetwork = env.RAKAZO_DOCKER_SANDBOX_NETWORK?.trim();
      const needsHostGateway = (() => {
        try {
          return new URL(dockerServerUrl).hostname === "host.docker.internal";
        } catch {
          return false;
        }
      })();
      const args = [
        "run",
        "-d",
        "--name",
        containerName,
        "--label",
        "rakazo.managed=true",
        "--label",
        `rakazo.machine_id=${req.machineId}`,
        "--label",
        `rakazo.gui=${req.gui ? "true" : "false"}`,
        "--memory=2g",
        "--cpus=2",
        "--pids-limit=256",
        "--security-opt=no-new-privileges:true",
        "--cap-drop=NET_RAW",
        "--cap-drop=SYS_ADMIN",
        "--cap-drop=SYS_PTRACE",
        "--cap-drop=MKNOD",
        ...(sandboxNetwork ? ["--network", sandboxNetwork] : []),
        ...(needsHostGateway ? ["--add-host=host.docker.internal:host-gateway"] : []),
        "-v",
        `${req.workspaceVolume}:${req.cwd}`,
        "-e",
        `RAKAZO_SERVER_URL=${dockerServerUrl}`,
        "-e",
        `RAKAZO_MACHINE_TOKEN=${req.token}`,
        "-e",
        `RAKAZO_MACHINE_NAME=${req.name}`,
        "-e",
        `RAKAZO_CWD=${req.cwd}`,
      ];
      if (req.repoUrl) {
        args.push("-e", `RAKAZO_GIT_REPO_URL=${req.repoUrl}`);
      }
      if (req.gui) {
        args.push("-p", "127.0.0.1::6080");
      }
      args.push(image);

      try {
        const containerId = await runDocker(args, 30_000);
        const guiUrl = req.gui ? await resolveDockerGuiUrl(containerId) : null;
        return { sandboxId: containerId, image, guiUrl };
      } catch (error) {
        await runDocker(["rm", "-f", containerName], 10_000).catch(() => undefined);
        if (!req.reuseWorkspaceVolume) {
          await runDocker(["volume", "rm", req.workspaceVolume], 10_000).catch(() => undefined);
        }
        throw error;
      }
    },
    async start(req) {
      await runDocker(["start", req.sandboxId], 20_000);
      const guiUrl = req.gui ? await resolveDockerGuiUrl(req.sandboxId) : null;
      return { sandboxId: req.sandboxId, guiUrl };
    },
    async stop(sandboxId) {
      await runDocker(["stop", "-t", "5", sandboxId], 15_000);
    },
    async destroy(sandboxId, workspaceVolume) {
      if (sandboxId) {
        await runDocker(["rm", "-f", sandboxId], 15_000).catch(() => undefined);
      }
      if (workspaceVolume) {
        await runDocker(["volume", "rm", workspaceVolume], 10_000).catch(() => undefined);
      }
    },
    async logs(sandboxId, tail = 200) {
      if (!sandboxId) return "";
      const n = Math.min(1000, Math.max(10, Math.floor(tail)));
      const { stdout, stderr } = await execFileAsync(
        "docker",
        ["logs", "--tail", String(n), sandboxId],
        { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
      );
      return [stdout, stderr].filter(Boolean).join("\n").trim();
    },
  };
}

function readK8sInClusterToken(): string | null {
  try {
    return readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function createKubernetesSandboxDriver(
  env: NodeJS.ProcessEnv = process.env,
): CloudSandboxDriver {
  const apiUrl = () => {
    const explicit = env.KUBERNETES_API_URL?.trim();
    if (explicit) return explicit.replace(/\/+$/, "");
    if (env.KUBERNETES_SERVICE_HOST) {
      const port = env.KUBERNETES_SERVICE_PORT || "443";
      return `https://${env.KUBERNETES_SERVICE_HOST}:${port}`;
    }
    return "";
  };
  const token = () => env.KUBERNETES_TOKEN?.trim() || readK8sInClusterToken() || "";
  const namespace = () => env.RAKAZO_K8S_NAMESPACE?.trim() || "default";
  const cliImage = () =>
    env.RAKAZO_K8S_SANDBOX_IMAGE?.trim() ||
    env.RAKAZO_CLOUD_SANDBOX_IMAGE?.trim() ||
    "rakazo-sandbox:latest";
  const guiImage = () =>
    env.RAKAZO_K8S_SANDBOX_GUI_IMAGE?.trim() ||
    env.RAKAZO_CLOUD_SANDBOX_GUI_IMAGE?.trim() ||
    "rakazo-sandbox-gui:latest";

  async function k8sFetch(path: string, init: RequestInit = {}) {
    const base = apiUrl();
    const bearer = token();
    if (!base || !bearer) {
      throw new Error("Kubernetes 驱动未配置 KUBERNETES_API_URL 或集群凭据。");
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${bearer}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${base}${path}`, { ...init, headers });
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`Kubernetes API ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  return {
    id: "kubernetes",
    label: "Kubernetes 集群",
    description: "在自有 K8s 集群中按需拉起隔离 Pod 与 PVC，适合多租户生产环境",
    supportsGui: true,
    defaultImage(gui) {
      return gui ? guiImage() : cliImage();
    },
    async availability() {
      const configured = Boolean(apiUrl() && token());
      return {
        available: configured,
        reason: configured ? undefined : "未配置 KUBERNETES_API_URL / KUBERNETES_TOKEN",
        guiAvailable: configured,
        guiReason: configured ? undefined : "未配置 Kubernetes 集群凭据",
      };
    },
    async create(req) {
      const ns = namespace();
      const image = req.gui ? guiImage() : cliImage();
      const podName = `rakazo-sandbox-${req.shortId}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
      const pvcName =
        req.reuseWorkspaceVolume && req.workspaceVolume
          ? req.workspaceVolume
          : `rakazo-ws-${req.shortId}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
      const serverUrl = externalReachableApiUrl(req.serverUrl);

      if (!req.reuseWorkspaceVolume) {
        await k8sFetch(`/api/v1/namespaces/${encodeURIComponent(ns)}/persistentvolumeclaims`, {
          method: "POST",
          body: JSON.stringify({
            apiVersion: "v1",
            kind: "PersistentVolumeClaim",
            metadata: {
              name: pvcName,
              labels: { "rakazo.managed": "true", "rakazo.machine-id": req.machineId },
            },
            spec: {
              accessModes: ["ReadWriteOnce"],
              resources: { requests: { storage: env.RAKAZO_K8S_WORKSPACE_SIZE || "10Gi" } },
            },
          }),
        });
      }

      await k8sFetch(`/api/v1/namespaces/${encodeURIComponent(ns)}/pods`, {
        method: "POST",
        body: JSON.stringify({
          apiVersion: "v1",
          kind: "Pod",
          metadata: {
            name: podName,
            labels: {
              "rakazo.managed": "true",
              "rakazo.machine-id": req.machineId,
              "rakazo.gui": req.gui ? "true" : "false",
            },
          },
          spec: {
            restartPolicy: "Always",
            containers: [
              {
                name: "sandbox",
                image,
                env: [
                  { name: "RAKAZO_SERVER_URL", value: serverUrl },
                  { name: "RAKAZO_MACHINE_TOKEN", value: req.token },
                  { name: "RAKAZO_MACHINE_NAME", value: req.name },
                  { name: "RAKAZO_CWD", value: req.cwd },
                  ...(req.repoUrl ? [{ name: "RAKAZO_GIT_REPO_URL", value: req.repoUrl }] : []),
                ],
                ports: req.gui ? [{ containerPort: 6080, name: "novnc" }] : undefined,
                volumeMounts: [{ name: "workspace", mountPath: req.cwd }],
                resources: {
                  limits: { memory: "2Gi", cpu: "2" },
                  requests: { memory: "512Mi", cpu: "250m" },
                },
                securityContext: {
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ["ALL"] },
                },
              },
            ],
            volumes: [{ name: "workspace", persistentVolumeClaim: { claimName: pvcName } }],
          },
        }),
      });

      const guiHostTemplate = env.RAKAZO_K8S_GUI_URL_TEMPLATE?.trim();
      const guiUrl =
        req.gui && guiHostTemplate
          ? guiHostTemplate.replace("{pod}", podName).replace("{machineId}", req.machineId)
          : null;

      return { sandboxId: podName, image, guiUrl };
    },
    async start(req) {
      const ns = namespace();
      const res = await k8sFetch(
        `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(req.sandboxId)}`,
        { method: "GET" },
      );
      const guiHostTemplate = env.RAKAZO_K8S_GUI_URL_TEMPLATE?.trim();
      const guiUrl =
        req.gui && guiHostTemplate
          ? guiHostTemplate.replace("{pod}", req.sandboxId).replace("{machineId}", req.machineId)
          : null;
      if (res.status === 404) {
        if (!req.token || !req.serverUrl || !req.workspaceVolume) {
          throw new Error(`Kubernetes Pod ${req.sandboxId} 缺少重建所需的凭据或 PVC 信息。`);
        }
        const image = req.image || (req.gui ? guiImage() : cliImage());
        const cwd = req.cwd || "/workspace";
        const serverUrl = externalReachableApiUrl(req.serverUrl);
        await k8sFetch(`/api/v1/namespaces/${encodeURIComponent(ns)}/pods`, {
          method: "POST",
          body: JSON.stringify({
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name: req.sandboxId,
              labels: {
                "rakazo.managed": "true",
                "rakazo.machine-id": req.machineId,
                "rakazo.gui": req.gui ? "true" : "false",
              },
            },
            spec: {
              restartPolicy: "Always",
              containers: [
                {
                  name: "sandbox",
                  image,
                  env: [
                    { name: "RAKAZO_SERVER_URL", value: serverUrl },
                    { name: "RAKAZO_MACHINE_TOKEN", value: req.token },
                    { name: "RAKAZO_MACHINE_NAME", value: req.name },
                    { name: "RAKAZO_CWD", value: cwd },
                  ],
                  ports: req.gui ? [{ containerPort: 6080, name: "novnc" }] : undefined,
                  volumeMounts: [{ name: "workspace", mountPath: cwd }],
                  resources: {
                    limits: { memory: "2Gi", cpu: "2" },
                    requests: { memory: "512Mi", cpu: "250m" },
                  },
                  securityContext: {
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ["ALL"] },
                },
                },
              ],
              volumes: [{ name: "workspace", persistentVolumeClaim: { claimName: req.workspaceVolume } }],
            },
          }),
        });
      }
      return { sandboxId: req.sandboxId, guiUrl };
    },
    async stop(sandboxId) {
      const ns = namespace();
      await k8sFetch(
        `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(sandboxId)}`,
        { method: "DELETE" },
      );
    },
    async destroy(sandboxId, workspaceVolume) {
      const ns = namespace();
      if (sandboxId) {
        await k8sFetch(
          `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(sandboxId)}`,
          { method: "DELETE" },
        ).catch(() => undefined);
      }
      if (workspaceVolume) {
        await k8sFetch(
          `/api/v1/namespaces/${encodeURIComponent(ns)}/persistentvolumeclaims/${encodeURIComponent(workspaceVolume)}`,
          { method: "DELETE" },
        ).catch(() => undefined);
      }
    },
    async logs(sandboxId, tail = 200) {
      if (!sandboxId) return "";
      const ns = namespace();
      const n = Math.min(1000, Math.max(10, Math.floor(tail)));
      const res = await k8sFetch(
        `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(sandboxId)}/log?tailLines=${n}`,
        { method: "GET" },
      );
      return res.status === 404 ? "(Pod 当前已休眠，暂无运行日志)" : await res.text();
    },
  };
}

export function createE2BSandboxDriver(
  env: NodeJS.ProcessEnv = process.env,
): CloudSandboxDriver {
  const apiKey = () => env.E2B_API_KEY?.trim() || "";
  const apiUrl = () => (env.E2B_API_URL?.trim() || "https://api.e2b.app").replace(/\/+$/, "");
  const cliTemplate = () => env.E2B_DAEMON_TEMPLATE_ID?.trim() || "rakazo-sandbox";
  const guiTemplate = () => env.E2B_DAEMON_GUI_TEMPLATE_ID?.trim() || "rakazo-sandbox-gui";
  const domain = () => env.E2B_DOMAIN?.trim() || "e2b.app";

  async function e2bFetch(path: string, init: RequestInit = {}) {
    const key = apiKey();
    if (!key) throw new Error("未配置 E2B_API_KEY，无法调用 E2B 云沙箱。");
    const headers = new Headers(init.headers);
    headers.set("X-API-Key", key);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${apiUrl()}${path}`, { ...init, headers });
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`E2B API ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  return {
    id: "e2b",
    label: "E2B Serverless 云沙箱",
    description: "毫秒级启动的云端 Firecracker 微虚机沙箱，原生支持快照休眠与桌面预览",
    supportsGui: true,
    defaultImage(gui) {
      return gui ? guiTemplate() : cliTemplate();
    },
    async availability() {
      const ok = Boolean(apiKey());
      return {
        available: ok,
        reason: ok ? undefined : "未配置 E2B_API_KEY",
        guiAvailable: ok,
        guiReason: ok ? undefined : "未配置 E2B_API_KEY",
      };
    },
    async create(req) {
      const templateID = req.gui ? guiTemplate() : cliTemplate();
      const serverUrl = externalReachableApiUrl(req.serverUrl);
      const res = await e2bFetch("/sandboxes", {
        method: "POST",
        body: JSON.stringify({
          templateID,
          timeout: 1800,
          metadata: {
            "rakazo.machineId": req.machineId,
            "rakazo.gui": String(req.gui),
          },
          envVars: {
            RAKAZO_SERVER_URL: serverUrl,
            RAKAZO_MACHINE_TOKEN: req.token,
            RAKAZO_MACHINE_NAME: req.name,
            RAKAZO_CWD: req.cwd,
            ...(req.repoUrl ? { RAKAZO_GIT_REPO_URL: req.repoUrl } : {}),
          },
        }),
      });
      const data = (await res.json()) as { sandboxID?: string; sandboxId?: string };
      const sandboxId = data.sandboxID || data.sandboxId;
      if (!sandboxId) throw new Error("E2B 返回结果缺少 sandboxID");
      const guiUrl = req.gui
        ? `https://6080-${sandboxId}.${domain()}/vnc.html?autoconnect=true&resize=scale`
        : null;
      return { sandboxId, image: templateID, guiUrl };
    },
    async start(req) {
      await e2bFetch(`/sandboxes/${encodeURIComponent(req.sandboxId)}/resume`, {
        method: "POST",
        body: JSON.stringify({ timeout: 1800 }),
      });
      const guiUrl = req.gui
        ? `https://6080-${req.sandboxId}.${domain()}/vnc.html?autoconnect=true&resize=scale`
        : null;
      return { sandboxId: req.sandboxId, guiUrl };
    },
    async stop(sandboxId) {
      await e2bFetch(`/sandboxes/${encodeURIComponent(sandboxId)}/pause`, {
        method: "POST",
      });
    },
    async destroy(sandboxId) {
      if (!sandboxId) return;
      await e2bFetch(`/sandboxes/${encodeURIComponent(sandboxId)}`, {
        method: "DELETE",
      }).catch(() => undefined);
    },
    async logs(sandboxId) {
      if (!sandboxId) return "";
      const res = await e2bFetch(`/sandboxes/${encodeURIComponent(sandboxId)}/logs`, {
        method: "GET",
      }).catch(() => null);
      if (!res || !res.ok) return "(E2B 驱动暂未返回远程日志)";
      return await res.text();
    },
  };
}

export function createDaytonaSandboxDriver(
  env: NodeJS.ProcessEnv = process.env,
): CloudSandboxDriver {
  const apiKey = () => env.DAYTONA_API_KEY?.trim() || "";
  const apiUrl = () => (env.DAYTONA_API_URL?.trim() || "https://app.daytona.io/api").replace(/\/+$/, "");
  const cliImage = () => env.DAYTONA_DAEMON_IMAGE?.trim() || "rakazo-sandbox:latest";
  const guiImage = () => env.DAYTONA_DAEMON_GUI_IMAGE?.trim() || "rakazo-sandbox-gui:latest";

  async function daytonaFetch(path: string, init: RequestInit = {}) {
    const key = apiKey();
    if (!key) throw new Error("未配置 DAYTONA_API_KEY，无法调用 Daytona 云沙箱。");
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${key}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${apiUrl()}${path}`, { ...init, headers });
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`Daytona API ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  async function resolveDaytonaGuiUrl(sandboxId: string): Promise<string | null> {
    try {
      const res = await daytonaFetch(`/sandbox/${encodeURIComponent(sandboxId)}/ports/6080/preview-url`, {
        method: "GET",
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { url?: string };
      if (!data.url) return null;
      const base = data.url.replace(/\/+$/, "");
      return `${base}/vnc.html?autoconnect=true&resize=scale`;
    } catch {
      return null;
    }
  }

  return {
    id: "daytona",
    label: "Daytona 云沙箱",
    description: "Daytona 托管弹性开发容器，原生支持启停休眠与端口预览",
    supportsGui: true,
    defaultImage(gui) {
      return gui ? guiImage() : cliImage();
    },
    async availability() {
      const ok = Boolean(apiKey());
      return {
        available: ok,
        reason: ok ? undefined : "未配置 DAYTONA_API_KEY",
        guiAvailable: ok,
        guiReason: ok ? undefined : "未配置 DAYTONA_API_KEY",
      };
    },
    async create(req) {
      const image = req.gui ? guiImage() : cliImage();
      const serverUrl = externalReachableApiUrl(req.serverUrl);
      const res = await daytonaFetch("/sandbox", {
        method: "POST",
        body: JSON.stringify({
          image,
          labels: {
            "rakazo.machineId": req.machineId,
            "rakazo.gui": String(req.gui),
          },
          env: {
            RAKAZO_SERVER_URL: serverUrl,
            RAKAZO_MACHINE_TOKEN: req.token,
            RAKAZO_MACHINE_NAME: req.name,
            RAKAZO_CWD: req.cwd,
            ...(req.repoUrl ? { RAKAZO_GIT_REPO_URL: req.repoUrl } : {}),
          },
        }),
      });
      const data = (await res.json()) as { id?: string };
      if (!data.id) throw new Error("Daytona 返回结果缺少 sandbox id");
      const guiUrl = req.gui ? await resolveDaytonaGuiUrl(data.id) : null;
      return { sandboxId: data.id, image, guiUrl };
    },
    async start(req) {
      await daytonaFetch(`/sandbox/${encodeURIComponent(req.sandboxId)}/start`, {
        method: "POST",
      });
      const guiUrl = req.gui ? await resolveDaytonaGuiUrl(req.sandboxId) : null;
      return { sandboxId: req.sandboxId, guiUrl };
    },
    async stop(sandboxId) {
      await daytonaFetch(`/sandbox/${encodeURIComponent(sandboxId)}/stop`, {
        method: "POST",
      });
    },
    async destroy(sandboxId) {
      if (!sandboxId) return;
      await daytonaFetch(`/sandbox/${encodeURIComponent(sandboxId)}`, {
        method: "DELETE",
      }).catch(() => undefined);
    },
    async logs(sandboxId) {
      if (!sandboxId) return "";
      const res = await daytonaFetch(`/sandbox/${encodeURIComponent(sandboxId)}/logs`, {
        method: "GET",
      }).catch(() => null);
      if (!res || !res.ok) return "(Daytona 驱动暂未返回远程日志)";
      return await res.text();
    },
  };
}

export function buildKubernetesSandboxNetworkPolicy(options: {
  namespace?: string;
  apiCidrs?: string[];
  allowPublicInternet?: boolean;
}) {
  const ns = options.namespace?.trim() || "default";
  const egress: Array<Record<string, unknown>> = [
    // Always allow DNS lookups.
    {
      ports: [
        { protocol: "UDP", port: 53 },
        { protocol: "TCP", port: 53 },
      ],
    },
  ];
  for (const cidr of options.apiCidrs ?? []) {
    egress.push({ to: [{ ipBlock: { cidr } }] });
  }
  if (options.allowPublicInternet !== false) {
    // Allow public internet while blocking RFC1918 private networks & cloud metadata (169.254.169.254).
    egress.push({
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"],
          },
        },
      ],
    });
  }
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: "rakazo-sandbox-egress-isolation",
      namespace: ns,
    },
    spec: {
      podSelector: {
        matchLabels: { "rakazo.managed": "true" },
      },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        // Only allow GUI proxy ingress to noVNC port 6080 when GUI is enabled.
        {
          ports: [{ protocol: "TCP", port: 6080 }],
        },
      ],
      egress,
    },
  };
}

export function createDefaultCloudSandboxDrivers(
  env: NodeJS.ProcessEnv = process.env,
): Record<CloudSandboxProviderId, CloudSandboxDriver> {
  return {
    docker: createDockerSandboxDriver(env),
    kubernetes: createKubernetesSandboxDriver(env),
    e2b: createE2BSandboxDriver(env),
    daytona: createDaytonaSandboxDriver(env),
  };
}
