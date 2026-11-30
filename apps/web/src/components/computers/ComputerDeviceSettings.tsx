import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { queryOptions } from "@tanstack/react-query";
import { RefreshCw, Terminal } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import type {
  DaemonMachine,
  DaemonMachineAgent,
  DaemonPermissionMode,
  DaemonPin,
} from "../../lib/daemon-machines";
import {
  DAEMON_PERMISSION_OPTIONS,
  listDaemonMachines,
  pinDaemonMachine,
  probeDaemonMachine,
  refreshDaemonMachinesCache,
  revokeDaemonMachine,
} from "../../lib/daemon-machines";
import { rpc } from "../../lib/query/rpc";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";

const FALLBACK_AGENTS = [
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "copilot",
  "hermes",
  "pi",
  "omp",
  "qwen",
  "kimi",
  "kiro",
  "devin",
] as const;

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

function agentOptionsFor(
  machine: DaemonMachine | undefined,
  currentAgent: string | undefined,
): Array<{ id: string; label: string }> {
  const discovered: DaemonMachineAgent[] = machine?.agents ?? [];
  const options: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();
  if (discovered.length > 0) {
    for (const item of discovered) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      options.push({
        id: item.id,
        label: item.version ? `${item.id} (${item.version})` : item.id,
      });
    }
  } else {
    for (const id of FALLBACK_AGENTS) {
      seen.add(id);
      options.push({ id, label: id });
    }
  }
  if (currentAgent && !seen.has(currentAgent)) {
    options.unshift({ id: currentAgent, label: currentAgent });
  }
  return options;
}

export function ComputerDeviceSettings() {
  const { t } = useLingui();
  const [machines, setMachines] = useState<DaemonMachine[]>([]);
  const [pins, setPins] = useState<Record<string, DaemonPin>>({});
  const [selectedMachines, setSelectedMachines] = useState<Record<string, string>>({});
  const [selectedAgents, setSelectedAgents] = useState<Record<string, string>>({});
  const [selectedPermissions, setSelectedPermissions] = useState<
    Record<string, DaemonPermissionMode>
  >({});
  const [bots, setBots] = useState<Bot[]>([]);
  const [pending, setPending] = useState(false);
  const [probingMachineId, setProbingMachineId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cwdId = useId();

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

  async function save(
    botId: string,
    machineId: string,
    cwd: string,
    agent: string,
    permission?: DaemonPermissionMode,
  ) {
    const directory = cwd.trim();
    if (machineId && !directory) return;
    setPending(true);
    setError(null);
    try {
      await pinDaemonMachine(botId, machineId, directory, agent, permission);
      setSelectedMachines(({ [botId]: _, ...rest }) => rest);
      setSelectedAgents(({ [botId]: _, ...rest }) => rest);
      setSelectedPermissions(({ [botId]: _, ...rest }) => rest);
      void refreshDaemonMachinesCache(true);
    } catch {
      setError(t`Could not change`);
    } finally {
      await load();
      setPending(false);
    }
  }

  async function remove(machineId: string) {
    setPending(true);
    setError(null);
    try {
      await revokeDaemonMachine(machineId);
      setSelectedMachines((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([, id]) => id !== machineId)),
      );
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

  const shownBots = machines.length > 0 ? bots : bots.filter((bot) => Boolean(pins[bot.id]));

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
        <div key={machine.id} className="border-b border-border/50 last:border-b-0">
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
                        boundBots.map((bot) => (
                          <span
                            key={bot.id}
                            className="inline-flex items-center rounded-md border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[10.5px] font-medium text-foreground"
                          >
                            {bot.name}
                          </span>
                        ))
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
      {shownBots.map((bot) => {
        const pin = pins[bot.id];
        const pinnedMachineExists = Boolean(
          pin?.machineId && machines.some((m) => m.id === pin.machineId),
        );
        const defaultMachineId = pinnedMachineExists ? (pin?.machineId ?? "") : "";
        const draftMachineId = selectedMachines[bot.id];
        const activeMachineId =
          draftMachineId !== undefined &&
          (draftMachineId === "" || machines.some((m) => m.id === draftMachineId))
            ? draftMachineId
            : defaultMachineId;
        const activeMachine = machines.find((m) => m.id === activeMachineId);
        const agentOptions = agentOptionsFor(activeMachine, pin?.agent);
        const defaultAgent =
          pin?.agent ??
          (agentOptions.some((o) => o.id === "claude")
            ? "claude"
            : (agentOptions[0]?.id ?? "claude"));
        const draftAgent = selectedAgents[bot.id];
        const activeAgent =
          draftAgent !== undefined && agentOptions.some((o) => o.id === draftAgent)
            ? draftAgent
            : defaultAgent;
        const activePermission: DaemonPermissionMode =
          selectedPermissions[bot.id] ?? pin?.permission ?? "default";
        const machineOptions = [
          { value: "", label: t`Server` },
          ...machines.map((machine) => ({ value: machine.id, label: machine.name })),
        ];
        const agentSelectOptions = agentOptions.map((option) => ({
          value: option.id,
          label: option.label,
        }));
        return (
          <SettingsRow
            key={bot.id}
            label={<span className="truncate">{bot.name}</span>}
            control={
              <form
                className="flex min-w-0 flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  void save(
                    bot.id,
                    activeMachineId,
                    String(data.get("cwd") ?? ""),
                    activeAgent,
                    activePermission,
                  );
                }}
              >
                <OptionSelect
                  className="w-fit min-w-28 max-w-full shrink-0"
                  aria-label={t`${bot.name} runs on`}
                  value={activeMachineId}
                  options={machineOptions}
                  onValueChange={(value) =>
                    setSelectedMachines((prev) => ({ ...prev, [bot.id]: value }))
                  }
                  disabled={pending}
                />
                <OptionSelect
                  className="w-fit min-w-24 max-w-full shrink-0"
                  aria-label={t`${bot.name} agent`}
                  value={activeAgent}
                  options={agentSelectOptions}
                  onValueChange={(value) =>
                    setSelectedAgents((prev) => ({ ...prev, [bot.id]: value }))
                  }
                  disabled={pending}
                />
                <OptionSelect<DaemonPermissionMode>
                  className="w-fit min-w-28 max-w-full shrink-0"
                  aria-label={t`${bot.name} permission mode`}
                  value={activePermission}
                  options={DAEMON_PERMISSION_OPTIONS}
                  onValueChange={(value) =>
                    setSelectedPermissions((prev) => ({ ...prev, [bot.id]: value }))
                  }
                  disabled={pending}
                />
                <Field className="min-w-0 flex-1 basis-40">
                  <FieldLabel htmlFor={`${cwdId}-${bot.id}`} className="sr-only">
                    <Trans>Directory</Trans>
                  </FieldLabel>
                  <Input
                    id={`${cwdId}-${bot.id}`}
                    name="cwd"
                    defaultValue={pin?.cwd ?? ""}
                    placeholder={t`Directory`}
                    disabled={pending}
                  />
                </Field>
                <Button type="submit" size="sm" className="shrink-0" disabled={pending}>
                  <Trans>Save</Trans>
                </Button>
              </form>
            }
          />
        );
      })}
      {error ? (
        <p role="alert" className="px-4 py-3 text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
    </SettingsGroup>
  );
}
