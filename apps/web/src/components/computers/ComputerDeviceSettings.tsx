import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { queryOptions } from "@tanstack/react-query";
import { ArrowUpRight, RefreshCw, Terminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DaemonMachine, DaemonPin } from "../../lib/daemon-machines";
import {
  listDaemonMachines,
  probeDaemonMachine,
  refreshDaemonMachinesCache,
  revokeDaemonMachine,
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
      {machines.map((machine) => (
        <div key={machine.id} className="border-t border-border/50">
          <SettingsRow
            label={
              <div className="min-w-0">
                <p className="flex min-w-0 items-center gap-2">
                  <span
                    className={`size-2 shrink-0 rounded-full ${
                      machine.online ? "bg-emerald-500" : "bg-muted-foreground/50"
                    }`}
                  />
                  <span className="truncate font-medium">{machine.name}</span>
                  <span className="shrink-0 text-body-sm text-muted-foreground">
                    {machine.online ? <Trans>Connected</Trans> : <Trans>Offline</Trans>}
                  </span>
                </p>
              </div>
            }
            control={
              <div className="flex items-center gap-1">
                {machine.online ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={pending || probingMachineId === machine.id}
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
                  disabled={pending}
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
                  return p?.machineId === machine.id && (p.agent || "claude") === agent.id;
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
      ))}
      {machines.length > 0 ? (
        <p className="border-t border-border/50 px-4 py-2.5 text-caption text-muted-foreground">
          在聊天页右侧 Bot 面板或「新建 Bot」中为各个 Bot 绑定运行时与工作目录；点击上方 Bot
          标签可直接前往配置。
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
