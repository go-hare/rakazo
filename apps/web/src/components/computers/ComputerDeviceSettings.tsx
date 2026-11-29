import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input } from "@rakazo/ui-web";
import { queryOptions } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useState } from "react";
import type {
  DaemonMachine,
  DaemonMachineAgent,
  DaemonPermissionMode,
  DaemonPin,
} from "../../lib/daemon-machines";
import {
  listDaemonMachines,
  pinDaemonMachine,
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

const SELECT_CLASS =
  "h-8 rounded-md border border-input bg-background px-2 text-body-sm text-foreground shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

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
  const [bots, setBots] = useState<Bot[]>([]);
  const [pending, setPending] = useState(false);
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
    } catch {
      setError(t`Could not change`);
    } finally {
      await load();
      setPending(false);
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
        <SettingsRow
          key={machine.id}
          label={
            <div className="min-w-0">
              <p className="flex min-w-0 items-baseline gap-2">
                <span className="truncate">{machine.name}</span>
                <span className="shrink-0 text-body-sm text-muted-foreground">
                  {machine.online ? <Trans>Connected</Trans> : <Trans>Offline</Trans>}
                </span>
              </p>
              {machine.agents?.length ? (
                <p className="truncate text-body-sm text-muted-foreground">
                  {machine.agents.map((item) => item.id).join(", ")}
                </p>
              ) : null}
            </div>
          }
          control={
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
          }
        />
      ))}
      {shownBots.map((bot) => {
        const pin = pins[bot.id];
        const pinnedMachineExists = Boolean(
          pin?.machineId && machines.some((m) => m.id === pin.machineId),
        );
        const defaultMachineId = pinnedMachineExists ? (pin?.machineId ?? "") : "";
        const activeMachineId = selectedMachines[bot.id] ?? defaultMachineId;
        const activeMachine = machines.find((m) => m.id === activeMachineId);
        const agentOptions = agentOptionsFor(activeMachine, pin?.agent);
        const defaultAgent =
          pin?.agent ??
          (agentOptions.some((o) => o.id === "claude")
            ? "claude"
            : (agentOptions[0]?.id ?? "claude"));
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
                    String(data.get("machine") ?? ""),
                    String(data.get("cwd") ?? ""),
                    String(data.get("agent") ?? defaultAgent),
                    (String(data.get("permission") ?? pin?.permission ?? "default") ||
                      "default") as DaemonPermissionMode,
                  );
                }}
              >
                <select
                  key={`${defaultMachineId}:${machines.map((m) => m.id).join(",")}`}
                  className={`${SELECT_CLASS} max-w-full min-w-28 shrink-0`}
                  name="machine"
                  aria-label={t`${bot.name} runs on`}
                  defaultValue={defaultMachineId}
                  onChange={(event) =>
                    setSelectedMachines((prev) => ({ ...prev, [bot.id]: event.target.value }))
                  }
                  disabled={pending}
                >
                  <option value="">{t`Server`}</option>
                  {machines.map((machine) => (
                    <option key={machine.id} value={machine.id}>
                      {machine.name}
                    </option>
                  ))}
                </select>
                <select
                  key={`${activeMachineId}:${agentOptions.map((o) => o.id).join(",")}`}
                  className={`${SELECT_CLASS} max-w-full min-w-24 shrink-0`}
                  name="agent"
                  aria-label={t`${bot.name} agent`}
                  defaultValue={defaultAgent}
                  disabled={pending}
                >
                  {agentOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <select
                  key={`${bot.id}:${pin?.permission ?? "default"}`}
                  className={`${SELECT_CLASS} max-w-full min-w-28 shrink-0`}
                  name="permission"
                  aria-label={t`${bot.name} permission mode`}
                  defaultValue={pin?.permission ?? "default"}
                  disabled={pending}
                >
                  <option value="default">每次询问</option>
                  <option value="acceptEdits">自动编辑</option>
                  <option value="bypassPermissions">全自动免审批</option>
                  <option value="plan">只读计划</option>
                </select>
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
