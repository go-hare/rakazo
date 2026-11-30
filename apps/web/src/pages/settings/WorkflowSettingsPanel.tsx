import type {
  BoardStatusCategory,
  BoardStatusConfig,
  BoardStatusIcon,
  BoardWorkflow,
  BoardWorkflowDefinition,
  BoardWorkflowStep,
} from "@rakazo/contracts";
import {
  BOARD_STATUS_ICONS,
  BOARD_WORKFLOW_TEMPLATES,
  buildWorkflowHandoffPrompt,
  DEFAULT_BOARD_WORKFLOW,
  normalizeBoardWorkflow,
  normalizeWorkflowSteps,
  resolveWorkflowNextStatusKey,
  statusAcceptsWorkflowHandoff,
  WORKFLOW_FIXED_STATUSES,
} from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Spinner,
  Switch,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  GripVertical,
  LayoutTemplate,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { StatusGlyph, TicketBotAvatar } from "../space/board/board-icons";

const COLOR_PRESETS = [
  "#9ca3af",
  "#6b7280",
  "#eab308",
  "#f59e0b",
  "#f97316",
  "#ef4444",
  "#ec4899",
  "#8b5cf6",
  "#6366f1",
  "#3b82f6",
  "#06b6d4",
  "#10b981",
  "#22c55e",
  "#71717a",
] as const;

const CATEGORY_META: ReadonlyArray<{
  value: BoardStatusCategory;
  label: string;
  defaultIcon: BoardStatusIcon;
  defaultColor: string;
}> = [
  { value: "unstarted", label: "未开始", defaultIcon: "circle", defaultColor: "#6b7280" },
  { value: "started", label: "进行中", defaultIcon: "half", defaultColor: "#8b5cf6" },
  { value: "done", label: "已完成", defaultIcon: "check", defaultColor: "#3b82f6" },
  { value: "closed", label: "已取消", defaultIcon: "cross", defaultColor: "#71717a" },
];

const ICON_LABELS: Record<BoardStatusIcon, string> = {
  dotted: "虚线圆",
  circle: "空心圆",
  half: "半圆",
  three_quarters: "四分之三圆",
  slash: "禁用斜线",
  check: "勾选完成",
  cross: "叉号取消",
};

function slugifyStatusKey(name: string, existing: ReadonlySet<string>): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const base = ascii && /^[a-z]/.test(ascii) ? ascii.slice(0, 28) : "stage";
  if (!existing.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}_${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `stage_${Date.now().toString(36).slice(-4)}`;
}

function makeWorkflowId(existing: readonly BoardWorkflowDefinition[]): string {
  const used = new Set(existing.map((w) => w.id));
  for (let i = 1; i < 1000; i += 1) {
    const id = `wf-${i}`;
    if (!used.has(id)) return id;
  }
  return `wf-${Date.now().toString(36)}`;
}

function emptyStep(statusKey: string): BoardWorkflowStep {
  return {
    statusKey,
    handler: { type: "none" },
    instructions: "",
    nextStatusKey: null,
    backStatusKey: null,
  };
}

interface StatusEditorState {
  mode: "create" | "edit";
  /** "library" saves immediately to server; "editor" mutates the active Level 2 draft. */
  scope: "library" | "editor";
  addToPipelineOnCreate: boolean;
  originalKey?: string;
  isSystem: boolean;
  name: string;
  key: string;
  keyTouched: boolean;
  description: string;
  category: BoardStatusCategory;
  color: string;
  icon: BoardStatusIcon;
}

interface EditorDraft {
  id: string;
  isNew: boolean;
  isDefault: boolean;
  name: string;
  description: string;
  steps: BoardWorkflowStep[];
  statuses: BoardStatusConfig[];
}

function editorSignature(draft: EditorDraft): string {
  return JSON.stringify({
    name: draft.name,
    description: draft.description,
    steps: normalizeWorkflowSteps(draft.steps, draft.statuses),
    statuses: draft.statuses,
  });
}

