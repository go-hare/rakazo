import { ChatMarkdown } from "@rakazo/chat-ui/web";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Check,
  ChevronDown,
  Cloud,
  Cpu,
  FolderOpen,
  KeyRound,
  Monitor,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CloudScreenDialog } from "../../../components/computers/CloudScreenDialog";
import type {
  BotSkillItem,
  DaemonPermissionMode,
} from "../../../lib/daemon-machines";
import {
  buildDaemonRuntimeChoices,
  DAEMON_PERMISSION_OPTIONS,
  getCachedDaemonMachines,
  listBotSkills,
  pinDaemonMachine,
  probeDaemonMachine,
  refreshDaemonMachinesCache,
  setBotSkills,
  subscribeDaemonMachines,
} from "../../../lib/daemon-machines";
import { rpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { PanelSection } from "./bot-settings-sections";

export const DAEMON_MACHINES_QUERY_KEY = ["daemon-machines-state"] as const;

export function useDaemonMachinesQuery() {
  const [data, setData] = useState(() => getCachedDaemonMachines());
  const [isLoading, setIsLoading] = useState(() => data === null);

  useEffect(() => {
    const unsub = subscribeDaemonMachines(() => {
      setData(getCachedDaemonMachines());
      setIsLoading(false);
    });
    if (getCachedDaemonMachines() === null) {
      void refreshDaemonMachinesCache(false).finally(() => setIsLoading(false));
    }
    return unsub;
  }, []);

  const refetch = () => refreshDaemonMachinesCache(true);
  return { data, isLoading, refetch };
}

/** Compact runtime status pill shown in Chat header for every Bot. */
export function BotHeaderRuntimePill({
  botId,
  onClick,
}: {
  botId: string;
  onClick?: () => void;
}) {
  const { data } = useDaemonMachinesQuery();
  if (!data) return null;
  const pin = data.pins[botId];
  const machine = pin?.machineId ? data.machines.find((m) => m.id === pin.machineId) : undefined;
  if (!pin?.machineId || !machine) {
    return (
      <button
        type="button"
        onClick={onClick}
        data-testid="chat-runtime-pill"
        title="点击绑定本机或云沙箱运行时"
        className="inline-flex h-6 max-w-[200px] items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/15 dark:text-amber-300"
      >
        <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
        <span className="truncate">未绑定运行时</span>
      </button>
    );
  }
  const isCloud = machine.kind === "cloud";
  const agentId = pin.agent || (isCloud ? "opencode" : "claude");
  const agentInfo = machine.agents?.find((a) => a.id === agentId);
  const dotClass = machine.online
    ? "bg-emerald-500"
    : isCloud
      ? "bg-amber-500"
      : "bg-muted-foreground/50";
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="chat-runtime-pill"
      title={`${isCloud ? "[云沙箱] " : "[本机] "}${machine.name} · ${agentId}${agentInfo?.version ? ` (${agentInfo.version})` : ""} · ${pin.cwd}`}
      className="inline-flex h-6 max-w-[220px] items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      <span className={`size-1.5 shrink-0 rounded-full ${dotClass}`} />
      {isCloud ? <Cloud className="size-3 shrink-0 text-sky-500" /> : null}
      <span className="truncate">
        {machine.name} · {agentId}
      </span>
    </button>
  );
}

