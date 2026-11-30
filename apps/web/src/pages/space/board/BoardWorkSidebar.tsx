import type {
  BoardProjectConfig,
  BoardSavedViewConfig,
  BoardWorkflow,
  Ticket,
} from "@rakazo/contracts";
import { normalizeBoardWorkflow } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionSelect,
  toast,
} from "@rakazo/ui-web";
import {
  Archive,
  Bookmark,
  Bot as BotIcon,
  Check,
  CircleDashed,
  ClipboardCheck,
  Clock,
  Folder,
  FolderKanban,
  PanelLeftClose,
  Pencil,
  Plus,
  SquarePen,
  Trash2,
  UserCircle,
} from "lucide-react";
import { useMemo, useState } from "react";
import { StatusIcon } from "./board-icons";
import type { BoardFilters } from "./board-state";
import { useBoardWorkflow } from "./workflow-context";

export type WorkNavScope =
  | { kind: "builtin"; id: "all" | "active" | "running" | "backlog" }
  | { kind: "saved"; id: string }
  | { kind: "project"; id: string | "__none__" };

const PROJECT_COLORS = [
  "#3b82f6",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#10b981",
  "#06b6d4",
  "#6b7280",
] as const;

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function scopeTitle(
  scope: WorkNavScope,
  projects: readonly BoardProjectConfig[],
  savedViews: readonly BoardSavedViewConfig[],
): string {
  if (scope.kind === "builtin") {
    switch (scope.id) {
      case "all":
        return "全部任务";
      case "active":
        return "我的工作";
      case "running":
        return "运行中";
      case "backlog":
        return "待规划";
    }
  }
  if (scope.kind === "saved") {
    return savedViews.find((v) => v.id === scope.id)?.name ?? "自定义视图";
  }
  if (scope.id === "__none__") return "无项目";
  return projects.find((p) => p.id === scope.id)?.name ?? "项目";
}

