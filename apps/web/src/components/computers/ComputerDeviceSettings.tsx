import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { queryOptions } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Cloud,
  FileText,
  Laptop,
  Monitor,
  Moon,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Terminal,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CloudSandboxProviderId,
  CloudSandboxProviderInfo,
  DaemonMachine,
  DaemonPin,
} from "../../lib/daemon-machines";
import {
  createCloudSandboxMachine,
  getCloudSandboxLogs,
  listCloudSandboxProviders,
  listDaemonMachines,
  probeDaemonMachine,
  recreateDaemonMachine,
  refreshDaemonMachinesCache,
  revokeDaemonMachine,
  setDaemonMachineSharing,
  sleepDaemonMachine,
  wakeDaemonMachine,
} from "../../lib/daemon-machines";
import { rpc, selectedSpaceId } from "../../lib/query/rpc";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";
import { CloudScreenDialog } from "./CloudScreenDialog";

export function userDevicesQuery(userId: string | null) {
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "daemonMachines"],
    queryFn: async (): Promise<DaemonMachine[]> => {
      const listed = await listDaemonMachines().catch(() => null);
      return listed?.machines ?? [];
    },
  });
}

export function useThisComputer() {
  return {
    thisComputer: null as null,
    plainHttp: false,
    queryKey: ["thisComputer"] as const,
  };
}