/** Direct runtime switcher inside the Chat Bot Panel (unified Local + Cloud Sandbox Daemon runtimes). */
export function BotRuntimeSection({ botId }: { botId: string }) {
  const { data, isLoading, refetch } = useDaemonMachinesQuery();
  const machines = data?.machines ?? [];
  const pin = data?.pins[botId];

  const runtimeChoices = useMemo(() => buildDaemonRuntimeChoices(machines), [machines]);
  const savedRuntimeValue = useMemo(() => {
    if (!pin?.machineId) return "";
    const machine = machines.find((m) => m.id === pin.machineId);
    const agentId = pin.agent || (machine?.kind === "cloud" ? "opencode" : "claude");
    return `${pin.machineId}::${agentId}`;
  }, [pin, machines]);

  const [expanded, setExpanded] = useState(false);
  const [runtimeValue, setRuntimeValue] = useState(savedRuntimeValue);
  const [cwd, setCwd] = useState(pin?.cwd ?? "");
  const [permission, setPermission] = useState<DaemonPermissionMode>(pin?.permission ?? "default");
  const [useRakazoModel, setUseRakazoModel] = useState<boolean>(false);
  const [screenOpen, setScreenOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [botId]);

  useEffect(() => {
    if (expanded) return;
    const nextRuntime = savedRuntimeValue || runtimeChoices[0]?.value || "";
    const [nextMachineId] = nextRuntime.split("::");
    const nextMachine = machines.find((m) => m.id === nextMachineId);
    setRuntimeValue(nextRuntime);
    setCwd(pin?.cwd ?? nextMachine?.cwd ?? (nextMachine?.kind === "cloud" ? "/workspace" : ""));
    setPermission(pin?.permission ?? "default");
    setUseRakazoModel(
      pin?.useRakazoModel !== null && pin?.useRakazoModel !== undefined
        ? pin.useRakazoModel
        : nextMachine?.kind === "cloud",
    );
  }, [
    botId,
    expanded,
    savedRuntimeValue,
    pin?.cwd,
    pin?.permission,
    pin?.useRakazoModel,
    machines,
    runtimeChoices,
  ]);

  const selectedMachine = useMemo(() => {
    if (!runtimeValue) return undefined;
    const [machineId] = runtimeValue.split("::");
    return machines.find((m) => m.id === machineId);
  }, [machines, runtimeValue]);

  const currentMachine = pin?.machineId
    ? machines.find((m) => m.id === pin.machineId)
    : undefined;
  const currentIsCloud = currentMachine?.kind === "cloud";
  const currentAgentId = pin?.agent || (currentIsCloud ? "opencode" : "claude");
  const currentAgentInfo = currentMachine?.agents?.find((a) => a.id === currentAgentId);
  const currentUsesRakazoModel =
    pin?.useRakazoModel !== null && pin?.useRakazoModel !== undefined
      ? pin.useRakazoModel
      : Boolean(currentIsCloud);

  const selectOptions = useMemo(() => {
    const opts = runtimeChoices.map((choice) => ({ value: choice.value, label: choice.label }));
    if (runtimeValue && !opts.some((o) => o.value === runtimeValue)) {
      const [mId, aId] = runtimeValue.split("::");
      opts.push({
        value: runtimeValue,
        label: `${currentMachine?.name ?? mId} · ${aId ?? "opencode"}`,
      });
    }
    return opts;
  }, [runtimeChoices, runtimeValue, currentMachine?.name]);

  const handleRuntimeChange = (next: string) => {
    setRuntimeValue(next);
    const [machineId] = next.split("::");
    const targetMachine = machines.find((m) => m.id === machineId);
    if (targetMachine) {
      if (targetMachine.kind === "cloud") {
        setCwd(targetMachine.cwd || "/workspace");
        setUseRakazoModel(true);
      } else {
        if (!cwd.trim() || cwd.trim() === "/workspace") {
          setCwd(targetMachine.cwd || "");
        }
        setUseRakazoModel(false);
      }
    }
  };

  const handleSave = async () => {
    if (!runtimeValue) {
      toast.error("请先连接本机或创建云沙箱运行时");
      return;
    }
    setSaving(true);
    try {
      const [machineId, agentId] = runtimeValue.split("::");
      const dir = cwd.trim();
      if (!dir) {
        toast.error("请填写工作目录");
        setSaving(false);
        return;
      }
      await pinDaemonMachine(
        botId,
        machineId!,
        dir,
        agentId || (selectedMachine?.kind === "cloud" ? "opencode" : "claude"),
        permission,
        useRakazoModel,
      );
      toast.success("已保存运行时绑定");
      await refetch();
      setExpanded(false);
    } catch (err) {
      toast.error(errorText(err, "保存运行时失败"));
    } finally {
      setSaving(false);
    }
  };

  const handleProbe = async () => {
    const onlineMachines = machines.filter((m) => m.online);
    if (onlineMachines.length === 0) return;
    setProbing(true);
    try {
      await Promise.all(onlineMachines.map((m) => probeDaemonMachine(m.id).catch(() => undefined)));
      setTimeout(() => {
        void refetch();
        setProbing(false);
      }, 900);
    } catch {
      setProbing(false);
    }
  };

  if (isLoading && !data) return null;

  return (
    <PanelSection
      label="运行时"
      action={
        <div className="flex items-center gap-1">
          {currentIsCloud && currentMachine?.guiEnabled && currentMachine.online && currentMachine.guiUrl ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="bot-panel-open-gui"
              onClick={() => setScreenOpen(true)}
            >
              <Monitor className="mr-1 size-3.5 text-sky-500" />
              桌面
            </Button>
          ) : null}
          {machines.some((m) => m.online) ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="重新探测运行时 CLI"
              aria-label="重新探测运行时"
              disabled={probing}
              onClick={() => void handleProbe()}
            >
              <RefreshCw className={`size-3.5 text-muted-foreground ${probing ? "animate-spin" : ""}`} />
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "收起" : "配置"}
          </Button>
        </div>
      }
    >
      <div
        data-testid="bot-runtime-section"
        className="space-y-2.5 rounded-xl bg-muted/50 px-3.5 py-2.5 text-[12px]"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {currentMachine ? (
              <span
                className={`size-2 shrink-0 rounded-full ${
                  currentMachine.online
                    ? "bg-emerald-500"
                    : currentIsCloud
                      ? "bg-amber-500"
                      : "bg-muted-foreground/50"
                }`}
              />
            ) : (
              <Cpu className="size-3.5 shrink-0 text-amber-500" />
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 truncate font-medium text-foreground">
                {currentMachine ? (
                  <>
                    <span className="shrink-0 rounded bg-background px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {currentIsCloud ? "云沙箱" : "本机"}
                    </span>
                    <span className="truncate">
                      {currentMachine.name} · {currentAgentId}
                    </span>
                  </>
                ) : (
                  <span className="text-amber-700 dark:text-amber-300">未绑定运行时</span>
                )}
              </div>
              {currentMachine ? (
                <div className="truncate text-[11px] text-muted-foreground">
                  {currentAgentInfo?.version ? `v${currentAgentInfo.version} · ` : ""}
                  {pin?.cwd || "未设置目录"}
                  {currentUsesRakazoModel ? " · 复用模型设置" : ""}
                </div>
              ) : (
                <div className="truncate text-[11px] text-muted-foreground">
                  {runtimeChoices.length > 0
                    ? `检测到 ${runtimeChoices.length} 个可用运行时，点击「配置」绑定`
                    : "请先在「设置 → 电脑」连接本机或创建云沙箱"}
                </div>
              )}
            </div>
          </div>
          {currentMachine ? (
            <span className="shrink-0 rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
              {DAEMON_PERMISSION_OPTIONS.find((o) => o.value === (pin?.permission ?? "default"))?.label ??
                "每次询问"}
            </span>
          ) : null}
        </div>

        {expanded ? (
          <div className="space-y-2.5 border-t border-border/60 pt-2.5">
            {selectOptions.length === 0 ? (
              <p className="text-[11.5px] text-muted-foreground">
                当前没有可用运行节点。请前往「设置 → 电脑」连接本机或一键创建云沙箱。
              </p>
            ) : (
              <>
                <div className="space-y-1">
                  <div className="text-[11px] text-muted-foreground">选择运行时</div>
                  <OptionSelect
                    size="sm"
                    aria-label="Bot 运行时"
                    value={runtimeValue}
                    options={selectOptions}
                    onValueChange={handleRuntimeChange}
                    disabled={saving}
                  />
                </div>

                <div className="space-y-1">
                  <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <FolderOpen className="size-3" />
                    <span>默认工作目录</span>
                  </div>
                  <Input
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder={
                      selectedMachine?.kind === "cloud"
                        ? "/workspace"
                        : selectedMachine?.cwd || "/path/to/workspace"
                    }
                    className="h-8 text-[12px]"
                    disabled={saving}
                  />
                  <p className="text-[10.5px] text-muted-foreground">
                    私聊或未关联项目时生效；工单所属项目若配置了工作目录/仓库，优先按项目执行。
                  </p>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Terminal className="size-3" />
                    <span>执行权限</span>
                  </div>
                  <OptionSelect<DaemonPermissionMode>
                    size="sm"
                    aria-label="Bot 执行权限"
                    value={permission}
                    options={DAEMON_PERMISSION_OPTIONS}
                    onValueChange={setPermission}
                    disabled={saving}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 px-2.5 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1 text-[11.5px] font-medium text-foreground">
                      <KeyRound className="size-3 shrink-0 text-muted-foreground" />
                      <span>复用「设置 → 模型」凭据</span>
                    </div>
                    <p className="text-[10.5px] text-muted-foreground">
                      {selectedMachine?.kind === "cloud"
                        ? "云沙箱默认通过短期代理复用模型设置"
                        : "关闭时使用本机 CLI 自身登录账号"}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useRakazoModel}
                    aria-label="复用设置中的模型凭据"
                    disabled={saving}
                    onClick={() => setUseRakazoModel((v) => !v)}
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                      useRakazoModel ? "bg-foreground" : "bg-muted-foreground/30"
                    }`}
                  >
                    <span
                      className={`inline-block size-3.5 rounded-full bg-background transition-transform ${
                        useRakazoModel ? "translate-x-4.5" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              </>
            )}

            <div className="flex justify-end gap-1.5 pt-0.5">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={saving}
                onClick={() => setExpanded(false)}
              >
                取消
              </Button>
              {selectOptions.length > 0 ? (
                <Button
                  type="button"
                  size="xs"
                  disabled={saving}
                  onClick={() => void handleSave()}
                >
                  {saving ? "保存中..." : "保存运行时"}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      {screenOpen && currentMachine?.guiUrl ? (
        <CloudScreenDialog
          open
          onOpenChange={setScreenOpen}
          machineName={currentMachine.name}
          guiUrl={currentMachine.guiUrl}
        />
      ) : null}
    </PanelSection>
  );
}

/** Bot-scoped Skills manager right inside the Chat Bot Panel (synced to Go Daemon on every turn). */
export function BotSkillsSection({ botId }: { botId: string }) {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["bot-skills", botId] as const, [botId]);
  const { data, isLoading, refetch } = useQuery({
    queryKey,
    queryFn: () => listBotSkills(botId),
    retry: false,
  });

  const skills = data?.skills ?? [];
  const mountedIds = data?.skillIds ?? [];
  const mountedSkills = useMemo(
    () => mountedIds.map((id) => skills.find((s) => s.id === id)).filter((s): s is BotSkillItem => Boolean(s)),
    [mountedIds, skills],
  );

  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [previewSkill, setPreviewSkill] = useState<BotSkillItem | null>(null);

  // Quick-create Skill modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newBody, setNewBody] = useState("");
  const [creating, setCreating] = useState(false);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [skills, search]);

  const toggleSkill = async (skillId: string) => {
    const nextIds = mountedIds.includes(skillId)
      ? mountedIds.filter((id) => id !== skillId)
      : [...mountedIds, skillId];
    setSaving(true);
    try {
      const saved = await setBotSkills(botId, nextIds);
      queryClient.setQueryData(queryKey, { skillIds: saved, skills });
    } catch (err) {
      toast.error(errorText(err, "更新技能挂载失败"));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    const description = newDesc.trim();
    const body = newBody.trim();
    if (!name || !description) {
      toast.error("请填写技能名称与简介");
      return;
    }
    setCreating(true);
    try {
      const created = await rpc.agentSkills.create({
        name,
        description,
        body: body || `# ${name}\n\n${description}`,
      });
      await setBotSkills(botId, [...mountedIds, created.id]);
      setNewName("");
      setNewDesc("");
      setNewBody("");
      setCreateOpen(false);
      await refetch();
      toast.success(`已创建并挂载技能「${created.name}」`);
    } catch (err) {
      toast.error(errorText(err, "创建技能失败"));
    } finally {
      setCreating(false);
    }
  };

  if (isLoading && !data) return null;

  return (
    <PanelSection
      label={
        <span className="inline-flex items-center gap-1.5">
          <span>技能 (Skills)</span>
          {mountedSkills.length > 0 ? (
            <span className="rounded-full bg-muted px-1.5 py-0.2 text-[10px] font-medium tabular-nums text-muted-foreground">
              {mountedSkills.length}
            </span>
          ) : null}
        </span>
      }
      action={
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title="新建技能"
            aria-label="新建技能"
            onClick={() => setCreateOpen(true)}
          >
            <Plus className="size-3.5 text-muted-foreground" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setPickerOpen((v) => !v)}
          >
            <ChevronDown
              className={`size-3.5 transition-transform ${pickerOpen ? "rotate-180" : ""}`}
            />
          </Button>
        </div>
      }
    >
      <div
        data-testid="bot-skills-section"
        className="space-y-2 rounded-xl bg-muted/50 px-3.5 py-2.5 text-[12px]"
      >
        {mountedSkills.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {mountedSkills.map((skill) => (
              <button
                key={skill.id}
                type="button"
                onClick={() => setPreviewSkill(skill)}
                title={skill.description}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-background px-2 py-0.5 text-[11.5px] font-medium text-foreground transition-colors hover:border-foreground/30"
              >
                <Sparkles className="size-3 shrink-0 text-amber-500" />
                <span className="truncate">{skill.name}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="text-[11.5px] text-muted-foreground">
            尚未挂载技能。挂载后会自动同步给运行节点（SKILL.md）。
          </div>
        )}

        {pickerOpen ? (
          <div className="space-y-2 border-t border-border/60 pt-2">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索空间技能或内置技能..."
              className="h-7 text-[12px]"
            />
            <div className="rk-scroll max-h-48 space-y-1 overflow-y-auto">
              {filteredSkills.map((skill) => {
                const active = mountedIds.includes(skill.id);
                return (
                  <button
                    key={skill.id}
                    type="button"
                    disabled={saving}
                    onClick={() => void toggleSkill(skill.id)}
                    className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                      active
                        ? "bg-background text-foreground shadow-2xs"
                        : "text-muted-foreground hover:bg-background/60 hover:text-foreground"
                    }`}
                  >
                    <span
                      className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background"
                      }`}
                    >
                      {active ? <Check className="size-3" /> : null}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12px] font-medium text-foreground">
                          {skill.name}
                        </span>
                        {skill.source === "builtin" ? (
                          <span className="shrink-0 rounded bg-muted px-1 text-[9.5px] text-muted-foreground">
                            内置
                          </span>
                        ) : null}
                      </div>
                      {skill.description ? (
                        <div className="line-clamp-1 text-[11px] text-muted-foreground">
                          {skill.description}
                        </div>
                      ) : null}
                    </div>
                  </button>
                );
              })}
              {filteredSkills.length === 0 ? (
                <div className="py-3 text-center text-[11px] text-muted-foreground">
                  没有匹配的技能
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* Skill Preview Dialog (mounted only while open) */}
      {previewSkill ? (
        <Dialog open onOpenChange={(o) => !o && setPreviewSkill(null)}>
          <DialogContent className="max-h-[80dvh] max-w-xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-[15px]">
                <BookOpen className="size-4 text-muted-foreground" />
                <span>{previewSkill.name}</span>
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-3">
              {previewSkill.description ? (
                <p className="text-[12.5px] text-muted-foreground">{previewSkill.description}</p>
              ) : null}
              <div className="rounded-lg border bg-muted/25 p-3 text-[13px] leading-relaxed">
                <ChatMarkdown>{previewSkill.content}</ChatMarkdown>
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => {
                  const id = previewSkill.id;
                  setPreviewSkill(null);
                  void toggleSkill(id);
                }}
              >
                取消挂载
              </Button>
              <Button type="button" size="sm" onClick={() => setPreviewSkill(null)}>
                关闭
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}

      {/* Quick Create Skill Dialog (mounted only while open) */}
      {createOpen ? (
        <Dialog open onOpenChange={setCreateOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle className="text-[15px]">新建技能（SKILL.md）</DialogTitle>
            </DialogHeader>
            <form onSubmit={(e) => void handleCreateSkill(e)} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-[12px] font-medium">技能名称</label>
                <Input
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="例如：git-pr-review、vitest-testing"
                  disabled={creating}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[12px] font-medium">适用场景简介</label>
                <Input
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="说明 Bot 在什么任务下应启用此技能"
                  disabled={creating}
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[12px] font-medium">技能正文（Markdown）</label>
                <Textarea
                  rows={7}
                  value={newBody}
                  onChange={(e) => setNewBody(e.target.value)}
                  placeholder="写明操作步骤、命令规范与检查清单..."
                  disabled={creating}
                  className="font-mono text-[12px]"
                />
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={creating}
                  onClick={() => setCreateOpen(false)}
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={creating || !newName.trim() || !newDesc.trim()}
                >
                  {creating ? "创建中..." : "创建并挂载"}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}
    </PanelSection>
  );
}