export function BoardWorkSidebar({
  tickets,
  activeTicketRef,
  scope,
  onSelectScope,
  onOpenTicket,
  onNewTicket,
  onCollapse,
  currentFilters,
  onPersistWorkflow,
}: {
  tickets: Ticket[];
  activeTicketRef?: string;
  scope: WorkNavScope;
  onSelectScope: (next: WorkNavScope) => void;
  onOpenTicket: (ticket: Ticket) => void;
  onNewTicket: () => void;
  onCollapse: () => void;
  currentFilters: BoardFilters;
  onPersistWorkflow: (next: BoardWorkflow, successMessage: string) => Promise<void>;
}) {
  const { workflow, isCompleted } = useBoardWorkflow();
  const projects = workflow.projects ?? [];
  const savedViews = workflow.savedViews ?? [];
  const workflows = workflow.workflows ?? [];

  const [inboxTab, setInboxTab] = useState<"inbox" | "running" | "recent">("inbox");
  const [saving, setSaving] = useState(false);

  // Project create/edit modal state
  const [projectEditor, setProjectEditor] = useState<{
    mode: "create" | "edit";
    id?: string;
    name: string;
    description: string;
    color: string;
    workflowId: string;
  } | null>(null);

  // Save view modal state
  const [viewModalOpen, setViewModalOpen] = useState(false);
  const [viewName, setViewName] = useState("");

  const runningTickets = useMemo(() => tickets.filter((t) => Boolean(t.activeRun)), [tickets]);
  const activeTickets = useMemo(
    () =>
      tickets
        .filter((t) => !isCompleted(t.status) && t.status !== "backlog")
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
    [tickets, isCompleted],
  );
  const noProjectTickets = useMemo(() => tickets.filter((t) => !t.projectId), [tickets]);
  const noProjectActivePreview = useMemo(
    () => activeTickets.filter((t) => !t.projectId).slice(0, 3),
    [activeTickets],
  );
  const allActivePreview = useMemo(() => activeTickets.slice(0, 3), [activeTickets]);

  const inboxItems = useMemo(() => {
    if (inboxTab === "running") return runningTickets.slice(0, 4);
    if (inboxTab === "recent") {
      return [...tickets]
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        .slice(0, 4);
    }
    // Default inbox: running tickets first, then in-progress/review tickets
    return runningTickets.length > 0 ? runningTickets.slice(0, 4) : [];
  }, [inboxTab, runningTickets, tickets]);

  const workflowOptions = useMemo(
    () => [
      { value: "__default__", label: "跟随空间默认工作流" },
      ...workflows.map((w) => ({ value: w.id, label: w.name })),
    ],
    [workflows],
  );

  const commitProject = async () => {
    if (!projectEditor) return;
    const cleanName = projectEditor.name.trim();
    if (!cleanName) {
      toast.error("请输入项目名称");
      return;
    }
    const item: BoardProjectConfig = {
      id: projectEditor.mode === "edit" && projectEditor.id ? projectEditor.id : makeId("prj"),
      name: cleanName,
      description: projectEditor.description.trim(),
      color: projectEditor.color,
      workflowId: projectEditor.workflowId === "__default__" ? null : projectEditor.workflowId,
    };
    const nextProjects =
      projectEditor.mode === "create"
        ? [...projects, item]
        : projects.map((p) => (p.id === item.id ? item : p));
    setSaving(true);
    try {
      await onPersistWorkflow(
        normalizeBoardWorkflow({ ...workflow, projects: nextProjects }),
        projectEditor.mode === "create" ? `已创建项目「${cleanName}」` : `已更新项目「${cleanName}」`,
      );
      setProjectEditor(null);
      if (projectEditor.mode === "create") {
        onSelectScope({ kind: "project", id: item.id });
      }
    } finally {
      setSaving(false);
    }
  };

  const deleteProject = async (target: BoardProjectConfig) => {
    setSaving(true);
    try {
      await onPersistWorkflow(
        normalizeBoardWorkflow({
          ...workflow,
          projects: projects.filter((p) => p.id !== target.id),
        }),
        `已删除项目「${target.name}」`,
      );
      if (scope.kind === "project" && scope.id === target.id) {
        onSelectScope({ kind: "builtin", id: "all" });
      }
    } finally {
      setSaving(false);
    }
  };

  const commitSavedView = async () => {
    const cleanName = viewName.trim();
    if (!cleanName) {
      toast.error("请输入视图名称");
      return;
    }
    const nextView: BoardSavedViewConfig = {
      id: makeId("view"),
      name: cleanName,
      statuses: currentFilters.statuses,
      priorities: currentFilters.priorities,
      assigneeIds: currentFilters.assigneeIds,
      labels: currentFilters.labels,
      runningOnly: currentFilters.runningOnly,
    };
    setSaving(true);
    try {
      await onPersistWorkflow(
        normalizeBoardWorkflow({ ...workflow, savedViews: [...savedViews, nextView] }),
        `已保存视图「${cleanName}」`,
      );
      setViewName("");
      setViewModalOpen(false);
      onSelectScope({ kind: "saved", id: nextView.id });
    } finally {
      setSaving(false);
    }
  };

  const deleteSavedView = async (target: BoardSavedViewConfig) => {
    setSaving(true);
    try {
      await onPersistWorkflow(
        normalizeBoardWorkflow({
          ...workflow,
          savedViews: savedViews.filter((v) => v.id !== target.id),
        }),
        `已删除视图「${target.name}」`,
      );
      if (scope.kind === "saved" && scope.id === target.id) {
        onSelectScope({ kind: "builtin", id: "all" });
      }
    } finally {
      setSaving(false);
    }
  };

  const isSelected = (candidate: WorkNavScope) =>
    !activeTicketRef && scope.kind === candidate.kind && scope.id === candidate.id;

  const navBtnClass = (active: boolean) =>
    `group flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors ${
      active
        ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
        : "text-foreground/80 hover:bg-sidebar-accent/60 hover:text-foreground"
    }`;

  const renderNestedTickets = (items: Ticket[]) => {
    if (items.length === 0) return null;
    return (
      <div className="mt-0.5 ml-3.5 space-y-0.5 border-s border-border/70 pl-2">
        {items.map((t) => {
          const isCurrent =
            activeTicketRef !== undefined &&
            (t.ref.toLowerCase() === activeTicketRef.toLowerCase() || t.id === activeTicketRef);
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => onOpenTicket(t)}
              className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] transition-colors ${
                isCurrent
                  ? "bg-sidebar-accent font-medium text-foreground"
                  : "text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground"
              }`}
            >
              <StatusIcon status={t.status} className="size-3 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              {t.activeRun ? (
                <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--mc-brand)]" />
              ) : null}
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <aside
      data-testid="board-work-sidebar"
      className="hidden h-full w-[252px] shrink-0 flex-col border-e border-sidebar-border bg-sidebar text-sidebar-foreground md:flex"
    >
      {/* Top Header */}
      <div className="app-drag flex h-12 shrink-0 items-center justify-between px-3.5">
        <span className="text-[15px] font-semibold tracking-tight text-foreground">工作</span>
        <div className="app-no-drag flex items-center gap-0.5">
          <button
            type="button"
            title="新建工单"
            aria-label="新建工单"
            onClick={onNewTicket}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <SquarePen className="size-3.5" />
          </button>
          <button
            type="button"
            title="收起侧栏"
            aria-label="收起侧栏"
            onClick={onCollapse}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            <PanelLeftClose className="size-4" />
          </button>
        </div>
      </div>

      {/* Scrollable Sections */}
      <div className="rk-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-2.5 pb-4">
        {/* Inbox / Activity Section */}
        <section className="space-y-1.5">
          <div className="flex items-center gap-1 px-1">
            <button
              type="button"
              onClick={() => setInboxTab("inbox")}
              className={`rounded-md px-2 py-0.5 text-[12px] font-medium transition-colors ${
                inboxTab === "inbox"
                  ? "bg-sidebar-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              收件箱
            </button>
            <button
              type="button"
              title="运行中任务"
              onClick={() => setInboxTab("running")}
              className={`inline-flex size-6 items-center justify-center rounded-md transition-colors ${
                inboxTab === "running"
                  ? "bg-sidebar-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Clock className="size-3.5" />
            </button>
            <button
              type="button"
              title="最近更新"
              onClick={() => setInboxTab("recent")}
              className={`inline-flex size-6 items-center justify-center rounded-md transition-colors ${
                inboxTab === "recent"
                  ? "bg-sidebar-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Archive className="size-3.5" />
            </button>
          </div>
          {inboxItems.length === 0 ? (
            <div className="px-3 py-1.5 text-[12px] text-muted-foreground/75">暂无通知</div>
          ) : (
            <div className="space-y-0.5">
              {inboxItems.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onOpenTicket(t)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-foreground/85 hover:bg-sidebar-accent/60"
                >
                  <StatusIcon status={t.status} className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  {t.activeRun ? (
                    <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--mc-brand)]" />
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Views Section */}
        <section className="space-y-1">
          <div className="flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground">
            <span>视图</span>
            <button
              type="button"
              title="保存当前筛选为自定义视图"
              aria-label="保存自定义视图"
              onClick={() => setViewModalOpen(true)}
              className="inline-flex size-5 items-center justify-center rounded hover:bg-sidebar-accent hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            <div>
              <button
                type="button"
                onClick={() => onSelectScope({ kind: "builtin", id: "all" })}
                className={navBtnClass(isSelected({ kind: "builtin", id: "all" }))}
              >
                <ClipboardCheck className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">全部任务</span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {tickets.length}
                </span>
              </button>
              {renderNestedTickets(allActivePreview)}
            </div>

            <button
              type="button"
              onClick={() => onSelectScope({ kind: "builtin", id: "active" })}
              className={navBtnClass(isSelected({ kind: "builtin", id: "active" }))}
            >
              <UserCircle className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">我的工作</span>
              {activeTickets.length > 0 ? (
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {activeTickets.length}
                </span>
              ) : null}
            </button>

            <button
              type="button"
              onClick={() => onSelectScope({ kind: "builtin", id: "running" })}
              className={navBtnClass(isSelected({ kind: "builtin", id: "running" }))}
            >
              <BotIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">运行中</span>
              {runningTickets.length > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--mc-brand)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[var(--mc-brand)]">
                  <span className="size-1.5 animate-pulse rounded-full bg-[var(--mc-brand)]" />
                  {runningTickets.length}
                </span>
              ) : null}
            </button>

            <button
              type="button"
              onClick={() => onSelectScope({ kind: "builtin", id: "backlog" })}
              className={navBtnClass(isSelected({ kind: "builtin", id: "backlog" }))}
            >
              <CircleDashed className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">待规划</span>
            </button>

            {savedViews.map((view) => (
              <div key={view.id} className="group flex items-center">
                <button
                  type="button"
                  onClick={() => onSelectScope({ kind: "saved", id: view.id })}
                  className={navBtnClass(isSelected({ kind: "saved", id: view.id }))}
                >
                  <Bookmark className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{view.name}</span>
                  <span
                    role="button"
                    tabIndex={0}
                    title={`删除视图「${view.name}」`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteSavedView(view);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.stopPropagation();
                        void deleteSavedView(view);
                      }
                    }}
                    className="hidden size-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive group-hover:inline-flex"
                  >
                    <Trash2 className="size-3" />
                  </span>
                </button>
              </div>
            ))}
          </div>
        </section>

        {/* Projects Section */}
        <section className="space-y-1">
          <div className="flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground">
            <span>项目</span>
            <button
              type="button"
              title="新建项目"
              aria-label="新建项目"
              onClick={() =>
                setProjectEditor({
                  mode: "create",
                  name: "",
                  description: "",
                  color: PROJECT_COLORS[projects.length % PROJECT_COLORS.length]!,
                  workflowId: "__default__",
                })
              }
              className="inline-flex size-5 items-center justify-center rounded hover:bg-sidebar-accent hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            <div>
              <button
                type="button"
                onClick={() => onSelectScope({ kind: "project", id: "__none__" })}
                className={navBtnClass(isSelected({ kind: "project", id: "__none__" }))}
              >
                <Folder className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">无项目</span>
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {noProjectTickets.length}
                </span>
              </button>
              {renderNestedTickets(noProjectActivePreview)}
            </div>

            {projects.map((project) => {
              const count = tickets.filter((t) => t.projectId === project.id).length;
              const preview = activeTickets.filter((t) => t.projectId === project.id).slice(0, 3);
              return (
                <div key={project.id}>
                  <div className="group flex items-center">
                    <button
                      type="button"
                      onClick={() => onSelectScope({ kind: "project", id: project.id })}
                      className={navBtnClass(isSelected({ kind: "project", id: project.id }))}
                    >
                      <FolderKanban
                        className="size-4 shrink-0"
                        style={{ color: project.color }}
                      />
                      <span className="min-w-0 flex-1 truncate">{project.name}</span>
                      <span className="text-[11px] tabular-nums text-muted-foreground group-hover:hidden">
                        {count}
                      </span>
                      <span className="hidden items-center gap-0.5 group-hover:inline-flex">
                        <span
                          role="button"
                          tabIndex={0}
                          title={`编辑「${project.name}」`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setProjectEditor({
                              mode: "edit",
                              id: project.id,
                              name: project.name,
                              description: project.description,
                              color: project.color,
                              workflowId: project.workflowId ?? "__default__",
                            });
                          }}
                          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          <Pencil className="size-3" />
                        </span>
                        <span
                          role="button"
                          tabIndex={0}
                          title={`删除「${project.name}」`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void deleteProject(project);
                          }}
                          className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 className="size-3" />
                        </span>
                      </span>
                    </button>
                  </div>
                  {renderNestedTickets(preview)}
                </div>
              );
            })}

            <button
              type="button"
              onClick={() =>
                setProjectEditor({
                  mode: "create",
                  name: "",
                  description: "",
                  color: PROJECT_COLORS[projects.length % PROJECT_COLORS.length]!,
                  workflowId: "__default__",
                })
              }
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground"
            >
              <Plus className="size-3.5 shrink-0" />
              <span>新建项目</span>
            </button>
          </div>
        </section>
      </div>

      {/* Create / Edit Project Dialog */}
      <Dialog open={projectEditor !== null} onOpenChange={(o) => !o && setProjectEditor(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-[15px]">
              {projectEditor?.mode === "create" ? "新建项目" : "编辑项目"}
            </DialogTitle>
          </DialogHeader>
          {projectEditor ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">项目名称</label>
                <Input
                  autoFocus
                  value={projectEditor.name}
                  onChange={(e) =>
                    setProjectEditor((p) => (p ? { ...p, name: e.target.value } : null))
                  }
                  placeholder="例如：移动端改版、AI Agent 平台"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">说明（可选）</label>
                <Input
                  value={projectEditor.description}
                  onChange={(e) =>
                    setProjectEditor((p) => (p ? { ...p, description: e.target.value } : null))
                  }
                  placeholder="简要描述项目目标或范围"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">使用的工作流</label>
                <OptionSelect
                  aria-label="项目工作流"
                  value={projectEditor.workflowId}
                  options={workflowOptions}
                  onValueChange={(workflowId) =>
                    setProjectEditor((p) => (p ? { ...p, workflowId } : null))
                  }
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">图标颜色</label>
                <div className="flex flex-wrap gap-1.5">
                  {PROJECT_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() =>
                        setProjectEditor((p) => (p ? { ...p, color: hex } : null))
                      }
                      className={`flex size-6 items-center justify-center rounded-full border ${
                        projectEditor.color.toLowerCase() === hex
                          ? "scale-110 ring-2 ring-foreground/60 ring-offset-1"
                          : "border-black/10"
                      }`}
                      style={{ backgroundColor: hex }}
                    >
                      {projectEditor.color.toLowerCase() === hex ? (
                        <Check className="size-3 text-white" />
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => setProjectEditor(null)}
            >
              取消
            </Button>
            <Button type="button" size="sm" disabled={saving} onClick={() => void commitProject()}>
              {projectEditor?.mode === "create" ? "创建项目" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Save Custom View Dialog */}
      <Dialog open={viewModalOpen} onOpenChange={setViewModalOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-[15px]">保存为自定义视图</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <label className="block text-[12px] font-medium">视图名称</label>
            <Input
              autoFocus
              value={viewName}
              onChange={(e) => setViewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitSavedView();
                }
              }}
              placeholder="例如：高优待办、前端 Bug"
            />
            <p className="text-[11px] text-muted-foreground">
              将保存当前看板的状态、优先级、负责人、标签与运行中筛选条件。
            </p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => setViewModalOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void commitSavedView()}
            >
              保存视图
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