export function WorkflowSettingsPanel() {
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();
  const queryClient = useQueryClient();

  const boardQuery = useQuery(queries.boards.get.queryOptions());
  const countsQuery = useQuery(queries.boards.statusCounts.queryOptions());
  const botsQuery = useQuery(queries.bots.list.queryOptions());

  const savedConfig = useMemo(
    () =>
      boardQuery.data?.workflow
        ? normalizeBoardWorkflow(boardQuery.data.workflow)
        : DEFAULT_BOARD_WORKFLOW,
    [boardQuery.data?.workflow],
  );
  const workflows = savedConfig.workflows ?? [];
  const activeWorkflowId = savedConfig.activeWorkflowId ?? "default";
  const statusCounts = countsQuery.data?.counts ?? {};
  const bots = botsQuery.data ?? [];
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  // Level 1 (list) vs Level 2 (editor)
  const [editorDraft, setEditorDraft] = useState<EditorDraft | null>(null);
  const [editorBaseline, setEditorBaseline] = useState<string>("");
  const [selectedKey, setSelectedKey] = useState<string>("doing");

  const [saving, setSaving] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [addColumnOpen, setAddColumnOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [statusEditor, setStatusEditor] = useState<StatusEditorState | null>(null);
  const [mappingDialog, setMappingDialog] = useState<{
    nextConfig: BoardWorkflow;
    onSuccess?: (saved: BoardWorkflow) => void;
    successMessage: string;
    removed: Array<{ key: string; name: string; count: number }>;
    mapping: Record<string, string>;
  } | null>(null);

  // Usage count of each status across all saved workflows
  const statusUsageCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const wf of workflows) {
      for (const step of wf.steps) {
        counts.set(step.statusKey, (counts.get(step.statusKey) ?? 0) + 1);
      }
    }
    return (key: string) => counts.get(key) ?? 0;
  }, [workflows]);

  const persistConfig = async (
    nextConfig: BoardWorkflow,
    options?: {
      statusMapping?: Record<string, string>;
      successMessage?: string;
      onSuccess?: (saved: BoardWorkflow) => void;
    },
  ) => {
    const normalized = normalizeBoardWorkflow(nextConfig);
    if (!options?.statusMapping) {
      const nextActiveStepKeys = new Set(normalized.steps.map((s) => s.statusKey));
      const removedWithTickets = Object.entries(statusCounts)
        .filter(([key, count]) => count > 0 && !nextActiveStepKeys.has(key))
        .map(([key, count]) => {
          const meta =
            normalized.statuses.find((s) => s.key === key) ??
            savedConfig.statuses.find((s) => s.key === key);
          return { key, name: meta?.name ?? key, count };
        });
      if (removedWithTickets.length > 0) {
        const defaultMapping: Record<string, string> = {};
        for (const item of removedWithTickets) {
          const meta = savedConfig.statuses.find((s) => s.key === item.key);
          defaultMapping[item.key] =
            meta?.category === "done"
              ? "done"
              : meta?.category === "closed"
                ? "closed"
                : "todo";
        }
        setMappingDialog({
          nextConfig: normalized,
          onSuccess: options?.onSuccess,
          successMessage: options?.successMessage ?? "工作流已保存",
          removed: removedWithTickets,
          mapping: defaultMapping,
        });
        return;
      }
    }

    setSaving(true);
    try {
      const res = await rpc.boards.updateWorkflow({
        workflow: normalized,
        ...(options?.statusMapping ? { statusMapping: options.statusMapping } : {}),
      });
      setMappingDialog(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queries.boards.get.key() }),
        queryClient.invalidateQueries({ queryKey: queries.boards.statusCounts.key() }),
        queryClient.invalidateQueries({ queryKey: queries.tickets.list.key() }),
      ]);
      options?.onSuccess?.(res.board.workflow);
      toast.success(
        res.migratedCount > 0
          ? `${options?.successMessage ?? "工作流已保存"}，并迁移了 ${res.migratedCount} 张工单`
          : (options?.successMessage ?? "工作流已保存"),
      );
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  // --- Level 1 -> Level 2 navigation helpers ---
  const openExistingWorkflow = (wf: BoardWorkflowDefinition) => {
    const draft: EditorDraft = {
      id: wf.id,
      isNew: false,
      isDefault: wf.isDefault,
      name: wf.name,
      description: wf.description,
      steps: wf.steps.map((s) => ({ ...s, handler: { ...s.handler } })),
      statuses: savedConfig.statuses.map((s) => ({ ...s })),
    };
    setEditorDraft(draft);
    setEditorBaseline(editorSignature(draft));
    const firstMiddle = draft.steps.find((s) => !WORKFLOW_FIXED_STATUSES.has(s.statusKey));
    setSelectedKey(firstMiddle?.statusKey ?? "todo");
  };

  const openBlankWorkflow = () => {
    const id = makeWorkflowId(workflows);
    const steps = normalizeWorkflowSteps(
      [
        emptyStep("backlog"),
        emptyStep("todo"),
        emptyStep("doing"),
        emptyStep("review"),
        emptyStep("blocked"),
        emptyStep("done"),
        emptyStep("closed"),
      ],
      savedConfig.statuses,
    );
    const draft: EditorDraft = {
      id,
      isNew: true,
      isDefault: false,
      name: "",
      description: "",
      steps,
      statuses: savedConfig.statuses.map((s) => ({ ...s })),
    };
    setEditorDraft(draft);
    setEditorBaseline("");
    setSelectedKey("doing");
    setNewMenuOpen(false);
  };

  const openTemplateWorkflow = (templateId: (typeof BOARD_WORKFLOW_TEMPLATES)[number]["id"]) => {
    const tpl = BOARD_WORKFLOW_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return;
    const built = tpl.build(savedConfig.statuses);
    const id = makeWorkflowId(workflows);
    const draft: EditorDraft = {
      id,
      isNew: true,
      isDefault: false,
      name: built.name,
      description: built.description,
      steps: built.steps.map((s) => ({ ...s, handler: { ...s.handler } })),
      statuses: built.statuses.map((s) => ({ ...s })),
    };
    setEditorDraft(draft);
    setEditorBaseline("");
    const firstMiddle = draft.steps.find((s) => !WORKFLOW_FIXED_STATUSES.has(s.statusKey));
    setSelectedKey(firstMiddle?.statusKey ?? "todo");
    setNewMenuOpen(false);
  };

  const duplicateWorkflow = (wf: BoardWorkflowDefinition) => {
    const id = makeWorkflowId(workflows);
    const draft: EditorDraft = {
      id,
      isNew: true,
      isDefault: false,
      name: `${wf.name}（副本）`,
      description: wf.description,
      steps: wf.steps.map((s) => ({ ...s, handler: { ...s.handler } })),
      statuses: (editorDraft?.statuses ?? savedConfig.statuses).map((s) => ({ ...s })),
    };
    setEditorDraft(draft);
    setEditorBaseline("");
    const firstMiddle = draft.steps.find((s) => !WORKFLOW_FIXED_STATUSES.has(s.statusKey));
    setSelectedKey(firstMiddle?.statusKey ?? "todo");
  };

  const activateWorkflow = (wfId: string) => {
    const target = workflows.find((w) => w.id === wfId);
    if (!target || wfId === activeWorkflowId) return;
    void persistConfig(
      {
        ...savedConfig,
        activeWorkflowId: wfId,
        name: target.name,
        description: target.description,
        steps: target.steps,
      },
      { successMessage: `已启用「${target.name}」` },
    );
  };

  const deleteWorkflow = (wf: BoardWorkflowDefinition) => {
    if (wf.isDefault) {
      toast.error("默认工作流不能删除");
      return;
    }
    if (wf.id === activeWorkflowId) {
      toast.error("删除前请先将看板切换到其他工作流");
      return;
    }
    const nextWorkflows = workflows.filter((w) => w.id !== wf.id);
    void persistConfig(
      {
        ...savedConfig,
        workflows: nextWorkflows,
      },
      {
        successMessage: `已删除「${wf.name}」`,
        onSuccess: () => {
          if (editorDraft?.id === wf.id) setEditorDraft(null);
        },
      },
    );
  };

  // --- Level 2 editor helpers ---
  const editorDirty = useMemo(
    () => (editorDraft ? editorDraft.isNew || editorSignature(editorDraft) !== editorBaseline : false),
    [editorDraft, editorBaseline],
  );

  const editorStatusByKey = useMemo(
    () => new Map((editorDraft?.statuses ?? savedConfig.statuses).map((s) => [s.key, s])),
    [editorDraft?.statuses, savedConfig.statuses],
  );
  const editorStepByKey = useMemo(
    () => new Map((editorDraft?.steps ?? []).map((s) => [s.statusKey, s])),
    [editorDraft?.steps],
  );
  const editorActiveKeys = useMemo(
    () => new Set((editorDraft?.steps ?? []).map((s) => s.statusKey)),
    [editorDraft?.steps],
  );
  const editorMiddleSteps = useMemo(
    () => (editorDraft?.steps ?? []).filter((s) => !WORKFLOW_FIXED_STATUSES.has(s.statusKey)),
    [editorDraft?.steps],
  );

  useEffect(() => {
    if (!editorDraft) return;
    if (!editorActiveKeys.has(selectedKey)) {
      setSelectedKey(editorMiddleSteps[0]?.statusKey ?? "todo");
    }
  }, [editorDraft, editorActiveKeys, editorMiddleSteps, selectedKey]);

  const updateEditorDraft = (updater: (prev: EditorDraft) => EditorDraft) => {
    setEditorDraft((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      return {
        ...next,
        steps: normalizeWorkflowSteps(next.steps, next.statuses),
      };
    });
  };

  const saveEditorDraft = (alsoActivate = false) => {
    if (!editorDraft) return;
    const cleanName = editorDraft.name.trim();
    if (!cleanName) {
      toast.error("请输入工作流名称");
      return;
    }
    const normalizedSteps = normalizeWorkflowSteps(editorDraft.steps, editorDraft.statuses);
    const savedDef: BoardWorkflowDefinition = {
      id: editorDraft.id,
      name: cleanName,
      description: editorDraft.description.trim(),
      isDefault: editorDraft.isDefault,
      steps: normalizedSteps,
    };
    const nextWorkflows = editorDraft.isNew
      ? [...workflows, savedDef]
      : workflows.map((w) => (w.id === savedDef.id ? savedDef : w));
    const nextActiveId = alsoActivate ? savedDef.id : activeWorkflowId;
    const nextActiveDef = nextWorkflows.find((w) => w.id === nextActiveId) ?? savedDef;

    void persistConfig(
      {
        ...savedConfig,
        name: nextActiveDef.name,
        description: nextActiveDef.description,
        statuses: editorDraft.statuses,
        steps: nextActiveDef.steps,
        activeWorkflowId: nextActiveId,
        workflows: nextWorkflows,
      },
      {
        successMessage: alsoActivate
          ? `已保存并启用「${savedDef.name}」`
          : editorDraft.isNew
            ? `已创建「${savedDef.name}」`
            : `已保存「${savedDef.name}」`,
        onSuccess: (updated) => {
          const refreshed = updated.workflows?.find((w) => w.id === savedDef.id);
          if (refreshed) {
            const synced: EditorDraft = {
              id: refreshed.id,
              isNew: false,
              isDefault: refreshed.isDefault,
              name: refreshed.name,
              description: refreshed.description,
              steps: refreshed.steps.map((s) => ({ ...s, handler: { ...s.handler } })),
              statuses: updated.statuses.map((s) => ({ ...s })),
            };
            setEditorDraft(synced);
            setEditorBaseline(editorSignature(synced));
          }
        },
      },
    );
  };

  // --- Shared Status Editor (used in both Level 1 Library & Level 2 Editor) ---
  const openCreateStatus = (
    category: BoardStatusCategory,
    scope: "library" | "editor",
    addToPipelineOnCreate: boolean,
  ) => {
    const meta = CATEGORY_META.find((c) => c.value === category) ?? CATEGORY_META[1]!;
    setStatusEditor({
      mode: "create",
      scope,
      addToPipelineOnCreate,
      isSystem: false,
      name: "",
      key: "",
      keyTouched: false,
      description: "",
      category,
      color: meta.defaultColor,
      icon: meta.defaultIcon,
    });
    setAddColumnOpen(false);
  };

  const openEditStatus = (entry: BoardStatusConfig, scope: "library" | "editor") => {
    setStatusEditor({
      mode: "edit",
      scope,
      addToPipelineOnCreate: false,
      originalKey: entry.key,
      isSystem: entry.isSystem,
      name: entry.name,
      key: entry.key,
      keyTouched: true,
      description: entry.description,
      category: entry.category,
      color: entry.color,
      icon: entry.icon,
    });
  };

  const commitStatusEditor = () => {
    if (!statusEditor) return;
    const cleanName = statusEditor.name.trim();
    if (!cleanName) {
      toast.error("请输入状态名称");
      return;
    }
    const baseStatuses =
      statusEditor.scope === "editor" && editorDraft ? editorDraft.statuses : savedConfig.statuses;
    const existingKeys = new Set(baseStatuses.map((s) => s.key));

    let nextStatuses: BoardStatusConfig[];
    let createdKey: string | null = null;
    if (statusEditor.mode === "create") {
      const cleanKey = (
        statusEditor.keyTouched && statusEditor.key.trim()
          ? statusEditor.key.trim().toLowerCase()
          : slugifyStatusKey(cleanName, existingKeys)
      ).trim();
      if (!/^[a-z][a-z0-9_-]{0,39}$/.test(cleanKey)) {
        toast.error("状态 Key 需以小写字母开头，仅含小写字母、数字、下划线或连字符");
        return;
      }
      if (existingKeys.has(cleanKey)) {
        toast.error(`状态 Key "${cleanKey}" 已存在`);
        return;
      }
      createdKey = cleanKey;
      nextStatuses = [
        ...baseStatuses,
        {
          key: cleanKey,
          name: cleanName,
          description: statusEditor.description.trim(),
          category: statusEditor.category,
          color: statusEditor.color,
          icon: statusEditor.icon,
          isSystem: false,
        },
      ];
    } else {
      const targetKey = statusEditor.originalKey!;
      nextStatuses = baseStatuses.map((s) =>
        s.key === targetKey
          ? {
              ...s,
              name: cleanName,
              description: statusEditor.description.trim(),
              color: statusEditor.color,
              icon: statusEditor.icon,
            }
          : s,
      );
    }

    if (statusEditor.scope === "editor" && editorDraft) {
      updateEditorDraft((prev) => ({
        ...prev,
        statuses: nextStatuses,
        steps:
          createdKey && statusEditor.addToPipelineOnCreate
            ? [...prev.steps, emptyStep(createdKey)]
            : prev.steps,
      }));
      if (createdKey && statusEditor.addToPipelineOnCreate) {
        setSelectedKey(createdKey);
      }
      setStatusEditor(null);
      return;
    }

    // Library scope: persist directly to server
    setStatusEditor(null);
    void persistConfig(
      { ...savedConfig, statuses: nextStatuses },
      { successMessage: statusEditor.mode === "create" ? `已新建状态「${cleanName}」` : `已更新状态「${cleanName}」` },
    );
  };

  const deleteLibraryStatus = (entry: BoardStatusConfig) => {
    if (entry.isSystem) return;
    if (statusUsageCount(entry.key) > 0) {
      toast.error("该状态正被工作流使用，请先从对应工作流中移除后再删除");
      return;
    }
    if ((statusCounts[entry.key] ?? 0) > 0) {
      toast.error("该状态下仍有历史工单，无法删除");
      return;
    }
    void persistConfig(
      { ...savedConfig, statuses: savedConfig.statuses.filter((s) => s.key !== entry.key) },
      { successMessage: `已删除状态「${entry.name}」` },
    );
  };

  if (boardQuery.isPending) {
    return (
      <div className="flex items-center justify-center py-16">
        <Spinner />
      </div>
    );
  }

  const destinationMappingOptions = (mappingDialog?.nextConfig.steps ?? savedConfig.steps).map(
    (s) => ({
      value: s.statusKey,
      label:
        (mappingDialog?.nextConfig.statuses ?? savedConfig.statuses).find(
          (st) => st.key === s.statusKey,
        )?.name ?? s.statusKey,
    }),
  );

  // =========================================================================
  // LEVEL 2: Workflow Editor Sub-page
  // =========================================================================
  const renderEditorView = (draft: EditorDraft) => {
    const isActiveWorkflow = !draft.isNew && draft.id === activeWorkflowId;
    const hasBacklog = editorStepByKey.has("backlog");
    const hasBlocked = editorStepByKey.has("blocked");
    const addableStatuses = draft.statuses.filter(
      (s) => !WORKFLOW_FIXED_STATUSES.has(s.key) && !editorActiveKeys.has(s.key),
    );
    const selectedStatus = editorStatusByKey.get(selectedKey);
    const selectedStep = editorStepByKey.get(selectedKey);
    const selectedAcceptsHandoff = selectedStep
      ? statusAcceptsWorkflowHandoff(selectedStep.statusKey, { statuses: draft.statuses })
      : false;

    const draftAsBoardWorkflow: BoardWorkflow = {
      name: draft.name || "未命名工作流",
      description: draft.description,
      statuses: draft.statuses,
      steps: draft.steps,
    };

    const autoNextKey = selectedStep
      ? resolveWorkflowNextStatusKey(
          {
            ...draftAsBoardWorkflow,
            steps: draft.steps.map((s) =>
              s.statusKey === selectedStep.statusKey ? { ...s, nextStatusKey: null } : s,
            ),
          },
          selectedStep.statusKey,
        )
      : null;
    const autoNextMeta = autoNextKey ? editorStatusByKey.get(autoNextKey) : null;

    const handlerOptions = [
      { value: "__none__", label: "不交接（保留原负责人）" },
      ...bots.map((bot) => ({ value: bot.id, label: `交给 Bot：${bot.name}` })),
    ];
    const transitionTargetOptions = draft.steps
      .filter((s) => s.statusKey !== selectedKey)
      .map((s) => ({
        value: s.statusKey,
        label: editorStatusByKey.get(s.statusKey)?.name ?? s.statusKey,
      }));
    const nextStatusOptions = [
      {
        value: "__auto__",
        label: autoNextMeta ? `自动 → ${autoNextMeta.name}` : "自动（不推进）",
      },
      ...transitionTargetOptions,
    ];
    const backStatusOptions = [{ value: "__none__", label: "无" }, ...transitionTargetOptions];

    const previewText =
      selectedStep && selectedStatus
        ? buildWorkflowHandoffPrompt({
            ref: `${boardQuery.data?.ticketPrefix ?? "RAK"}-12`,
            title: "示例工单标题",
            workflow: draftAsBoardWorkflow,
            step: selectedStep,
          })
        : "";

    const toggleAnchorColumn = (key: "backlog" | "blocked", enabled: boolean) => {
      updateEditorDraft((prev) => {
        const exists = prev.steps.some((s) => s.statusKey === key);
        if (enabled && !exists) return { ...prev, steps: [...prev.steps, emptyStep(key)] };
        if (!enabled && exists)
          return { ...prev, steps: prev.steps.filter((s) => s.statusKey !== key) };
        return prev;
      });
    };

    const addMiddleColumn = (statusKey: string) => {
      updateEditorDraft((prev) => {
        if (prev.steps.some((s) => s.statusKey === statusKey)) return prev;
        return { ...prev, steps: [...prev.steps, emptyStep(statusKey)] };
      });
      setSelectedKey(statusKey);
      setAddColumnOpen(false);
    };

    const removeMiddleColumn = (statusKey: string) => {
      updateEditorDraft((prev) => ({
        ...prev,
        steps: prev.steps.filter((s) => s.statusKey !== statusKey),
      }));
    };

    const moveMiddleColumn = (fromKey: string, toKey: string) => {
      if (fromKey === toKey) return;
      updateEditorDraft((prev) => {
        const middles = prev.steps.filter((s) => !WORKFLOW_FIXED_STATUSES.has(s.statusKey));
        const fromIdx = middles.findIndex((s) => s.statusKey === fromKey);
        const toIdx = middles.findIndex((s) => s.statusKey === toKey);
        if (fromIdx < 0 || toIdx < 0) return prev;
        const reordered = [...middles];
        const [moved] = reordered.splice(fromIdx, 1);
        if (!moved) return prev;
        reordered.splice(toIdx, 0, moved);
        const fixed = prev.steps.filter((s) => WORKFLOW_FIXED_STATUSES.has(s.statusKey));
        return { ...prev, steps: [...fixed, ...reordered] };
      });
    };

    const shiftMiddleColumn = (statusKey: string, delta: -1 | 1) => {
      const idx = editorMiddleSteps.findIndex((s) => s.statusKey === statusKey);
      const target = editorMiddleSteps[idx + delta];
      if (target) moveMiddleColumn(statusKey, target.statusKey);
    };

    const updateStep = (statusKey: string, patch: Partial<BoardWorkflowStep>) => {
      updateEditorDraft((prev) => ({
        ...prev,
        steps: prev.steps.map((step) =>
          step.statusKey === statusKey ? { ...step, ...patch } : step,
        ),
      }));
    };

    const renderColumnRow = (
      statusKey: string,
      opts: {
        toggleable?: { checked: boolean; onToggle: (next: boolean) => void };
        draggable?: boolean;
        index?: number;
        totalMiddle?: number;
      },
    ) => {
      const meta = editorStatusByKey.get(statusKey);
      if (!meta) return null;
      const step = editorStepByKey.get(statusKey);
      const active = Boolean(step);
      const isSelected = active && selectedKey === statusKey;
      const handoffBot =
        step?.handler.type === "bot" ? botById.get(step.handler.botId) : undefined;
      const count = isActiveWorkflow ? (statusCounts[statusKey] ?? 0) : 0;

      return (
        <div
          key={statusKey}
          draggable={opts.draggable}
          onDragStart={(e) => {
            if (!opts.draggable) return;
            setDragKey(statusKey);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", statusKey);
          }}
          onDragOver={(e) => {
            if (!opts.draggable || !dragKey || dragKey === statusKey) return;
            e.preventDefault();
            setDragOverKey(statusKey);
          }}
          onDragLeave={() => {
            setDragOverKey((curr) => (curr === statusKey ? null : curr));
          }}
          onDrop={(e) => {
            if (!opts.draggable || !dragKey) return;
            e.preventDefault();
            moveMiddleColumn(dragKey, statusKey);
            setDragKey(null);
            setDragOverKey(null);
          }}
          onDragEnd={() => {
            setDragKey(null);
            setDragOverKey(null);
          }}
          onClick={() => {
            if (active) setSelectedKey(statusKey);
          }}
          className={`group flex items-center gap-2 rounded-lg border px-2.5 py-2 text-[13px] transition-colors ${
            active ? "cursor-pointer" : "opacity-60"
          } ${
            isSelected
              ? "border-foreground/30 bg-muted/70 shadow-xs"
              : "border-border/70 bg-background hover:bg-muted/35"
          } ${dragOverKey === statusKey ? "ring-2 ring-[var(--mc-brand)]/50" : ""}`}
        >
          {opts.draggable ? (
            <GripVertical className="size-3.5 shrink-0 cursor-grab text-muted-foreground/60 group-hover:text-muted-foreground" />
          ) : (
            <span className="inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground/40">
              <Lock className="size-3" />
            </span>
          )}
          <StatusGlyph icon={meta.icon} color={meta.color} className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{meta.name}</span>

          {handoffBot ? (
            <span className="inline-flex max-w-[120px] shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground">
              <TicketBotAvatar bot={handoffBot} size={13} />
              <span className="truncate">{handoffBot.name}</span>
            </span>
          ) : null}

          {count > 0 ? (
            <span
              title={`当前有 ${count} 张工单`}
              className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground"
            >
              {count}
            </span>
          ) : null}

          {opts.toggleable ? (
            <div onClick={(e) => e.stopPropagation()}>
              <Switch
                checked={opts.toggleable.checked}
                onCheckedChange={opts.toggleable.onToggle}
                aria-label={`开关 ${meta.name} 列`}
              />
            </div>
          ) : opts.draggable ? (
            <div
              className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                title="上移"
                disabled={opts.index === 0}
                onClick={() => shiftMiddleColumn(statusKey, -1)}
                className="inline-flex size-6 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
              >
                <ArrowUp className="size-3" />
              </button>
              <button
                type="button"
                title="下移"
                disabled={opts.index === (opts.totalMiddle ?? 1) - 1}
                onClick={() => shiftMiddleColumn(statusKey, 1)}
                className="inline-flex size-6 items-center justify-center rounded hover:bg-muted disabled:opacity-30"
              >
                <ArrowDown className="size-3" />
              </button>
              <button
                type="button"
                title={`从工作流移除「${meta.name}」`}
                onClick={() => removeMiddleColumn(statusKey)}
                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ) : (
            <span className="shrink-0 text-[11px] text-muted-foreground/70">固定</span>
          )}
        </div>
      );
    };

    const savedOriginal = !draft.isNew ? workflows.find((w) => w.id === draft.id) : undefined;

    return (
      <div className="space-y-4" data-testid="workflow-editor-page">
        {/* Level 2 Back & Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditorDraft(null)}
              className="-ml-2 gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
              <span>工作流列表</span>
            </Button>
            <span className="text-muted-foreground/50">/</span>
            <span className="truncate text-[13px] font-medium text-foreground">
              {draft.name.trim() || "新建工作流"}
            </span>
            {isActiveWorkflow ? (
              <span className="rounded-full bg-[color-mix(in_oklab,var(--mc-brand,#2563eb)_12%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--mc-brand,#2563eb)]">
                当前使用中
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {savedOriginal ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => duplicateWorkflow(savedOriginal)}
                className="gap-1.5"
              >
                <Copy className="size-3.5" />
                <span>复制</span>
              </Button>
            ) : null}

            {savedOriginal && !savedOriginal.isDefault && !isActiveWorkflow ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => deleteWorkflow(savedOriginal)}
                className="gap-1 text-muted-foreground hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
                <span>删除</span>
              </Button>
            ) : null}

            {!isActiveWorkflow && !editorDirty && savedOriginal ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={() => activateWorkflow(savedOriginal.id)}
              >
                设为当前启用
              </Button>
            ) : null}

            {editorDirty && savedOriginal ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => openExistingWorkflow(savedOriginal)}
                className="gap-1"
              >
                <RotateCcw className="size-3.5" />
                <span>重置</span>
              </Button>
            ) : null}

            {!isActiveWorkflow ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving || !draft.name.trim() || (!editorDirty && !draft.isNew)}
                onClick={() => saveEditorDraft(true)}
              >
                保存并启用
              </Button>
            ) : null}

            <Button
              type="button"
              size="sm"
              disabled={!editorDirty || saving || !draft.name.trim()}
              onClick={() => saveEditorDraft(false)}
              className="gap-1.5"
            >
              {saving ? <Spinner className="size-3.5" /> : <Check className="size-3.5" />}
              <span>{draft.isNew ? "创建工作流" : "保存工作流"}</span>
            </Button>
          </div>
        </div>

        {/* Editor Card */}
        <section className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <div className="space-y-1.5">
            <Input
              autoFocus={draft.isNew && !draft.name}
              value={draft.name}
              onChange={(e) => setEditorDraft((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
              placeholder="工作流名称（例如：研发交付、内容生产）..."
              aria-label="工作流名称"
              className="h-9 border-transparent bg-transparent px-1.5 text-[16px] font-semibold shadow-none hover:bg-muted/50 focus-visible:border-input focus-visible:bg-background"
            />
            <Input
              value={draft.description}
              onChange={(e) =>
                setEditorDraft((prev) => (prev ? { ...prev, description: e.target.value } : prev))
              }
              placeholder="补充工作流说明（例如：需求经由开发、审查与 QA 交付）..."
              aria-label="工作流说明"
              className="h-7 border-transparent bg-transparent px-1.5 text-[12px] text-muted-foreground shadow-none hover:bg-muted/50 focus-visible:border-input focus-visible:bg-background"
            />
          </div>

          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
            {/* Left: Ordered Columns */}
            <div className="space-y-2">
              <div className="flex items-center justify-between px-0.5">
                <h3 className="text-[12px] font-semibold text-foreground">
                  看板列顺序（{draft.steps.length} 列）
                </h3>
                <span className="text-[11px] text-muted-foreground">
                  拖动中间列调整顺序，点击列配置交接
                </span>
              </div>

              <div className="space-y-1.5">
                {renderColumnRow("backlog", {
                  toggleable: {
                    checked: hasBacklog,
                    onToggle: (checked) => toggleAnchorColumn("backlog", checked),
                  },
                })}
                {renderColumnRow("todo", {})}

                <div className="space-y-1.5 rounded-lg border border-dashed border-border/80 bg-muted/20 p-2">
                  {editorMiddleSteps.length === 0 ? (
                    <p className="py-3 text-center text-[12px] text-muted-foreground">
                      暂无中间阶段列，点击下方添加自定义列
                    </p>
                  ) : (
                    editorMiddleSteps.map((step, idx) =>
                      renderColumnRow(step.statusKey, {
                        draggable: true,
                        index: idx,
                        totalMiddle: editorMiddleSteps.length,
                      }),
                    )
                  )}

                  <Popover open={addColumnOpen} onOpenChange={setAddColumnOpen}>
                    <PopoverTrigger
                      render={
                        <button
                          type="button"
                          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border bg-background/70 py-1.5 text-[12px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-background hover:text-foreground"
                        >
                          <Plus className="size-3.5" />
                          <span>添加列</span>
                        </button>
                      }
                    />
                    <PopoverContent align="start" className="w-64 p-1.5">
                      {addableStatuses.length > 0 ? (
                        <>
                          <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                            从状态库添加已有状态
                          </div>
                          <div className="max-h-44 space-y-0.5 overflow-y-auto">
                            {addableStatuses.map((entry) => (
                              <button
                                key={entry.key}
                                type="button"
                                onClick={() => addMiddleColumn(entry.key)}
                                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-muted"
                              >
                                <StatusGlyph icon={entry.icon} color={entry.color} className="size-3.5" />
                                <span className="flex-1 truncate font-medium">{entry.name}</span>
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  {entry.key}
                                </span>
                              </button>
                            ))}
                          </div>
                          <div className="my-1.5 border-t" />
                        </>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => openCreateStatus("started", "editor", true)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] font-medium text-foreground hover:bg-muted"
                      >
                        <Plus className="size-3.5" />
                        <span>新建自定义状态列…</span>
                      </button>
                    </PopoverContent>
                  </Popover>
                </div>

                {renderColumnRow("blocked", {
                  toggleable: {
                    checked: hasBlocked,
                    onToggle: (checked) => toggleAnchorColumn("blocked", checked),
                  },
                })}
                {renderColumnRow("done", {})}
                {renderColumnRow("closed", {})}
              </div>
            </div>

            {/* Right: Handoff Inspector */}
            <div className="flex flex-col rounded-xl border border-border/80 bg-muted/20 p-4">
              {selectedStatus && selectedStep ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2 border-b pb-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <StatusGlyph
                        icon={selectedStatus.icon}
                        color={selectedStatus.color}
                        className="size-4 shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[14px] font-semibold text-foreground">
                            {selectedStatus.name}
                          </span>
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                            {selectedStatus.key}
                          </code>
                        </div>
                        {selectedStatus.description ? (
                          <p className="truncate text-[12px] text-muted-foreground">
                            {selectedStatus.description}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => openEditStatus(selectedStatus, "editor")}
                      className="h-7 gap-1 px-2 text-[12px]"
                    >
                      <Pencil className="size-3" />
                      <span>外观</span>
                    </Button>
                  </div>

                  {!selectedAcceptsHandoff ? (
                    <div className="rounded-lg border border-border/70 bg-background/80 p-3 text-[12px] leading-relaxed text-muted-foreground">
                      「{selectedStatus.name}」属于暂存、阻塞或终态列，工单进入此列时不会自动交接或启动
                      Bot，会保留原负责人。
                    </div>
                  ) : (
                    <div className="space-y-3.5">
                      <div className="space-y-1.5">
                        <label className="block text-[12px] font-medium text-foreground">
                          进入此列时自动交接给
                        </label>
                        <OptionSelect
                          aria-label="列交接处理人"
                          value={
                            selectedStep.handler.type === "bot"
                              ? selectedStep.handler.botId
                              : "__none__"
                          }
                          options={handlerOptions}
                          onValueChange={(val) =>
                            updateStep(selectedStep.statusKey, {
                              handler:
                                val === "__none__"
                                  ? { type: "none" }
                                  : { type: "bot", botId: val },
                            })
                          }
                        />
                        <p className="text-[11px] text-muted-foreground">
                          {selectedStep.handler.type === "bot"
                            ? "工单移入此列（或未指定负责人创建在此列）时，将自动指派并唤醒该 Bot 执行。"
                            : "保留工单原有负责人，不因状态切换触发自动交接。"}
                        </p>
                      </div>

                      {selectedStep.handler.type === "bot" ? (
                        <>
                          <div className="space-y-1.5">
                            <label className="block text-[12px] font-medium text-foreground">
                              阶段指令（Bot 收到该列交接时的说明）
                            </label>
                            <Textarea
                              value={selectedStep.instructions}
                              onChange={(e) =>
                                updateStep(selectedStep.statusKey, { instructions: e.target.value })
                              }
                              rows={4}
                              placeholder="例如：审查改动与测试结果；通过后移入下一列，发现问题请写明原因退回开发。"
                              className="resize-none bg-background text-[12px]"
                            />
                          </div>

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                              <label className="block text-[12px] font-medium text-foreground">
                                完成后建议进入
                              </label>
                              <OptionSelect
                                aria-label="完成后建议进入"
                                value={selectedStep.nextStatusKey ?? "__auto__"}
                                options={nextStatusOptions}
                                onValueChange={(val) =>
                                  updateStep(selectedStep.statusKey, {
                                    nextStatusKey: val === "__auto__" ? null : val,
                                  })
                                }
                              />
                            </div>

                            <div className="space-y-1.5">
                              <label className="block text-[12px] font-medium text-foreground">
                                打回时退回到
                              </label>
                              <OptionSelect
                                aria-label="打回时退回到"
                                value={selectedStep.backStatusKey ?? "__none__"}
                                options={backStatusOptions}
                                onValueChange={(val) =>
                                  updateStep(selectedStep.statusKey, {
                                    backStatusKey: val === "__none__" ? null : val,
                                  })
                                }
                              />
                            </div>
                          </div>

                          <div className="flex justify-end pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setPreviewOpen(true)}
                              className="gap-1.5 text-[12px]"
                            >
                              <Eye className="size-3.5" />
                              <span>预览 Bot 收到的说明</span>
                            </Button>
                          </div>
                        </>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-1 items-center justify-center py-8 text-[12px] text-muted-foreground">
                  在左侧选择一列以查看或配置自动交接
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Brief Preview Dialog */}
        <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle className="text-[14px]">Bot 交接说明预览</DialogTitle>
            </DialogHeader>
            <pre className="max-h-80 overflow-auto rounded-lg border bg-muted/40 p-3 text-[12px] leading-relaxed whitespace-pre-wrap text-foreground">
              {previewText}
            </pre>
            <DialogFooter>
              <Button type="button" size="sm" onClick={() => setPreviewOpen(false)}>
                关闭
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    );
  };

  // =========================================================================
  // LEVEL 1: Workflows List + Shared Status Library (Multica WorkflowsTab)
  // =========================================================================
  const renderListView = () => {
    const statusMap = new Map(savedConfig.statuses.map((s) => [s.key, s]));
    const templateChoices = BOARD_WORKFLOW_TEMPLATES.filter((tpl) => tpl.id !== "default");

    return (
      <div className="space-y-8" data-testid="workflow-list-view">
        {/* Top bar + New Workflow dropdown */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[12px] text-muted-foreground">
              共 {workflows.length} 套工作流，点击任意一行进入编辑，或切换看板当前启用的工作流。
            </div>
            <Popover open={newMenuOpen} onOpenChange={setNewMenuOpen}>
              <PopoverTrigger
                render={
                  <Button type="button" variant="outline" size="sm" className="gap-1.5">
                    <Plus className="size-3.5" />
                    <span>新建工作流</span>
                    <ChevronDown className="size-3 text-muted-foreground" />
                  </Button>
                }
              />
              <PopoverContent align="end" className="w-80 p-1.5">
                <button
                  type="button"
                  onClick={openBlankWorkflow}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[13px] font-medium text-foreground hover:bg-muted"
                >
                  <Plus className="size-3.5 text-muted-foreground" />
                  <span>从空白新建</span>
                </button>
                <div className="my-1.5 border-t" />
                <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                  从模板新建
                </div>
                {templateChoices.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => openTemplateWorkflow(tpl.id)}
                    className="flex w-full items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-muted"
                  >
                    <LayoutTemplate className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-foreground">{tpl.name}</div>
                      <div className="text-[11px] text-muted-foreground">{tpl.summary}</div>
                    </div>
                  </button>
                ))}
              </PopoverContent>
            </Popover>
          </div>

          {/* Workflow Rows */}
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card shadow-xs">
            {workflows.map((wf) => {
              const isActive = wf.id === activeWorkflowId;
              return (
                <div
                  key={wf.id}
                  onClick={() => openExistingWorkflow(wf)}
                  className="group cursor-pointer px-4 py-3.5 transition-colors hover:bg-muted/30"
                  data-testid={`workflow-row-${wf.id}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-[14px] font-semibold text-foreground">
                        {wf.name}
                      </span>
                      {wf.isDefault ? (
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                          默认
                        </span>
                      ) : null}
                      {isActive ? (
                        <span className="shrink-0 rounded-full bg-[color-mix(in_oklab,var(--mc-brand,#2563eb)_12%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--mc-brand,#2563eb)]">
                          当前使用中
                        </span>
                      ) : null}
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {!isActive ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={saving}
                          onClick={() => activateWorkflow(wf.id)}
                          className="h-7 px-2.5 text-[12px]"
                        >
                          设为启用
                        </Button>
                      ) : null}
                      <button
                        type="button"
                        title={`复制「${wf.name}」`}
                        disabled={saving}
                        onClick={() => duplicateWorkflow(wf)}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Copy className="size-3.5" />
                      </button>
                      {!wf.isDefault ? (
                        <button
                          type="button"
                          title={
                            isActive ? "删除前请先切换到其他工作流" : `删除「${wf.name}」`
                          }
                          disabled={saving || isActive}
                          onClick={() => deleteWorkflow(wf)}
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-30"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`编辑 ${wf.name}`}
                        onClick={() => openExistingWorkflow(wf)}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground group-hover:text-foreground"
                      >
                        <ChevronRight className="size-4" />
                      </button>
                    </div>
                  </div>

                  {wf.description ? (
                    <p className="mt-1 truncate text-[12px] text-muted-foreground">
                      {wf.description}
                    </p>
                  ) : null}

                  {/* Step Flow Preview */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-y-1.5 text-[12px]">
                    {wf.steps.map((step, idx) => {
                      const meta = statusMap.get(step.statusKey);
                      if (!meta) return null;
                      const handoffBot =
                        step.handler.type === "bot" ? botById.get(step.handler.botId) : undefined;
                      return (
                        <Fragment key={step.statusKey}>
                          {idx > 0 ? (
                            <ArrowRight className="mx-1 size-3 shrink-0 text-muted-foreground/45" />
                          ) : null}
                          <span className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background px-1.5 py-0.5 text-[11px] text-foreground">
                            <StatusGlyph icon={meta.icon} color={meta.color} className="size-3" />
                            <span>{meta.name}</span>
                            {handoffBot ? (
                              <span className="ml-0.5 inline-flex items-center gap-0.5 rounded bg-muted px-1 py-0 text-[10px] text-muted-foreground">
                                <TicketBotAvatar bot={handoffBot} size={11} />
                                <span>{handoffBot.name}</span>
                              </span>
                            ) : null}
                          </span>
                        </Fragment>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Shared Status Library */}
        <section className="space-y-3" data-testid="workflow-status-library">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-[14px] font-semibold text-foreground">状态库</h3>
              <p className="text-[12px] text-muted-foreground">
                所有工作流共享此状态库；修改名称、颜色或图标后，看板与所有引用该状态的工作流将同步更新。
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => openCreateStatus("started", "library", false)}
              className="gap-1.5"
            >
              <Plus className="size-3.5" />
              <span>新建状态</span>
            </Button>
          </div>

          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {CATEGORY_META.map((cat) => {
              const items = savedConfig.statuses.filter((s) => s.category === cat.value);
              return (
                <div key={cat.value}>
                  <div className="flex items-center justify-between bg-muted/40 px-4 py-2">
                    <span className="text-[12px] font-semibold text-muted-foreground">
                      {cat.label}（{items.length}）
                    </span>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => openCreateStatus(cat.value, "library", false)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Plus className="size-3" />
                      <span>新建</span>
                    </button>
                  </div>
                  <div className="divide-y divide-border/60">
                    {items.map((entry) => {
                      const usage = statusUsageCount(entry.key);
                      const count = statusCounts[entry.key] ?? 0;
                      return (
                        <div
                          key={entry.key}
                          className="flex items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-muted/20"
                        >
                          <StatusGlyph
                            icon={entry.icon}
                            color={entry.color}
                            className="size-4 shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-foreground">{entry.name}</span>
                              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                                {entry.key}
                              </code>
                              {usage > 0 ? (
                                <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                                  {usage} 套工作流使用
                                </span>
                              ) : null}
                              {count > 0 ? (
                                <span className="text-[11px] tabular-nums text-muted-foreground">
                                  {count} 张工单
                                </span>
                              ) : null}
                            </div>
                            {entry.description ? (
                              <p className="truncate text-[12px] text-muted-foreground">
                                {entry.description}
                              </p>
                            ) : null}
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title={`编辑「${entry.name}」`}
                              disabled={saving}
                              onClick={() => openEditStatus(entry, "library")}
                              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                            >
                              <Pencil className="size-3.5" />
                            </button>
                            {!entry.isSystem ? (
                              <button
                                type="button"
                                title={`删除「${entry.name}」`}
                                disabled={saving || usage > 0 || count > 0}
                                onClick={() => deleteLibraryStatus(entry)}
                                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-30"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    );
  };

  return (
    <div data-testid="workflow-settings-panel">
      {editorDraft ? renderEditorView(editorDraft) : renderListView()}

      {/* Create / Edit Status Dialog */}
      <Dialog
        open={statusEditor !== null}
        onOpenChange={(open) => {
          if (!open) setStatusEditor(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-[15px]">
              {statusEditor?.mode === "create" ? "新建状态" : "编辑状态"}
            </DialogTitle>
          </DialogHeader>
          {statusEditor ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3 rounded-lg border bg-muted/30 px-3 py-2">
                <StatusGlyph
                  icon={statusEditor.icon}
                  color={statusEditor.color}
                  className="size-4"
                />
                <span className="font-medium text-foreground">
                  {statusEditor.name.trim() || "状态名称预览"}
                </span>
                <code className="ml-auto rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {statusEditor.key ||
                    slugifyStatusKey(
                      statusEditor.name || "stage",
                      new Set(
                        (statusEditor.scope === "editor" && editorDraft
                          ? editorDraft.statuses
                          : savedConfig.statuses
                        ).map((s) => s.key),
                      ),
                    )}
                </code>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">名称</label>
                <Input
                  autoFocus
                  value={statusEditor.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    const existingKeys = new Set(
                      (statusEditor.scope === "editor" && editorDraft
                        ? editorDraft.statuses
                        : savedConfig.statuses
                      ).map((s) => s.key),
                    );
                    setStatusEditor((prev) =>
                      prev
                        ? {
                            ...prev,
                            name: nextName,
                            key:
                              prev.mode === "create" && !prev.keyTouched
                                ? slugifyStatusKey(nextName, existingKeys)
                                : prev.key,
                          }
                        : null,
                    );
                  }}
                  placeholder="例如：QA 测试、设计评审、待发布"
                />
              </div>

              {statusEditor.mode === "create" ? (
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-[12px] font-medium">状态 Key（英文标识）</label>
                    <Input
                      value={statusEditor.key}
                      onChange={(e) =>
                        setStatusEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                key: e.target.value.toLowerCase(),
                                keyTouched: true,
                              }
                            : null,
                        )
                      }
                      placeholder="例如：qa"
                      className="font-mono text-[12px]"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-[12px] font-medium">生命周期分类</label>
                    <OptionSelect<BoardStatusCategory>
                      aria-label="生命周期分类"
                      value={statusEditor.category}
                      options={CATEGORY_META.map((c) => ({ value: c.value, label: c.label }))}
                      onValueChange={(category) => {
                        const meta = CATEGORY_META.find((c) => c.value === category);
                        setStatusEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                category,
                                icon: meta?.defaultIcon ?? prev.icon,
                              }
                            : null,
                        );
                      }}
                    />
                  </div>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">说明（可选）</label>
                <Input
                  value={statusEditor.description}
                  onChange={(e) =>
                    setStatusEditor((prev) =>
                      prev ? { ...prev, description: e.target.value } : null,
                    )
                  }
                  placeholder="简要说明处于此状态的工单含义"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">颜色</label>
                <div className="flex flex-wrap gap-1.5">
                  {COLOR_PRESETS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`选择颜色 ${hex}`}
                      onClick={() =>
                        setStatusEditor((prev) => (prev ? { ...prev, color: hex } : null))
                      }
                      className={`flex size-6 items-center justify-center rounded-full border transition-transform ${
                        statusEditor.color.toLowerCase() === hex
                          ? "scale-110 ring-2 ring-foreground/60 ring-offset-1"
                          : "border-black/10 hover:scale-105"
                      }`}
                      style={{ backgroundColor: hex }}
                    >
                      {statusEditor.color.toLowerCase() === hex ? (
                        <Check className="size-3 text-white" />
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">图标</label>
                <div className="flex flex-wrap gap-1.5">
                  {BOARD_STATUS_ICONS.map((icon) => (
                    <button
                      key={icon}
                      type="button"
                      title={ICON_LABELS[icon]}
                      aria-label={ICON_LABELS[icon]}
                      onClick={() =>
                        setStatusEditor((prev) => (prev ? { ...prev, icon } : null))
                      }
                      className={`inline-flex size-8 items-center justify-center rounded-md border transition-colors ${
                        statusEditor.icon === icon
                          ? "border-foreground/40 bg-muted shadow-xs"
                          : "border-border hover:bg-muted/50"
                      }`}
                    >
                      <StatusGlyph icon={icon} color={statusEditor.color} className="size-4" />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setStatusEditor(null)}>
              取消
            </Button>
            <Button type="button" size="sm" onClick={commitStatusEditor}>
              {statusEditor?.mode === "create" ? "创建" : "确定"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Ticket Migration Mapping Dialog */}
      <Dialog
        open={mappingDialog !== null}
        onOpenChange={(open) => {
          if (!open) setMappingDialog(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-[15px]">迁移移除列中的工单</DialogTitle>
          </DialogHeader>
          {mappingDialog ? (
            <div className="space-y-3 text-[13px]">
              <p className="text-[12px] text-muted-foreground">
                以下列在新工作流中不存在但仍有工单，请为它们选择去处（迁移不会自动唤醒 Bot）：
              </p>
              <div className="space-y-2.5">
                {mappingDialog.removed.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-3 rounded-lg border bg-muted/20 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-foreground">{item.name}</div>
                      <div className="text-[11px] text-muted-foreground">{item.count} 张工单</div>
                    </div>
                    <OptionSelect
                      aria-label={`将 ${item.name} 的工单迁移到`}
                      className="w-40 shrink-0"
                      value={mappingDialog.mapping[item.key] ?? "todo"}
                      options={destinationMappingOptions}
                      onValueChange={(dest) =>
                        setMappingDialog((prev) =>
                          prev
                            ? { ...prev, mapping: { ...prev.mapping, [item.key]: dest } }
                            : null,
                        )
                      }
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => setMappingDialog(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() =>
                mappingDialog &&
                void persistConfig(mappingDialog.nextConfig, {
                  statusMapping: mappingDialog.mapping,
                  successMessage: mappingDialog.successMessage,
                  onSuccess: mappingDialog.onSuccess,
                })
              }
            >
              {saving ? <Spinner className="mr-1.5 size-3.5" /> : null}
              确认迁移并保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
