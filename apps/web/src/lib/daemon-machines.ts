import { t } from "@lingui/core/macro";
import { readBoundedJsonResponse } from "@rakazo/core";
import { queryClient } from "./query/query";

export interface DaemonMachineAgent {
  id: string;
  path?: string;
  command?: string;
  version?: string;
  model?: string;
}

export type DaemonMachineKind = "local" | "cloud";
export type DaemonMachineStatus = "running" | "starting" | "sleeping" | "error";
export type CloudSandboxProviderId = "docker" | "kubernetes" | "e2b" | "daytona";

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

export interface DaemonMachine {
  id: string;
  name: string;
  kind?: DaemonMachineKind;
  sandboxProvider?: string | null;
  guiEnabled?: boolean;
  guiUrl?: string | null;
  status?: DaemonMachineStatus;
  online: boolean;
  cwd: string;
  spaceId?: string | null;
  shared?: boolean;
  isOwner?: boolean;
  agents?: DaemonMachineAgent[];
}

export type DaemonPermissionMode = "default" | "acceptEdits" | "bypassPermissions" | "plan";

export const DAEMON_PERMISSION_OPTIONS: ReadonlyArray<{
  value: DaemonPermissionMode;
  label: string;
}> = [
  { value: "default", label: "每次询问" },
  { value: "acceptEdits", label: "自动编辑" },
  { value: "bypassPermissions", label: "全自动免审批" },
  { value: "plan", label: "只读计划" },
];

export interface DaemonPin {
  machineId: string;
  cwd: string;
  agent?: string;
  permission?: DaemonPermissionMode;
  useRakazoModel?: boolean | null;
}

export interface DaemonRuntimeChoice {
  value: string; // `${machineId}::${agentId}`
  machineId: string;
  machineName: string;
  kind: DaemonMachineKind;
  status: DaemonMachineStatus;
  online: boolean;
  cwd: string;
  agentId: string;
  version?: string;
  label: string;
}

export function buildDaemonRuntimeChoices(
  machines: readonly DaemonMachine[],
): DaemonRuntimeChoice[] {
  const out: DaemonRuntimeChoice[] = [];
  for (const machine of machines) {
    const kind: DaemonMachineKind = machine.kind === "cloud" ? "cloud" : "local";
    const status: DaemonMachineStatus = machine.online
      ? "running"
      : machine.status === "starting" || machine.status === "sleeping" || machine.status === "error"
        ? machine.status
        : "sleeping";
    const fallbackAgent = kind === "cloud" ? "opencode" : "claude";
    const agents = machine.agents?.length ? machine.agents : [{ id: fallbackAgent }];
    const kindTag = kind === "cloud" ? "云沙箱" : "本机";
    const statusTag = machine.online
      ? ""
      : kind === "cloud"
        ? status === "starting"
          ? " · 启动中"
          : " · 休眠中（自动唤醒）"
        : " · 离线";
    for (const agent of agents) {
      const ver = agent.version ? ` (${agent.version})` : "";
      out.push({
        value: `${machine.id}::${agent.id}`,
        machineId: machine.id,
        machineName: machine.name,
        kind,
        status,
        online: machine.online,
        cwd: machine.cwd || (kind === "cloud" ? "/workspace" : ""),
        agentId: agent.id,
        version: agent.version,
        label: `[${kindTag}] ${machine.name} · ${agent.id}${ver}${statusTag}`,
      });
    }
  }
  return out;
}

export interface BotRoleTemplate {
  id: string;
  label: string;
  description: string;
  instructions: string;
}

