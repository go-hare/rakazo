import { Trans, useLingui } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { BOT_INSTRUCTIONS_MAX_LENGTH, BOT_NAME_MAX_LENGTH } from "@rakazo/contracts";
import {
  newBotLook,
  newBotLookInput,
  newBotPreviewIdentity,
  ORGANIC_PREVIEW_IDENTITIES,
} from "@rakazo/core";
import {
  BotAvatar,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
  Textarea,
} from "@rakazo/ui-web";
import { Check, ChevronDown, Cpu, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DaemonMachine, DaemonPermissionMode } from "../../../lib/daemon-machines";
import {
  BOT_ROLE_TEMPLATES,
  buildDaemonRuntimeChoices,
  DAEMON_PERMISSION_OPTIONS,
  listDaemonMachines,
} from "../../../lib/daemon-machines";
import { useSave } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { rpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { BotLookPicker } from "./avatar-studio-popover";

export interface CreateBotDialogInput {
  name: string;
  color: string;
  /** Reserve the logo preview's persistent seed through creation and retries. */
  id?: string;
  /** The organic family the preview drew; omitted when a studio shape is picked. */
  avatarFamily?: number;
  description?: string;
  instructions?: string;
  runtime?: {
    machineId: string;
    agent: string;
    cwd: string;
    permission: DaemonPermissionMode;
    useRakazoModel?: boolean;
  };
  skillIds?: string[];
}

/** Mounted only while open; the parent unmounts it from `onCancel` or after `onCreate`. */
export function CreateBotDialog({
  avatarSet,
  onCancel,
  onCreate,
}: {
  /** The account's set: the server gives it to the new bot, so the preview draws it too. */
  avatarSet: BotAvatarSet;
  onCancel: () => void;
  onCreate: (input: CreateBotDialogInput, client: RpcClient) => Promise<void>;
}) {
  const { t } = useLingui();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [look, setLook] = useState(newBotLook);
  const [machines, setMachines] = useState<DaemonMachine[]>([]);
  const [runtimeValue, setRuntimeValue] = useState("");
  const [cwd, setCwd] = useState("");
  const [permission, setPermission] = useState<DaemonPermissionMode>("default");
  const [useRakazoModel, setUseRakazoModel] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [availableSkills, setAvailableSkills] = useState<
    Array<{ id: string; name: string; description: string }>
  >([]);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    void listDaemonMachines()
      .then((res) => {
        if (!alive) return;
        setMachines(res.machines);
        const choices = buildDaemonRuntimeChoices(res.machines);
        const preferred = choices.find((c) => c.online) ?? choices[0];
        if (preferred) {
          setRuntimeValue(preferred.value);
          setCwd(preferred.cwd || (preferred.kind === "cloud" ? "/workspace" : ""));
          setUseRakazoModel(preferred.kind === "cloud");
        }
      })
      .catch(() => undefined);
    if (typeof rpc.agentSkills?.list === "function") {
      void rpc.agentSkills
        .list()
        .then((list) => {
          if (alive) setAvailableSkills(list);
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, []);

  const runtimeChoices = useMemo(() => buildDaemonRuntimeChoices(machines), [machines]);
  const runtimeOptions = useMemo(
    () => runtimeChoices.map((choice) => ({ value: choice.value, label: choice.label })),
    [runtimeChoices],
  );
  const selectedRuntime = useMemo(
    () => runtimeChoices.find((choice) => choice.value === runtimeValue),
    [runtimeChoices, runtimeValue],
  );

  const identity = newBotPreviewIdentity(avatarSet, look);
  // Creating the bot closes this dialog, so a success keeps it held.
  const save = useSave({ save: onCreate, closesScreen: true });
  const submitting = save.pending;
  const error = save.error ? errorText(save.error, t`Could not create bot`) : null;
  const trimmed = name.trim();
  const needsCwd = Boolean(runtimeValue) && !cwd.trim();

  function create() {
    if (!trimmed || submitting || needsCwd) return;
    const payload: CreateBotDialogInput = {
      name: trimmed,
      ...newBotLookInput(avatarSet, look),
    };
    if (description.trim()) payload.description = description.trim();
    if (instructions.trim()) payload.instructions = instructions.trim();
    if (runtimeValue) {
      const [machineId, agent] = runtimeValue.split("::");
      if (machineId && cwd.trim()) {
        payload.runtime = {
          machineId,
          agent: agent || (selectedRuntime?.kind === "cloud" ? "opencode" : "claude"),
          cwd: cwd.trim(),
          permission,
          useRakazoModel,
        };
      }
    }
    if (selectedSkillIds.length > 0) {
      payload.skillIds = selectedSkillIds;
    }
    save.run(payload);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        initialFocus={nameRef}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
        data-testid="create-bot-dialog"
      >
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-center">
              <Trans>New bot</Trans>
            </DialogTitle>
          </DialogHeader>
          <div className="flex justify-center py-1">
            <BotAvatar color={look.color} identity={identity} size={84} avatarSet={avatarSet} />
          </div>
          <Input
            ref={nameRef}
            aria-label={t`Name`}
            placeholder={t`Name your Bot`}
            value={name}
            maxLength={BOT_NAME_MAX_LENGTH}
            onChange={(event) => setName(event.target.value)}
            className="text-center"
          />
          {error ? (
            <p
              role="alert"
              data-testid="create-bot-error"
              className="text-body-sm text-destructive"
            >
              {error}
            </p>
          ) : null}
          <BotLookPicker
            value={look.color}
            identity={identity}
            organicIdentities={ORGANIC_PREVIEW_IDENTITIES}
            avatarSet={avatarSet}
            onChange={(color, picked) => {
              setLook((current) => ({ ...current, color, identity: picked ?? current.identity }));
            }}
          />

          {/* Unified Daemon runtime picker (Local + Cloud Sandbox) */}
          {runtimeChoices.length > 0 ? (
            <div className="space-y-2 rounded-xl border border-border/70 bg-muted/30 p-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted-foreground">
                <Cpu className="size-3.5" />
                <span>运行环境（本机 / 云沙箱）</span>
              </div>
              <OptionSelect
                size="sm"
                aria-label="运行环境"
                value={runtimeValue}
                options={runtimeOptions}
                onValueChange={(next) => {
                  setRuntimeValue(next);
                  const found = runtimeChoices.find((c) => c.value === next);
                  if (found) {
                    if (found.kind === "cloud") {
                      setCwd(found.cwd || "/workspace");
                      setUseRakazoModel(true);
                    } else {
                      if (!cwd.trim() || cwd.trim() === "/workspace") {
                        setCwd(found.cwd || "");
                      }
                      setUseRakazoModel(false);
                    }
                  }
                }}
                disabled={submitting}
              />
              {runtimeValue ? (
                <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-[1fr_140px]">
                  <Input
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder={
                      selectedRuntime?.kind === "cloud"
                        ? "/workspace"
                        : "默认工作目录（未指定项目时生效，如 /Users/you/project）"
                    }
                    className="h-8 text-[12px]"
                    disabled={submitting}
                  />
                  <OptionSelect<DaemonPermissionMode>
                    size="sm"
                    aria-label="执行权限"
                    value={permission}
                    options={DAEMON_PERMISSION_OPTIONS}
                    onValueChange={setPermission}
                    disabled={submitting}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Optional collapsed AGENT.md & Skills configuration */}
          <div className="rounded-xl border border-border/60 bg-muted/20">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              aria-expanded={advancedOpen}
              className="flex w-full items-center justify-between px-3 py-2 text-[12px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <span className="inline-flex items-center gap-1.5">
                <Sparkles className="size-3.5" />
                <span>
                  角色指令（AGENT.md）与技能
                  {instructions.trim() || selectedSkillIds.length > 0 ? " · 已配置" : "（可选）"}
                </span>
              </span>
              <ChevronDown
                className={`size-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""}`}
              />
            </button>
            {advancedOpen ? (
              <div className="space-y-3 border-t border-border/60 px-3 py-2.5">
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-muted-foreground">快捷角色模板</div>
                  <div className="flex flex-wrap gap-1.5">
                    {BOT_ROLE_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => {
                          setDescription(tpl.description);
                          setInstructions(tpl.instructions);
                        }}
                        className="rounded-md border border-border/70 bg-background px-2 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        {tpl.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    AGENT.md 指令
                  </div>
                  <Textarea
                    rows={4}
                    maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder="定义此 Bot 的角色定位、编码规范与协作习惯..."
                    className="text-[12px]"
                    disabled={submitting}
                  />
                </div>
                {availableSkills.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      挂载技能（{selectedSkillIds.length}）
                    </div>
                    <div className="rk-scroll flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                      {availableSkills.map((skill) => {
                        const active = selectedSkillIds.includes(skill.id);
                        return (
                          <button
                            key={skill.id}
                            type="button"
                            onClick={() =>
                              setSelectedSkillIds((prev) =>
                                prev.includes(skill.id)
                                  ? prev.filter((id) => id !== skill.id)
                                  : [...prev, skill.id],
                              )
                            }
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px] transition-colors ${
                              active
                                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                                : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {active ? <Check className="size-3 text-primary" /> : null}
                            <span>{skill.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="submit" disabled={!trimmed || needsCwd || submitting}>
              <Trans>Create</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
