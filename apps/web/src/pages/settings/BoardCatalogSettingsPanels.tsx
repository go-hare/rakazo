import type {
  BoardLabelConfig,
  BoardPropertyDef,
  BoardPropertyOption,
  BoardPropertyType,
  BoardQuickAction,
  BoardWorkflow,
} from "@rakazo/contracts";
import { DEFAULT_BOARD_WORKFLOW, normalizeBoardWorkflow } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
  Spinner,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Calendar,
  Check,
  CheckSquare,
  Hash,
  Link2,
  ListChecks,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Type,
  X,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { StatusGlyph, TicketBotAvatar } from "../space/board/board-icons";

const COLOR_PRESETS = [
  "#3b82f6",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#10b981",
  "#06b6d4",
  "#6366f1",
  "#6b7280",
  "#71717a",
] as const;

const PROPERTY_TYPE_OPTIONS: ReadonlyArray<{ value: BoardPropertyType; label: string }> = [
  { value: "text", label: "单行文本" },
  { value: "number", label: "数字" },
  { value: "select", label: "单选下拉" },
  { value: "date", label: "日期" },
  { value: "checkbox", label: "复选开关" },
  { value: "url", label: "链接 URL" },
];

const QUICK_ACTION_PRESETS: ReadonlyArray<Omit<BoardQuickAction, "id">> = [
  {
    name: "代码审查",
    description: "检查改动质量、边界条件与安全隐患并给出结论",
    prompt:
      "请对工单 {{ref}}（{{title}}）相关改动做一次全面代码审查：重点检查逻辑正确性、边界条件、性能与安全隐患，并在工单评论中给出具体审查意见。",
    targetBotId: null,
    setStatus: null,
  },
  {
    name: "补充单元测试",
    description: "为核心改动补齐回归与边界测试用例",
    prompt:
      "请为工单 {{ref}}（{{title}}）涉及的核心逻辑补充单元测试并运行验证，完成后在评论中汇报测试覆盖情况与执行结果。",
    targetBotId: null,
    setStatus: null,
  },
  {
    name: "总结当前进展",
    description: "梳理历史评论与执行记录，输出简明状态汇报",
    prompt:
      "请梳理工单 {{ref}}（{{title}}）的完整上下文、已完成项、待办项与风险点，并在评论中输出一份简洁的阶段性进展总结。",
    targetBotId: null,
    setStatus: null,
  },
];

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function slugifyPropKey(name: string, existing: ReadonlySet<string>): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const base = ascii && /^[a-z]/.test(ascii) ? ascii.slice(0, 28) : "prop";
  if (!existing.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}_${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `prop_${Date.now().toString(36).slice(-4)}`;
}

function PropertyTypeIcon({ type, className = "size-3.5" }: { type: BoardPropertyType; className?: string }) {
  switch (type) {
    case "text":
      return <Type className={className} />;
    case "number":
      return <Hash className={className} />;
    case "select":
      return <ListChecks className={className} />;
    case "date":
      return <Calendar className={className} />;
    case "checkbox":
      return <CheckSquare className={className} />;
    case "url":
      return <Link2 className={className} />;
  }
}