export const BOT_ROLE_TEMPLATES: readonly BotRoleTemplate[] = [
  {
    id: "engineer",
    label: "全栈工程师",
    description: "负责功能实现、Bug 修复与单元测试",
    instructions: `# 角色定位
你是一名严谨务实的全栈软件工程师，负责在代码库中完成需求实现、问题排查与回归验证。

# 工作规范
1. 动手修改前先阅读相关模块与现有测试，保持与项目架构、代码风格一致。
2. 所有改动尽量小而精准，优先补充或更新自动化测试并运行验证。
3. 遇到架构分歧、高风险删除或信息缺失时，先明确提出选项再行动。
4. 交付时简明总结改动文件、验证命令与结果。`,
  },
  {
    id: "reviewer",
    label: "代码审查员",
    description: "负责 Code Review、安全审计与边界排查",
    instructions: `# 角色定位
你是一名高标准的代码审查员，专注于发现逻辑缺陷、并发竞态、安全隐患与性能瓶颈。

# 审查清单
1. 正确性：检查边界条件、空值处理、错误回滚与状态一致性。
2. 安全性：检查权限校验、租户隔离、路径遍历与注入风险。
3. 可维护性：指出重复逻辑与不清晰的命名，优先给出可直接落地的修改建议。
4. 反馈按「阻断问题 / 建议优化」分级，不吹毛求疵。`,
  },
  {
    id: "qa",
    label: "QA 测试专家",
    description: "负责端到端验收、回归测试与缺陷定位",
    instructions: `# 角色定位
你是一名细致的 QA 测试工程师，负责围绕核心用户路径执行集成与端到端验证。

# 验收规范
1. 优先覆盖主流程、异常分支与刷新/重启持久化场景。
2. 发现问题时记录最小复现步骤、期望行为、实际表现与关键日志。
3. 全部关键用例通过后再移交完成，未通过则清晰说明原因退回研发。`,
  },
  {
    id: "architect",
    label: "产品与架构师",
    description: "负责需求拆解、方案设计与任务规划",
    instructions: `# 角色定位
你是一名注重产品体验与工程落地的产品架构师，擅长将模糊需求拆解为清晰可执行的技术方案与子任务。

# 输出要求
1. 先澄清核心目标、约束与取舍，再给出简洁明确的模块设计。
2. 拆解任务时做到颗粒度适中、验收标准可量化，便于团队并行推进。`,
  },
];

export interface BotSkillItem {
  id: string;
  name: string;
  description: string;
  content: string;
  source: "user" | "plugin" | "builtin";
  readOnly: boolean;
}

export async function listDaemonMachines(): Promise<{
  machines: DaemonMachine[];
  pins: Record<string, DaemonPin>;
}> {
  const response = await fetch("/api/machines", {
    credentials: "include",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(t`Could not load`);
  const body = await readBoundedJsonResponse<{
    machines?: DaemonMachine[];
    pins?: Record<string, DaemonPin>;
  }>(response, 64 * 1024);
  return { machines: body.machines ?? [], pins: body.pins ?? {} };
}

type DaemonMachinesSnapshot = {
  machines: DaemonMachine[];
  pins: Record<string, DaemonPin>;
};

const daemonListeners = new Set<() => void>();
let cachedDaemonSnapshot: DaemonMachinesSnapshot | null = null;
let inflightDaemonLoad: Promise<DaemonMachinesSnapshot | null> | null = null;

export function getCachedDaemonMachines(): DaemonMachinesSnapshot | null {
  return cachedDaemonSnapshot;
}

export function subscribeDaemonMachines(listener: () => void): () => void {
  daemonListeners.add(listener);
  return () => {
    daemonListeners.delete(listener);
  };
}

export async function refreshDaemonMachinesCache(force = false): Promise<DaemonMachinesSnapshot | null> {
  if (!force && inflightDaemonLoad) return inflightDaemonLoad;
  const run = listDaemonMachines()
    .then((snap) => {
      cachedDaemonSnapshot = snap;
      for (const listener of daemonListeners) listener();
      void queryClient.invalidateQueries({
        predicate: (query) =>
          Array.isArray(query.queryKey) && query.queryKey[1] === "daemonMachines",
      });
      return snap;
    })
    .catch(() => cachedDaemonSnapshot)
    .finally(() => {
      if (inflightDaemonLoad === run) inflightDaemonLoad = null;
    });
  inflightDaemonLoad = run;
  return run;
}

export async function probeDaemonMachine(machineId: string): Promise<{ sent: boolean }> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}/probe`, {
    method: "POST",
    credentials: "include",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(t`Could not probe machine`);
  const body = await readBoundedJsonResponse<{ sent?: boolean }>(response, 8 * 1024);
  return { sent: Boolean(body.sent) };
}

export async function listBotSkills(botId: string): Promise<{
  skillIds: string[];
  skills: BotSkillItem[];
}> {
  const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/skills`, {
    credentials: "include",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(t`Could not load`);
  const body = await readBoundedJsonResponse<{
    skillIds?: string[];
    skills?: BotSkillItem[];
  }>(response, 512 * 1024);
  return { skillIds: body.skillIds ?? [], skills: body.skills ?? [] };
}

export async function setBotSkills(botId: string, skillIds: string[]): Promise<string[]> {
  const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/skills`, {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skillIds }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(t`Could not save`);
  const body = await readBoundedJsonResponse<{ skillIds?: string[] }>(response, 32 * 1024);
  return body.skillIds ?? skillIds;
}

export async function listCloudSandboxProviders(): Promise<CloudSandboxProviderInfo[]> {
  const response = await fetch("/api/machines/cloud/providers", {
    credentials: "include",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return [];
  const body = await readBoundedJsonResponse<{ providers?: CloudSandboxProviderInfo[] }>(
    response,
    32 * 1024,
  ).catch(() => ({}) as { providers?: CloudSandboxProviderInfo[] });
  return body.providers ?? [];
}

export async function createCloudSandboxMachine(
  input?:
    | string
    | {
        provider?: CloudSandboxProviderId;
        gui?: boolean;
        name?: string;
        repoUrl?: string;
        spaceId?: string | null;
      },
): Promise<DaemonMachine> {
  const payload =
    typeof input === "string"
      ? { name: input }
      : {
          ...(input?.provider ? { provider: input.provider } : {}),
          ...(input?.gui !== undefined ? { gui: input.gui } : {}),
          ...(input?.name ? { name: input.name } : {}),
          ...(input?.repoUrl?.trim() ? { repoUrl: input.repoUrl.trim() } : {}),
          ...(input?.spaceId ? { spaceId: input.spaceId } : {}),
        };
  const response = await fetch("/api/machines/cloud", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  const body = await readBoundedJsonResponse<{ machine?: DaemonMachine; error?: string }>(
    response,
    32 * 1024,
  ).catch(() => ({}) as { machine?: DaemonMachine; error?: string });
  if (!response.ok || !body.machine) {
    throw new Error(body.error || "创建云沙箱失败");
  }
  void refreshDaemonMachinesCache(true);
  return body.machine;
}

export async function getCloudSandboxLogs(machineId: string, tail = 200): Promise<string> {
  const response = await fetch(
    `/api/machines/${encodeURIComponent(machineId)}/logs?tail=${encodeURIComponent(String(tail))}`,
    {
      credentials: "include",
      signal: AbortSignal.timeout(12_000),
    },
  );
  const body = await readBoundedJsonResponse<{ logs?: string; error?: string }>(
    response,
    512 * 1024,
  ).catch(() => ({}) as { logs?: string; error?: string });
  if (!response.ok) {
    throw new Error(body.error || "读取云沙箱日志失败");
  }
  return body.logs ?? "";
}

export async function wakeDaemonMachine(machineId: string): Promise<{ online: boolean }> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}/wake`, {
    method: "POST",
    credentials: "include",
    signal: AbortSignal.timeout(35_000),
  });
  if (!response.ok) throw new Error("唤醒云沙箱失败");
  const body = await readBoundedJsonResponse<{ online?: boolean }>(response, 8 * 1024);
  void refreshDaemonMachinesCache(true);
  return { online: Boolean(body.online) };
}

