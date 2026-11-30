import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { queryOptions } from "@tanstack/react-query";
import { ArrowUpRight, Cloud, Laptop, Moon, Play, Plus, RefreshCw, Terminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DaemonMachine, DaemonPin } from "../../lib/daemon-machines";
import {
  createCloudSandboxMachine,
  listDaemonMachines,
  probeDaemonMachine,
  refreshDaemonMachinesCache,
  revokeDaemonMachine,
  sleepDaemonMachine,
  wakeDaemonMachine,
} from "../../lib/daemon-machines";
import { rpc } from "../../lib/query/rpc";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";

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
}: {
  onOpenBot?: (botId: string) => void;
} = {}) {
  const { t } = useLingui();
  const [machines, setMachines] = useState<DaemonMachine[]>([]);
  const [pins, setPins] = useState<Record<string, DaemonPin>>({});
  const [bots, setBots] = useState<Bot[]>([]);
  const [pending, setPending] = useState(false);
  const [creatingCloud, setCreatingCloud] = useState(false);
  const [busyMachineId, setBusyMachineId] = useState<string | null>(null);
  const [probingMachineId, setProbingMachineId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [listed, listedBots] = await Promise.all([
      listDaemonMachines().catch(() => null),
      rpc.bots.list().catch(() => null),
    ]);
    if (listed) {
      setMachines(listed.machines);
      setPins(listed.pins);
    }
    if (listedBots) setBots(listedBots);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function createCloud() {
    setCreatingCloud(true);
    setError(null);
    try {
      await createCloudSandboxMachine();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建云沙箱失败");
    } finally {
      setCreatingCloud(false);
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
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-body-sm text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <span>
            <Trans>On that computer, run</Trans>
          </span>
          <code className="select-all break-all rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
            rakazo-daemon login {location.origin}
          </code>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={pending || creatingCloud}
          onClick={() => void createCloud()}
          data-testid="create-cloud-sandbox-btn"
        >
          <Plus className="mr-1 size-3.5" />
          {creatingCloud ? "正在创建云沙箱..." : "创建云沙箱"}
        </Button>
      </div>
      {machines.map((machine) => {
        const isCloud = machine.kind === "cloud";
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
        return (
          <div key={machine.id} className="border-t border-border/50">
            <SettingsRow
              label={
                <div className="min-w-0">
                  <p className="flex min-w-0 items-center gap-2">
                    <span className={`size-2 shrink-0 rounded-full ${dotClass}`} />
                    {isCloud ? (
                      <Cloud className="size-3.5 shrink-0 text-sky-500" />
                    ) : (
                      <Laptop className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate font-medium">{machine.name}</span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                      {isCloud ? "云沙箱" : "本机"}
                    </span>
                    <span className="shrink-0 text-body-sm text-muted-foreground">
                      {statusLabel}
                    </span>
                  </p>
                </div>
              }
              control={
                <div className="flex items-center gap-1">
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
          本机与云沙箱统一走 Daemon 运行时协议；在聊天页右侧 Bot 面板或「新建 Bot」中为每个 Bot
          绑定运行环境与工作目录，点击上方 Bot 标签可直接前往配置。
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-4 py-3 text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
    </SettingsGroup>
  );
}