export function ComputerDeviceSettings({
  onOpenBot,
  spaceId,
}: {
  onOpenBot?: (botId: string) => void;
  spaceId?: string | null;
} = {}) {
  const { t } = useLingui();
  const activeSpaceId = spaceId ?? selectedSpaceId?.() ?? null;
  const [machines, setMachines] = useState<DaemonMachine[]>([]);
  const [pins, setPins] = useState<Record<string, DaemonPin>>({});
  const [bots, setBots] = useState<Bot[]>([]);
  const [providers, setProviders] = useState<CloudSandboxProviderInfo[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<CloudSandboxProviderId>("docker");
  const [createGui, setCreateGui] = useState(false);
  const [repoUrl, setRepoUrl] = useState("");
  const [screenMachine, setScreenMachine] = useState<{ name: string; guiUrl: string } | null>(null);
  const [logsMachine, setLogsMachine] = useState<{ id: string; name: string } | null>(null);
  const [logsContent, setLogsContent] = useState("");
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [creatingCloud, setCreatingCloud] = useState(false);
  const [busyMachineId, setBusyMachineId] = useState<string | null>(null);
  const [probingMachineId, setProbingMachineId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [listed, listedBots, listedProviders] = await Promise.all([
      listDaemonMachines().catch(() => null),
      rpc.bots.list().catch(() => null),
      listCloudSandboxProviders().catch(() => null),
    ]);
    if (listed) {
      setMachines(listed.machines);
      setPins(listed.pins);
    }
    if (listedBots) setBots(listedBots);
    if (listedProviders && listedProviders.length > 0) {
      setProviders(listedProviders);
      setSelectedProvider((current) => {
        if (listedProviders.some((p) => p.id === current)) return current;
        const preferred =
          listedProviders.find((p) => p.isDefault && p.available) ??
          listedProviders.find((p) => p.available) ??
          listedProviders[0];
        return preferred?.id ?? "docker";
      });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === selectedProvider),
    [providers, selectedProvider],
  );

  const providerOptions = useMemo(() => {
    if (providers.length === 0) {
      return [{ value: "docker" as CloudSandboxProviderId, label: "Docker（本机 / 自托管）" }];
    }
    return providers.map((p) => ({
      value: p.id,
      label: `${p.label}${p.available ? "" : "（未配置）"}`,
    }));
  }, [providers]);

  const createDisabled =
    pending ||
    creatingCloud ||
    (activeProvider
      ? createGui
        ? !activeProvider.guiAvailable
        : !activeProvider.available
      : false);

  const providerWarning = activeProvider
    ? createGui
      ? !activeProvider.guiAvailable
        ? activeProvider.guiReason || activeProvider.reason
        : undefined
      : !activeProvider.available
        ? activeProvider.reason
        : undefined
    : undefined;

  async function createCloud() {
    setCreatingCloud(true);
    setError(null);
    try {
      const trimmedRepo = repoUrl.trim();
      await createCloudSandboxMachine({
        provider: selectedProvider,
        gui: createGui,
        ...(trimmedRepo ? { repoUrl: trimmedRepo } : {}),
      });
      setRepoUrl("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建云沙箱失败");
    } finally {
      setCreatingCloud(false);
    }
  }

  async function fetchLogs(machine: { id: string; name: string }) {
    setLogsMachine(machine);
    setLogsLoading(true);
    setLogsError(null);
    try {
      const text = await getCloudSandboxLogs(machine.id, 200);
      setLogsContent(text);
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : "读取云沙箱日志失败");
    } finally {
      setLogsLoading(false);
    }
  }

  async function sleepCloud(machineId: string) {
    setBusyMachineId(machineId);
    setError(null);
    try {
      await sleepDaemonMachine(machineId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "休眠云沙箱失败");
    } finally {
      setBusyMachineId(null);
    }
  }

  async function wakeCloud(machineId: string) {
    setBusyMachineId(machineId);
    setError(null);
    try {
      await wakeDaemonMachine(machineId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "唤醒云沙箱失败");
    } finally {
      setBusyMachineId(null);
    }
  }

  async function recreateCloud(machineId: string) {
    setBusyMachineId(machineId);
    setError(null);
    try {
      await recreateDaemonMachine(machineId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "升级重建云沙箱失败");
    } finally {
      setBusyMachineId(null);
    }
  }

  async function toggleSharing(machine: DaemonMachine) {
    const nextSpaceId = machine.shared || machine.spaceId ? null : activeSpaceId;
    if (!nextSpaceId && !machine.shared && !machine.spaceId) return;
    setBusyMachineId(machine.id);
    setError(null);
    try {
      await setDaemonMachineSharing(machine.id, nextSpaceId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新空间共享失败");
    } finally {
      setBusyMachineId(null);
    }
  }

  async function remove(machineId: string) {
    setPending(true);
    setError(null);
    try {
      await revokeDaemonMachine(machineId);
      void refreshDaemonMachinesCache(true);
    } catch {
      setError(t`Could not change`);
    } finally {
      await load();
      setPending(false);
    }
  }

  async function reprobe(machineId: string) {
    setProbingMachineId(machineId);
    setError(null);
    try {
      await probeDaemonMachine(machineId);
      setTimeout(() => {
        void load();
        void refreshDaemonMachinesCache(true);
        setProbingMachineId(null);
      }, 900);
    } catch {
      setProbingMachineId(null);
    }
  }

  return (
    <SettingsGroup title={<Trans>Computers</Trans>} data-testid="computer-devices">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-4 py-3 text-body-sm text-muted-foreground">
        <span>
          <Trans>On that computer, run</Trans>
        </span>
        <code className="select-all break-all rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
          rakazo-daemon login {location.origin}
        </code>
      </div>

      {/* Pluggable Cloud Sandbox / Cloud Computer launcher */}
      <div className="space-y-2 border-t border-border/50 bg-muted/20 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[200px] flex-1">
            <OptionSelect<CloudSandboxProviderId>
              size="sm"
              aria-label="云沙箱驱动"
              value={selectedProvider}
              options={providerOptions}
              onValueChange={setSelectedProvider}
              disabled={creatingCloud}
            />
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={createGui}
            aria-label="启用 GUI 云电脑桌面"
            data-testid="cloud-gui-toggle"
            disabled={creatingCloud}
            onClick={() => setCreateGui((v) => !v)}
            className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors ${
              createGui
                ? "border-sky-500/50 bg-sky-500/10 text-sky-700 dark:text-sky-300"
                : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            <Monitor className="size-3.5" />
            <span>GUI 云电脑</span>
          </button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={createDisabled}
            onClick={() => void createCloud()}
            data-testid="create-cloud-sandbox-btn"
          >
            <Plus className="mr-1 size-3.5" />
            {creatingCloud
              ? createGui
                ? "正在创建云电脑..."
                : "正在创建云沙箱..."
              : createGui
                ? "创建云电脑"
                : "创建云沙箱"}
          </Button>
        </div>
        <Input
          type="url"
          value={repoUrl}
          onChange={(e) => setRepoUrl(e.target.value)}
          disabled={creatingCloud}
          data-testid="cloud-repo-input"
          placeholder="Git 仓库地址（可选，首次启动自动 clone 到 /workspace，如 https://github.com/org/repo.git）"
          className="h-8 bg-background text-[12px]"
        />
        {providerWarning ? (
          <p className="text-[11.5px] text-amber-700 dark:text-amber-300">{providerWarning}</p>
        ) : activeProvider?.description ? (
          <p className="text-[11.5px] text-muted-foreground">{activeProvider.description}</p>
        ) : null}
      </div>

      {machines.map((machine) => {
        const isCloud = machine.kind === "cloud";
        const isGui = Boolean(isCloud && machine.guiEnabled);
        const isShared = Boolean(machine.shared || machine.spaceId);
        const isOwner = machine.isOwner !== false;
        const isBusy = pending || busyMachineId === machine.id;
        const statusLabel = machine.online
          ? t`Connected`
          : isCloud
            ? machine.status === "starting"
              ? "启动中"
              : machine.status === "error"
                ? "异常"
                : "休眠中"
            : t`Offline`;
        const dotClass = machine.online
          ? "bg-emerald-500"
          : isCloud && machine.status !== "error"
            ? "bg-amber-500"
            : "bg-muted-foreground/50";
        const providerBadge = isCloud
          ? `${isGui ? "云电脑" : "云沙箱"}${machine.sandboxProvider ? ` · ${machine.sandboxProvider}` : ""}`
          : "本机";
        return (
          <div key={machine.id} className="border-t border-border/50">
            <SettingsRow
              label={
                <div className="min-w-0">
                  <p className="flex min-w-0 items-center gap-2">
                    <span className={`size-2 shrink-0 rounded-full ${dotClass}`} />
                    {isGui ? (
                      <Monitor className="size-3.5 shrink-0 text-sky-500" />
                    ) : isCloud ? (
                      <Cloud className="size-3.5 shrink-0 text-sky-500" />
                    ) : (
                      <Laptop className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate font-medium">{machine.name}</span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                      {providerBadge}
                    </span>
                    {isShared ? (
                      <span
                        data-testid={`shared-badge-${machine.id}`}
                        className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300"
                      >
                        空间共享
                      </span>
                    ) : null}
                    <span className="shrink-0 text-body-sm text-muted-foreground">
                      {statusLabel}
                    </span>
                  </p>
                </div>
              }
              control={
                <div className="flex flex-wrap items-center justify-end gap-1">
                  {isGui && machine.online && machine.guiUrl ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`open-gui-${machine.id}`}
                      onClick={() =>
                        setScreenMachine({ name: machine.name, guiUrl: machine.guiUrl! })
                      }
                    >
                      <Monitor className="mr-1 size-3.5 text-sky-500" />
                      打开桌面
                    </Button>
                  ) : null}
                  {isOwner && (activeSpaceId || isShared) ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`share-${machine.id}`}
                      title={
                        isShared
                          ? "当前已共享给所在空间，点击切回仅自己可用"
                          : "共享给当前空间成员共同调度与访问"
                      }
                      onClick={() => void toggleSharing(machine)}
                    >
                      <Users
                        className={`mr-1 size-3.5 ${isShared ? "text-emerald-600 dark:text-emerald-400" : ""}`}
                      />
                      {isShared ? "取消共享" : "共享给空间"}
                    </Button>
                  ) : null}
                  {isCloud ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`logs-${machine.id}`}
                      onClick={() => void fetchLogs({ id: machine.id, name: machine.name })}
                    >
                      <FileText className="mr-1 size-3.5" />
                      日志
                    </Button>
                  ) : null}
                  {isCloud && isOwner ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`recreate-${machine.id}`}
                      title="使用最新镜像无损重建容器，保留 /workspace 数据卷"
                      onClick={() => void recreateCloud(machine.id)}
                    >
                      <RotateCcw
                        className={`mr-1 size-3.5 ${busyMachineId === machine.id ? "animate-spin" : ""}`}
                      />
                      {busyMachineId === machine.id ? "重建中..." : "升级重建"}
                    </Button>
                  ) : null}
                  {isCloud && machine.online ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => void sleepCloud(machine.id)}
                    >
                      <Moon className="mr-1 size-3.5" />
                      休眠
                    </Button>
                  ) : null}
                  {isCloud && !machine.online ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => void wakeCloud(machine.id)}
                    >
                      <Play className="mr-1 size-3.5" />
                      {busyMachineId === machine.id ? "唤醒中..." : "唤醒"}
                    </Button>
                  ) : null}
                  {machine.online ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy || probingMachineId === machine.id}
                      onClick={() => void reprobe(machine.id)}
                    >
                      <RefreshCw
                        className={`mr-1 size-3.5 ${probingMachineId === machine.id ? "animate-spin" : ""}`}
                      />
                      重新探测
                    </Button>
                  ) : null}
                  {isOwner ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      aria-label={t`Remove ${machine.name}`}
                      onClick={() => void remove(machine.id)}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  ) : null}
                </div>
              }
            />
            {machine.agents?.length ? (
              <div
                data-testid={`machine-runtimes-${machine.id}`}
                className="grid grid-cols-1 gap-2 px-4 pb-3 sm:grid-cols-2"
              >
                {machine.agents.map((agent) => {
                  const boundBots = bots.filter((bot) => {
                    const p = pins[bot.id];
                    const defaultAgent = isCloud ? "opencode" : "claude";
                    return p?.machineId === machine.id && (p.agent || defaultAgent) === agent.id;
                  });
                  return (
                    <div
                      key={agent.id}
                      className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-background/80 px-3 py-2 text-[12px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate font-medium text-foreground">{agent.id}</span>
                        </div>
                        {agent.version ? (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                            {agent.version}
                          </span>
                        ) : null}
                      </div>
                      {agent.path || agent.command ? (
                        <div className="truncate font-mono text-[10.5px] text-muted-foreground/80">
                          {agent.path || agent.command}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1 pt-0.5">
                        {boundBots.length > 0 ? (
                          boundBots.map((bot) =>
                            onOpenBot ? (
                              <button
                                key={bot.id}
                                type="button"
                                title={`打开 ${bot.name} 配置`}
                                onClick={() => onOpenBot(bot.id)}
                                className="inline-flex cursor-pointer items-center gap-0.5 rounded-md border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-muted"
                              >
                                <span>{bot.name}</span>
                                <ArrowUpRight className="size-2.5 text-muted-foreground" />
                              </button>
                            ) : (
                              <span
                                key={bot.id}
                                className="inline-flex items-center rounded-md border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
                              >
                                {bot.name}
                              </span>
                            ),
                          )
                        ) : (
                          <span className="text-[10.5px] text-muted-foreground/70">暂未绑定 Bot</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
      {machines.length > 0 ? (
        <p className="border-t border-border/50 px-4 py-2.5 text-caption text-muted-foreground">
          本机、云沙箱与 GUI 云电脑统一走 Daemon 运行时协议；在聊天页右侧 Bot 面板或「新建 Bot」中绑定运行时与工作目录，点击上方 Bot 标签可直接前往配置。
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-4 py-3 text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
      {screenMachine ? (
        <CloudScreenDialog
          open
          onOpenChange={(open) => {
            if (!open) setScreenMachine(null);
          }}
          machineName={screenMachine.name}
          guiUrl={screenMachine.guiUrl}
        />
      ) : null}
      {logsMachine ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setLogsMachine(null);
              setLogsContent("");
              setLogsError(null);
            }
          }}
        >
          <DialogContent
            data-testid="cloud-logs-dialog"
            className="flex h-[75vh] max-w-3xl flex-col gap-3 p-4 sm:max-w-3xl"
          >
            <DialogHeader className="flex-row items-center justify-between gap-3 space-y-0 pr-8">
              <DialogTitle className="flex items-center gap-2 text-sm font-medium">
                <FileText className="size-4 text-sky-500" />
                <span>{logsMachine.name} · 容器日志</span>
              </DialogTitle>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={logsLoading}
                data-testid="refresh-cloud-logs-btn"
                onClick={() => void fetchLogs(logsMachine)}
              >
                <RefreshCw className={`mr-1 size-3.5 ${logsLoading ? "animate-spin" : ""}`} />
                刷新
              </Button>
            </DialogHeader>
            {logsError ? (
              <p role="alert" className="text-xs text-destructive">
                {logsError}
              </p>
            ) : null}
            <pre className="min-h-0 flex-1 overflow-auto rounded-lg border border-border/60 bg-slate-950 p-3 font-mono text-[11.5px] leading-relaxed text-slate-100 whitespace-pre-wrap break-all">
              {logsLoading && !logsContent
                ? "正在读取日志..."
                : logsContent || "（暂无日志输出）"}
            </pre>
          </DialogContent>
        </Dialog>
      ) : null}
    </SettingsGroup>
  );
}