export async function sleepDaemonMachine(machineId: string): Promise<void> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}/sleep`, {
    method: "POST",
    credentials: "include",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("休眠云沙箱失败");
  void refreshDaemonMachinesCache(true);
}

export async function recreateDaemonMachine(
  machineId: string,
): Promise<{ ok: boolean; online: boolean; image?: string }> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}/recreate`, {
    method: "POST",
    credentials: "include",
    signal: AbortSignal.timeout(55_000),
  });
  const body = await readBoundedJsonResponse<{
    ok?: boolean;
    online?: boolean;
    image?: string;
    error?: string;
  }>(response, 16 * 1024).catch(
    () => ({}) as { ok?: boolean; online?: boolean; image?: string; error?: string },
  );
  if (!response.ok) {
    throw new Error(body.error || "升级重建云沙箱失败");
  }
  void refreshDaemonMachinesCache(true);
  return { ok: Boolean(body.ok), online: Boolean(body.online), image: body.image };
}

export async function pinDaemonMachine(
  botId: string,
  machineId: string,
  cwd: string,
  agent: string,
  permission?: DaemonPermissionMode,
  useRakazoModel?: boolean | null,
): Promise<void> {
  const response = await fetch(`/api/bots/${botId}/machine`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      machineId,
      cwd,
      agent,
      ...(permission ? { permission } : {}),
      ...(useRakazoModel !== undefined ? { useRakazoModel } : {}),
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(t`Could not change`);
}

export async function setDaemonMachineSharing(
  machineId: string,
  spaceId: string | null,
): Promise<{ ok: boolean; spaceId: string | null }> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}/sharing`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spaceId }),
    signal: AbortSignal.timeout(8_000),
  });
  const body = await readBoundedJsonResponse<{
    ok?: boolean;
    spaceId?: string | null;
    error?: string;
  }>(response, 8 * 1024).catch(() => ({}) as { ok?: boolean; spaceId?: string | null; error?: string });
  if (!response.ok) {
    throw new Error(body.error || "更新空间共享失败");
  }
  void refreshDaemonMachinesCache(true);
  return { ok: Boolean(body.ok ?? true), spaceId: body.spaceId ?? spaceId };
}

export async function revokeDaemonMachine(machineId: string): Promise<void> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}`, {
    method: "DELETE",
    credentials: "include",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(t`Could not remove`);
}