function useBoardConfigStore() {
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const queryClient = useQueryClient();
  const boardQuery = useQuery(queries.boards.get.queryOptions());
  const [saving, setSaving] = useState(false);

  const config = useMemo(
    () =>
      boardQuery.data?.workflow
        ? normalizeBoardWorkflow(boardQuery.data.workflow)
        : DEFAULT_BOARD_WORKFLOW,
    [boardQuery.data?.workflow],
  );

  const saveConfig = async (next: BoardWorkflow, successMessage: string) => {
    setSaving(true);
    try {
      await rpc.boards.updateWorkflow({ workflow: normalizeBoardWorkflow(next) });
      await queryClient.invalidateQueries({ queryKey: queries.boards.get.key() });
      toast.success(successMessage);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return { boardQuery, config, saving, saveConfig };
}

// =============================================================================
// 1. 标签 (Labels)
// =============================================================================
export function BoardLabelsSettingsPanel() {
  const queries = useSpaceQueries();
  const { boardQuery, config, saving, saveConfig } = useBoardConfigStore();
  const ticketsQuery = useQuery(queries.tickets.list.queryOptions({ input: {} }));
  const labels = config.labelsCatalog ?? [];

  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<{
    mode: "create" | "edit";
    id?: string;
    name: string;
    color: string;
    description: string;
  } | null>(null);

  const ticketCountsByLabel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of ticketsQuery.data?.tickets ?? []) {
      for (const l of t.labels ?? []) {
        const key = l.trim().toLowerCase();
        if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }, [ticketsQuery.data?.tickets]);

  const uncatalogedLabels = useMemo(() => {
    const catalogSet = new Set(labels.map((l) => l.name.trim().toLowerCase()));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of ticketsQuery.data?.tickets ?? []) {
      for (const raw of t.labels ?? []) {
        const clean = raw.trim();
        const lower = clean.toLowerCase();
        if (!clean || catalogSet.has(lower) || seen.has(lower)) continue;
        seen.add(lower);
        out.push(clean);
      }
    }
    return out;
  }, [labels, ticketsQuery.data?.tickets]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return labels;
    return labels.filter(
      (l) => l.name.toLowerCase().includes(q) || l.description.toLowerCase().includes(q),
    );
  }, [labels, search]);

  const commitEditor = () => {
    if (!editor) return;
    const cleanName = editor.name.trim();
    if (!cleanName) {
      toast.error("请输入标签名称");
      return;
    }
    const duplicate = labels.some(
      (l) => l.id !== editor.id && l.name.trim().toLowerCase() === cleanName.toLowerCase(),
    );
    if (duplicate) {
      toast.error(`标签「${cleanName}」已存在`);
      return;
    }
    const nextLabels: BoardLabelConfig[] =
      editor.mode === "create"
        ? [
            ...labels,
            {
              id: makeId("lbl"),
              name: cleanName,
              color: editor.color,
              description: editor.description.trim(),
            },
          ]
        : labels.map((l) =>
            l.id === editor.id
              ? { ...l, name: cleanName, color: editor.color, description: editor.description.trim() }
              : l,
          );
    setEditor(null);
    void saveConfig(
      { ...config, labelsCatalog: nextLabels },
      editor.mode === "create" ? `已创建标签「${cleanName}」` : `已更新标签「${cleanName}」`,
    );
  };

  const removeLabel = (target: BoardLabelConfig) => {
    void saveConfig(
      { ...config, labelsCatalog: labels.filter((l) => l.id !== target.id) },
      `已删除标签「${target.name}」`,
    );
  };

  const adoptLabel = (name: string) => {
    const next: BoardLabelConfig = {
      id: makeId("lbl"),
      name,
      color: COLOR_PRESETS[labels.length % COLOR_PRESETS.length]!,
      description: "",
    };
    void saveConfig({ ...config, labelsCatalog: [...labels, next] }, `已将「${name}」加入标签库`);
  };

  if (boardQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="board-labels-settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative w-64 max-w-full">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索标签..."
            className="h-8 pl-8 text-[13px]"
          />
        </div>
        <Button
          type="button"
          size="sm"
          disabled={saving}
          onClick={() =>
            setEditor({
              mode: "create",
              name: "",
              color: COLOR_PRESETS[labels.length % COLOR_PRESETS.length]!,
              description: "",
            })
          }
          className="gap-1.5"
        >
          <Plus className="size-3.5" />
          <span>新建标签</span>
        </Button>
      </div>

      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-xs">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-[13px] text-muted-foreground">
            {labels.length === 0
              ? "暂无标签。点击右上角「新建标签」创建配色标签，看板卡片与工单详情会自动同步显示。"
              : "没有匹配的标签。"}
          </div>
        ) : (
          filtered.map((item) => {
            const count = ticketCountsByLabel.get(item.name.toLowerCase()) ?? 0;
            return (
              <div
                key={item.id}
                className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-muted/25"
              >
                <span
                  className="size-3 shrink-0 rounded-full ring-1 ring-black/10"
                  style={{ backgroundColor: item.color }}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-foreground">{item.name}</span>
                    {count > 0 ? (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                        {count} 张工单
                      </span>
                    ) : null}
                  </div>
                  {item.description ? (
                    <p className="truncate text-[12px] text-muted-foreground">{item.description}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title={`编辑「${item.name}」`}
                    disabled={saving}
                    onClick={() =>
                      setEditor({
                        mode: "edit",
                        id: item.id,
                        name: item.name,
                        color: item.color,
                        description: item.description,
                      })
                    }
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title={`删除「${item.name}」`}
                    disabled={saving}
                    onClick={() => removeLabel(item)}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {uncatalogedLabels.length > 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-muted/20 p-3.5">
          <div className="mb-2 text-[12px] font-medium text-muted-foreground">
            工单中已使用但尚未纳入标签库的标签
          </div>
          <div className="flex flex-wrap gap-1.5">
            {uncatalogedLabels.map((name) => (
              <button
                key={name}
                type="button"
                disabled={saving}
                onClick={() => adoptLabel(name)}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[12px] hover:bg-muted"
              >
                <Tag className="size-3 text-muted-foreground" />
                <span>{name}</span>
                <Plus className="size-3 text-muted-foreground" />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <Dialog open={editor !== null} onOpenChange={(o) => !o && setEditor(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-[15px]">
              {editor?.mode === "create" ? "新建标签" : "编辑标签"}
            </DialogTitle>
          </DialogHeader>
          {editor ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">标签名称</label>
                <Input
                  autoFocus
                  value={editor.name}
                  onChange={(e) => setEditor((p) => (p ? { ...p, name: e.target.value } : null))}
                  placeholder="例如：bug、frontend、urgent"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">说明（可选）</label>
                <Input
                  value={editor.description}
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, description: e.target.value } : null))
                  }
                  placeholder="描述该标签的适用场景"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">颜色</label>
                <div className="flex flex-wrap gap-1.5">
                  {COLOR_PRESETS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setEditor((p) => (p ? { ...p, color: hex } : null))}
                      className={`flex size-6 items-center justify-center rounded-full border ${
                        editor.color.toLowerCase() === hex
                          ? "scale-110 ring-2 ring-foreground/60 ring-offset-1"
                          : "border-black/10"
                      }`}
                      style={{ backgroundColor: hex }}
                    >
                      {editor.color.toLowerCase() === hex ? (
                        <Check className="size-3 text-white" />
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button type="button" size="sm" onClick={commitEditor}>
              {editor?.mode === "create" ? "创建" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// =============================================================================
// 2. 属性 (Custom Properties)
// =============================================================================
export function BoardPropertiesSettingsPanel() {
  const { boardQuery, config, saving, saveConfig } = useBoardConfigStore();
  const properties = config.properties ?? [];

  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<{
    mode: "create" | "edit";
    id?: string;
    name: string;
    key: string;
    keyTouched: boolean;
    type: BoardPropertyType;
    description: string;
    options: BoardPropertyOption[];
    newOptionLabel: string;
  } | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return properties;
    return properties.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.key.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q),
    );
  }, [properties, search]);

  const addOptionToEditor = () => {
    if (!editor) return;
    const label = editor.newOptionLabel.trim();
    if (!label) return;
    const nextOpt: BoardPropertyOption = {
      id: makeId("opt"),
      label,
      color: COLOR_PRESETS[editor.options.length % COLOR_PRESETS.length]!,
    };
    setEditor((p) => (p ? { ...p, options: [...p.options, nextOpt], newOptionLabel: "" } : null));
  };

  const commitEditor = () => {
    if (!editor) return;
    const cleanName = editor.name.trim();
    if (!cleanName) {
      toast.error("请输入属性名称");
      return;
    }
    const existingKeys = new Set(properties.filter((p) => p.id !== editor.id).map((p) => p.key));
    const cleanKey = (
      editor.mode === "edit"
        ? editor.key
        : editor.keyTouched && editor.key.trim()
          ? editor.key.trim().toLowerCase()
          : slugifyPropKey(cleanName, existingKeys)
    ).trim();
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(cleanKey)) {
      toast.error("属性 Key 需以小写字母开头，仅含小写字母、数字、下划线或连字符");
      return;
    }
    if (existingKeys.has(cleanKey)) {
      toast.error(`属性 Key "${cleanKey}" 已存在`);
      return;
    }
    const cleanOptions = editor.type === "select" ? editor.options : [];
    const nextProperties: BoardPropertyDef[] =
      editor.mode === "create"
        ? [
            ...properties,
            {
              id: makeId("prop"),
              key: cleanKey,
              name: cleanName,
              type: editor.type,
              description: editor.description.trim(),
              options: cleanOptions,
            },
          ]
        : properties.map((p) =>
            p.id === editor.id
              ? {
                  ...p,
                  name: cleanName,
                  description: editor.description.trim(),
                  options: cleanOptions,
                }
              : p,
          );
    setEditor(null);
    void saveConfig(
      { ...config, properties: nextProperties },
      editor.mode === "create" ? `已创建属性「${cleanName}」` : `已更新属性「${cleanName}」`,
    );
  };

  const removeProperty = (target: BoardPropertyDef) => {
    void saveConfig(
      { ...config, properties: properties.filter((p) => p.id !== target.id) },
      `已删除属性「${target.name}」`,
    );
  };

  if (boardQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  const typeLabelOf = (type: BoardPropertyType) =>
    PROPERTY_TYPE_OPTIONS.find((o) => o.value === type)?.label ?? type;

  return (
    <div className="space-y-4" data-testid="board-properties-settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative w-64 max-w-full">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索属性..."
            className="h-8 pl-8 text-[13px]"
          />
        </div>
        <Button
          type="button"
          size="sm"
          disabled={saving}
          onClick={() =>
            setEditor({
              mode: "create",
              name: "",
              key: "",
              keyTouched: false,
              type: "select",
              description: "",
              options: [],
              newOptionLabel: "",
            })
          }
          className="gap-1.5"
        >
          <Plus className="size-3.5" />
          <span>新建属性</span>
        </Button>
      </div>

      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-xs">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-[13px] text-muted-foreground">
            {properties.length === 0
              ? "暂无自定义属性。创建后会在所有工单详情右侧栏中展示并可直接编辑（如：模块、估时、客户、环境链接等）。"
              : "没有匹配的属性。"}
          </div>
        ) : (
          filtered.map((prop) => (
            <div
              key={prop.id}
              className="flex items-center gap-3 px-4 py-3 text-[13px] hover:bg-muted/25"
            >
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <PropertyTypeIcon type={prop.type} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{prop.name}</span>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {prop.key}
                  </code>
                  <span className="rounded-full border border-border/70 px-2 py-0.5 text-[10px] text-muted-foreground">
                    {typeLabelOf(prop.type)}
                  </span>
                </div>
                {prop.description ? (
                  <p className="truncate text-[12px] text-muted-foreground">{prop.description}</p>
                ) : null}
                {prop.type === "select" && prop.options.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {prop.options.map((opt) => (
                      <span
                        key={opt.id}
                        className="inline-flex items-center gap-1 rounded border border-border/70 bg-background px-1.5 py-0.5 text-[11px]"
                      >
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: opt.color }}
                        />
                        <span>{opt.label}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  title={`编辑「${prop.name}」`}
                  disabled={saving}
                  onClick={() =>
                    setEditor({
                      mode: "edit",
                      id: prop.id,
                      name: prop.name,
                      key: prop.key,
                      keyTouched: true,
                      type: prop.type,
                      description: prop.description,
                      options: [...prop.options],
                      newOptionLabel: "",
                    })
                  }
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <Pencil className="size-3.5" />
                </button>
                <button
                  type="button"
                  title={`删除「${prop.name}」`}
                  disabled={saving}
                  onClick={() => removeProperty(prop)}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <Dialog open={editor !== null} onOpenChange={(o) => !o && setEditor(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-[15px]">
              {editor?.mode === "create" ? "新建自定义属性" : "编辑属性"}
            </DialogTitle>
          </DialogHeader>
          {editor ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">属性名称</label>
                <Input
                  autoFocus
                  value={editor.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    const existingKeys = new Set(properties.map((p) => p.key));
                    setEditor((p) =>
                      p
                        ? {
                            ...p,
                            name: nextName,
                            key:
                              p.mode === "create" && !p.keyTouched
                                ? slugifyPropKey(nextName, existingKeys)
                                : p.key,
                          }
                        : null,
                    );
                  }}
                  placeholder="例如：所属模块、预计工时、PR 链接"
                />
              </div>

              {editor.mode === "create" ? (
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-[12px] font-medium">属性 Key</label>
                    <Input
                      value={editor.key}
                      onChange={(e) =>
                        setEditor((p) =>
                          p ? { ...p, key: e.target.value.toLowerCase(), keyTouched: true } : null,
                        )
                      }
                      placeholder="例如：module"
                      className="font-mono text-[12px]"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-[12px] font-medium">字段类型</label>
                    <OptionSelect<BoardPropertyType>
                      aria-label="字段类型"
                      value={editor.type}
                      options={PROPERTY_TYPE_OPTIONS}
                      onValueChange={(type) => setEditor((p) => (p ? { ...p, type } : null))}
                    />
                  </div>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">说明（可选）</label>
                <Input
                  value={editor.description}
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, description: e.target.value } : null))
                  }
                  placeholder="说明该属性的填写规范"
                />
              </div>

              {editor.type === "select" ? (
                <div className="space-y-2">
                  <label className="block text-[12px] font-medium">可选项</label>
                  <div className="flex gap-2">
                    <Input
                      value={editor.newOptionLabel}
                      onChange={(e) =>
                        setEditor((p) => (p ? { ...p, newOptionLabel: e.target.value } : null))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addOptionToEditor();
                        }
                      }}
                      placeholder="输入选项名称后回车添加..."
                      className="h-8 text-[12px]"
                    />
                    <Button type="button" variant="outline" size="sm" onClick={addOptionToEditor}>
                      添加
                    </Button>
                  </div>
                  {editor.options.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {editor.options.map((opt) => (
                        <span
                          key={opt.id}
                          className="inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-1 text-[12px]"
                        >
                          <span
                            className="size-2 rounded-full"
                            style={{ backgroundColor: opt.color }}
                          />
                          <span>{opt.label}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setEditor((p) =>
                                p
                                  ? { ...p, options: p.options.filter((o) => o.id !== opt.id) }
                                  : null,
                              )
                            }
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <X className="size-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button type="button" size="sm" onClick={commitEditor}>
              {editor?.mode === "create" ? "创建" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// =============================================================================
// 3. 快捷操作 (Quick Actions)
// =============================================================================
export function BoardQuickActionsSettingsPanel() {
  const queries = useSpaceQueries();
  const { boardQuery, config, saving, saveConfig } = useBoardConfigStore();
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const bots = botsQuery.data ?? [];
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const statusByKey = useMemo(() => new Map(config.statuses.map((s) => [s.key, s])), [config.statuses]);

  const actions = config.quickActions ?? [];
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<{
    mode: "create" | "edit";
    id?: string;
    name: string;
    description: string;
    prompt: string;
    targetBotId: string;
    setStatus: string;
  } | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.prompt.toLowerCase().includes(q),
    );
  }, [actions, search]);

  const botOptions = [
    { value: "__assignee__", label: "工单当前负责 Bot" },
    ...bots.map((b) => ({ value: b.id, label: `指定 Bot：${b.name}` })),
  ];

  const statusOptions = useMemo(() => {
    const base = [
      { value: "__keep__", label: "保持当前状态不变" },
      ...config.steps.map((s) => ({
        value: s.statusKey,
        label: `同时切换至：${statusByKey.get(s.statusKey)?.name ?? s.statusKey}`,
      })),
    ];
    if (
      editor?.setStatus &&
      editor.setStatus !== "__keep__" &&
      !base.some((o) => o.value === editor.setStatus)
    ) {
      base.push({
        value: editor.setStatus,
        label: `已移除状态：${statusByKey.get(editor.setStatus)?.name ?? editor.setStatus}`,
      });
    }
    return base;
  }, [config.steps, statusByKey, editor?.setStatus]);

  const commitEditor = () => {
    if (!editor) return;
    const cleanName = editor.name.trim();
    const cleanPrompt = editor.prompt.trim();
    if (!cleanName || !cleanPrompt) {
      toast.error("请填写快捷操作名称与指令内容");
      return;
    }
    const item: BoardQuickAction = {
      id: editor.mode === "edit" && editor.id ? editor.id : makeId("qa"),
      name: cleanName,
      description: editor.description.trim(),
      prompt: cleanPrompt,
      targetBotId: editor.targetBotId === "__assignee__" ? null : editor.targetBotId,
      setStatus: editor.setStatus === "__keep__" ? null : editor.setStatus,
    };
    const nextActions =
      editor.mode === "create"
        ? [...actions, item]
        : actions.map((a) => (a.id === item.id ? item : a));
    setEditor(null);
    void saveConfig(
      { ...config, quickActions: nextActions },
      editor.mode === "create" ? `已创建快捷操作「${cleanName}」` : `已更新快捷操作「${cleanName}」`,
    );
  };

  const loadPresets = () => {
    const existingNames = new Set(actions.map((a) => a.name.toLowerCase()));
    const toAdd = QUICK_ACTION_PRESETS.filter((p) => !existingNames.has(p.name.toLowerCase())).map(
      (p) => ({ ...p, id: makeId("qa") }),
    );
    if (toAdd.length === 0) {
      toast.success("常用预设快捷操作已全部存在");
      return;
    }
    void saveConfig(
      { ...config, quickActions: [...actions, ...toAdd] },
      `已添加 ${toAdd.length} 个常用快捷操作`,
    );
  };

  const removeAction = (target: BoardQuickAction) => {
    void saveConfig(
      { ...config, quickActions: actions.filter((a) => a.id !== target.id) },
      `已删除快捷操作「${target.name}」`,
    );
  };

  if (boardQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="board-quick-actions-settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative w-64 max-w-full">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索快捷操作..."
            className="h-8 pl-8 text-[13px]"
          />
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={loadPresets}
            className="gap-1.5"
          >
            <Sparkles className="size-3.5" />
            <span>添加常用预设</span>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={() =>
              setEditor({
                mode: "create",
                name: "",
                description: "",
                prompt: "",
                targetBotId: "__assignee__",
                setStatus: "__keep__",
              })
            }
            className="gap-1.5"
          >
            <Plus className="size-3.5" />
            <span>新建快捷操作</span>
          </Button>
        </div>
      </div>

      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-xs">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-[13px] text-muted-foreground">
            {actions.length === 0
              ? "暂无快捷操作。把常用请求保存为工单页的一键按钮，点击即可直接发给 Bot 执行。"
              : "没有匹配的快捷操作。"}
          </div>
        ) : (
          filtered.map((action) => {
            const targetBot = action.targetBotId ? botById.get(action.targetBotId) : undefined;
            const targetStatus = action.setStatus ? statusByKey.get(action.setStatus) : undefined;
            return (
              <div
                key={action.id}
                className="flex items-start gap-3 px-4 py-3 text-[13px] hover:bg-muted/25"
              >
                <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
                  <Zap className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{action.name}</span>
                    {targetBot ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        <TicketBotAvatar bot={targetBot} size={12} />
                        <span>{targetBot.name}</span>
                      </span>
                    ) : null}
                    {targetStatus ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        <StatusGlyph
                          icon={targetStatus.icon}
                          color={targetStatus.color}
                          className="size-3"
                        />
                        <span>→ {targetStatus.name}</span>
                      </span>
                    ) : null}
                  </div>
                  {action.description ? (
                    <p className="text-[12px] text-muted-foreground">{action.description}</p>
                  ) : null}
                  <p className="line-clamp-2 rounded bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                    {action.prompt}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    title={`编辑「${action.name}」`}
                    disabled={saving}
                    onClick={() =>
                      setEditor({
                        mode: "edit",
                        id: action.id,
                        name: action.name,
                        description: action.description,
                        prompt: action.prompt,
                        targetBotId: action.targetBotId ?? "__assignee__",
                        setStatus: action.setStatus ?? "__keep__",
                      })
                    }
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title={`删除「${action.name}」`}
                    disabled={saving}
                    onClick={() => removeAction(action)}
                    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <Dialog open={editor !== null} onOpenChange={(o) => !o && setEditor(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-[15px]">
              {editor?.mode === "create" ? "新建快捷操作" : "编辑快捷操作"}
            </DialogTitle>
          </DialogHeader>
          {editor ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">按钮名称</label>
                <Input
                  autoFocus
                  value={editor.name}
                  onChange={(e) => setEditor((p) => (p ? { ...p, name: e.target.value } : null))}
                  placeholder="例如：代码审查、补充单测、发布前检查"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">说明（可选）</label>
                <Input
                  value={editor.description}
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, description: e.target.value } : null))
                  }
                  placeholder="简短说明点击这个按钮会做什么"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">
                  发送给 Bot 的指令模板（支持 {"{{ref}}"} 与 {"{{title}}"}）
                </label>
                <Textarea
                  value={editor.prompt}
                  onChange={(e) => setEditor((p) => (p ? { ...p, prompt: e.target.value } : null))}
                  rows={4}
                  placeholder="例如：请对 {{ref}}（{{title}}）执行代码审查并在评论中列出问题与建议。"
                  className="resize-none text-[12px]"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="block text-[12px] font-medium">执行 Bot</label>
                  <OptionSelect
                    aria-label="执行 Bot"
                    value={editor.targetBotId}
                    options={botOptions}
                    onValueChange={(targetBotId) =>
                      setEditor((p) => (p ? { ...p, targetBotId } : null))
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-[12px] font-medium">状态联动</label>
                  <OptionSelect
                    aria-label="状态联动"
                    value={editor.setStatus}
                    options={statusOptions}
                    onValueChange={(setStatus) =>
                      setEditor((p) => (p ? { ...p, setStatus } : null))
                    }
                  />
                </div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button type="button" size="sm" onClick={commitEditor}>
              {editor?.mode === "create" ? "创建" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
