import type {
  BoardProjectConfig,
  BoardSavedViewConfig,
  BoardWorkflow,
  Ticket,
} from "@rakazo/contracts";
import { normalizeBoardWorkflow } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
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
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  ClipboardCheck,
  Clock,
  Folder,
  FolderKanban,
  PanelLeftClose,
  Pencil,
  Plus,
  RotateCcw,
  SquarePen,
  Trash2,
  UserCircle,
} from "lucide-react";
import { useMemo, useState } from "react";
import { StatusIcon } from "./board-icons";
import type { BoardFilters } from "./board-state";
import { filterAndSortTickets } from "./board-state";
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

const INBOX_READ_STORAGE_KEY = "rakazo.board.inbox-read.v1";
const COLLAPSED_STORAGE_KEY = "rakazo.board.work-sidebar-collapsed.v1";

function loadCollapsedMap(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, boolean>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function saveCollapsedMap(next: Record<string, boolean>) {
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

function loadReadInboxKeys(): Set<string> {
  try {
    const raw = window.localStorage.getItem(INBOX_READ_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === "string"));
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function saveReadInboxKeys(keys: Set<string>) {
  try {
    // Cap persisted keys to most recent 200 entries to prevent unbounded growth.
    const arr = Array.from(keys).slice(-200);
    window.localStorage.setItem(INBOX_READ_STORAGE_KEY, JSON.stringify(arr));
  } catch {
    // ignore
  }
}

function inboxEventKey(ticket: Ticket): string {
  return `${ticket.id}:${ticket.updatedAt}:${ticket.latestRunStatus ?? ""}:${ticket.awaitingInput ? "1" : "0"}`;
}

type InboxEvent = {
  ticket: Ticket;
  eventKey: string;
  label: string;
  badgeClass: string;
  priority: number;
};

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

  const [inboxTab, setInboxTab] = useState<"inbox" | "running" | "archived">("inbox");
  const [readKeys, setReadKeys] = useState<Set<string>>(() => loadReadInboxKeys());
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>(() => loadCollapsedMap());
  const [saving, setSaving] = useState(false);
  const [deletingProject, setDeletingProject] = useState<BoardProjectConfig | null>(null);

  const isCollapsed = (key: string, defaultCollapsed = false) =>
    key in collapsedMap ? Boolean(collapsedMap[key]) : defaultCollapsed;
  const setCollapsed = (key: string, collapsed: boolean) => {
    setCollapsedMap((prev) => {
      if (key in prev && Boolean(prev[key]) === collapsed) return prev;
      const next = { ...prev, [key]: collapsed };
      saveCollapsedMap(next);
      return next;
    });
  };
  const toggleCollapsed = (key: string, defaultCollapsed = false) => {
    setCollapsedMap((prev) => {
      const current = key in prev ? Boolean(prev[key]) : defaultCollapsed;
      const next = { ...prev, [key]: !current };
      saveCollapsedMap(next);
      return next;
    });
  };

  const markRead = (key: string) => {
    setReadKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      saveReadInboxKeys(next);
      return next;
    });
  };

  const restoreRead = (key: string) => {
    setReadKeys((prev) => {
      const next = new Set(prev);
      next.delete(key);
      saveReadInboxKeys(next);
      return next;
    });
  };

  // Project create/edit modal state
  const [projectEditor, setProjectEditor] = useState<{
    mode: "create" | "edit";
    id?: string;
    name: string;
    description: string;
    color: string;
    workflowId: string;
    cwd: string;
    repoUrl: string;
  } | null>(null);

  // Save view modal state
  const [viewModalOpen, setViewModalOpen] = useState(false);
  const [viewName, setViewName] = useState("");

  const runningTickets = useMemo(() => tickets.filter((t) => Boolean(t.activeRun)), [tickets]);
  const backlogTickets = useMemo(
    () =>
      tickets
        .filter((t) => t.status === "backlog")
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
    [tickets],
  );
  const activeTickets = useMemo(
    () =>
      tickets
        .filter((t) => !isCompleted(t.status) && t.status !== "backlog")
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
    [tickets, isCompleted],
  );
  const noProjectTickets = useMemo(() => tickets.filter((t) => !t.projectId), [tickets]);
  const sortActiveThenRecent = useMemo(
    () => (list: Ticket[]) =>
      [...list].sort((a, b) => {
        const aDone = isCompleted(a.status) ? 1 : 0;
        const bDone = isCompleted(b.status) ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      }),
    [isCompleted],
  );
  const noProjectActivePreview = useMemo(
    () => sortActiveThenRecent(noProjectTickets).slice(0, 6),
    [noProjectTickets, sortActiveThenRecent],
  );
  const allActivePreview = useMemo(
    () => sortActiveThenRecent(tickets).slice(0, 6),
    [tickets, sortActiveThenRecent],
  );

  const allInboxEvents = useMemo<InboxEvent[]>(() => {
    const out: InboxEvent[] = [];
    for (const t of tickets) {
      const completed = isCompleted(t.status);
      if (t.awaitingInput) {
        out.push({
          ticket: t,
          eventKey: inboxEventKey(t),
          label: "待审批",
          badgeClass: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
          priority: 1,
        });
      } else if (t.latestRunStatus === "failed" && !completed) {
        out.push({
          ticket: t,
          eventKey: inboxEventKey(t),
          label: "执行失败",
          badgeClass: "bg-destructive/15 text-destructive",
          priority: 2,
        });
      } else if (t.activeRun) {
        out.push({
          ticket: t,
          eventKey: inboxEventKey(t),
          label: t.activeRun.status === "running" ? "运行中" : "排队中",
          badgeClass:
            "bg-[color-mix(in_oklab,var(--mc-brand)_14%,transparent)] text-[var(--mc-brand)]",
          priority: 3,
        });
      } else if (t.status === "blocked") {
        out.push({
          ticket: t,
          eventKey: inboxEventKey(t),
          label: "已阻塞",
          badgeClass: "bg-destructive/12 text-destructive",
          priority: 4,
        });
      } else if (t.status === "review") {
        out.push({
          ticket: t,
          eventKey: inboxEventKey(t),
          label: "待审核",
          badgeClass: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
          priority: 5,
        });
      } else if (!completed && (t.commentCount ?? 0) > 0) {
        out.push({
          ticket: t,
          eventKey: inboxEventKey(t),
          label: `${t.commentCount} 评论`,
          badgeClass: "bg-muted text-muted-foreground",
          priority: 6,
        });
      }
    }
    return out.sort(
      (a, b) =>
        a.priority - b.priority ||
        new Date(b.ticket.updatedAt).getTime() - new Date(a.ticket.updatedAt).getTime(),
    );
  }, [tickets, isCompleted]);

  const unreadInbox = useMemo(
    () => allInboxEvents.filter((ev) => !readKeys.has(ev.eventKey)),
    [allInboxEvents, readKeys],
  );
  const archivedInbox = useMemo(
    () => allInboxEvents.filter((ev) => readKeys.has(ev.eventKey)),
    [allInboxEvents, readKeys],
  );

  const markAllRead = () => {
    setReadKeys((prev) => {
      const next = new Set(prev);
      for (const ev of unreadInbox) next.add(ev.eventKey);
      saveReadInboxKeys(next);
      return next;
    });
  };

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
    const cleanCwd = projectEditor.cwd.trim();
    const cleanRepoUrl = projectEditor.repoUrl.trim();
    const item: BoardProjectConfig = {
      id: projectEditor.mode === "edit" && projectEditor.id ? projectEditor.id : makeId("prj"),
      name: cleanName,
      description: projectEditor.description.trim(),
      color: projectEditor.color,
      workflowId: projectEditor.workflowId === "__default__" ? null : projectEditor.workflowId,
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      ...(cleanRepoUrl ? { repoUrl: cleanRepoUrl } : {}),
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
      projectIds: currentFilters.projectIds,
      customProperties: currentFilters.customProperties,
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

  const handleRowClick = (candidate: WorkNavScope, nodeKey: string, defaultCollapsed = false) => {
    if (isSelected(candidate)) {
      toggleCollapsed(nodeKey, defaultCollapsed);
      return;
    }
    onSelectScope(candidate);
    if (isCollapsed(nodeKey, defaultCollapsed)) {
      setCollapsed(nodeKey, false);
    }
  };

  const navBtnClass = (active: boolean) =>
    `group flex w-full select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors ${
      active
        ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
        : "text-foreground/80 hover:bg-sidebar-accent/60 hover:text-foreground"
    }`;

  const renderNodeChevron = (key: string, label: string, defaultCollapsed = false) => {
    const collapsed = isCollapsed(key, defaultCollapsed);
    return (
      <span
        role="button"
        tabIndex={0}
        title={collapsed ? `展开${label}列表` : `收起${label}列表`}
        aria-label={collapsed ? `展开${label}列表` : `收起${label}列表`}
        aria-expanded={!collapsed}
        onClick={(e) => {
          e.stopPropagation();
          toggleCollapsed(key, defaultCollapsed);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            toggleCollapsed(key, defaultCollapsed);
          }
        }}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        {collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
      </span>
    );
  };

  const renderNestedTickets = (items: Ticket[], showEmpty = false) => {
    if (items.length === 0) {
      if (!showEmpty) return null;
      return (
        <div className="mt-0.5 ml-3.5 border-s border-border/70 py-1 pl-3.5 text-[11px] text-muted-foreground/70">
          暂无任务
        </div>
      );
    }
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
          <div className="flex items-center justify-between gap-1 px-1">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setInboxTab("inbox")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px] font-medium transition-colors ${
                  inboxTab === "inbox"
                    ? "bg-sidebar-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>收件箱</span>
                {unreadInbox.length > 0 ? (
                  <span className="rounded-full bg-[color-mix(in_oklab,var(--mc-brand)_14%,transparent)] px-1 text-[10px] font-semibold tabular-nums text-[var(--mc-brand)]">
                    {unreadInbox.length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                title="运行中任务"
                aria-label="运行中任务"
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
                title="已归档通知"
                aria-label="已归档通知"
                onClick={() => setInboxTab("archived")}
                className={`inline-flex size-6 items-center justify-center rounded-md transition-colors ${
                  inboxTab === "archived"
                    ? "bg-sidebar-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Archive className="size-3.5" />
              </button>
            </div>
            {inboxTab === "inbox" && unreadInbox.length > 0 ? (
              <button
                type="button"
                title="全部标为已读"
                aria-label="全部标为已读"
                onClick={markAllRead}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
              >
                <CheckCheck className="size-3.5" />
              </button>
            ) : null}
          </div>

          {inboxTab === "running" ? (
            runningTickets.length === 0 ? (
              <div className="px-3 py-1.5 text-[12px] text-muted-foreground/75">暂无运行中任务</div>
            ) : (
              <div className="space-y-0.5">
                {runningTickets.slice(0, 5).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onOpenTicket(t)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-foreground/85 hover:bg-sidebar-accent/60"
                  >
                    <StatusIcon status={t.status} className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                    <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--mc-brand)]" />
                  </button>
                ))}
              </div>
            )
          ) : inboxTab === "archived" ? (
            archivedInbox.length === 0 ? (
              <div className="px-3 py-1.5 text-[12px] text-muted-foreground/75">暂无已归档通知</div>
            ) : (
              <div className="space-y-0.5">
                {archivedInbox.slice(0, 5).map((ev) => (
                  <div key={ev.eventKey} className="group flex items-center">
                    <button
                      type="button"
                      onClick={() => onOpenTicket(ev.ticket)}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                    >
                      <StatusIcon status={ev.ticket.status} className="size-3 shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1 truncate">{ev.ticket.title}</span>
                      <span
                        role="button"
                        tabIndex={0}
                        title="恢复到收件箱"
                        aria-label={`恢复「${ev.ticket.title}」到收件箱`}
                        onClick={(e) => {
                          e.stopPropagation();
                          restoreRead(ev.eventKey);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.stopPropagation();
                            restoreRead(ev.eventKey);
                          }
                        }}
                        className="hidden size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground group-hover:inline-flex"
                      >
                        <RotateCcw className="size-3" />
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            )
          ) : unreadInbox.length === 0 ? (
            <div className="px-3 py-1.5 text-[12px] text-muted-foreground/75">暂无通知</div>
          ) : (
            <div className="space-y-0.5">
              {unreadInbox.slice(0, 5).map((ev) => (
                <div key={ev.eventKey} className="group flex items-center">
                  <button
                    type="button"
                    onClick={() => onOpenTicket(ev.ticket)}
                    className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] text-foreground/85 hover:bg-sidebar-accent/60"
                  >
                    <StatusIcon status={ev.ticket.status} className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{ev.ticket.title}</span>
                    <span
                      className={`shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-[10px] font-medium group-hover:hidden ${ev.badgeClass}`}
                    >
                      {ev.label}
                    </span>
                    <span
                      role="button"
                      tabIndex={0}
                      title="标为已读并归档"
                      aria-label={`标为已读「${ev.ticket.title}」`}
                      onClick={(e) => {
                        e.stopPropagation();
                        markRead(ev.eventKey);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.stopPropagation();
                          markRead(ev.eventKey);
                        }
                      }}
                      className="hidden size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground group-hover:inline-flex"
                    >
                      <Check className="size-3" />
                    </span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Views Section */}
        <section className="space-y-1">
          <div className="flex items-center justify-between px-1.5 text-[11px] font-medium text-muted-foreground">
            <button
              type="button"
              onClick={() => toggleCollapsed("section:views")}
              aria-expanded={!isCollapsed("section:views")}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-sidebar-accent hover:text-foreground"
            >
              {isCollapsed("section:views") ? (
                <ChevronRight className="size-3 shrink-0" />
              ) : (
                <ChevronDown className="size-3 shrink-0" />
              )}
              <span>视图</span>
            </button>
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

          {!isCollapsed("section:views") ? (
            <div className="space-y-0.5">
              <div>
                <button
                  type="button"
                  onClick={() => handleRowClick({ kind: "builtin", id: "all" }, "node:all", false)}
                  className={navBtnClass(isSelected({ kind: "builtin", id: "all" }))}
                >
                  <ClipboardCheck className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">全部任务</span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {tickets.length}
                  </span>
                  {renderNodeChevron("node:all", "全部任务", false)}
                </button>
                {!isCollapsed("node:all", false) ? renderNestedTickets(allActivePreview, true) : null}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => handleRowClick({ kind: "builtin", id: "active" }, "node:active", true)}
                  className={navBtnClass(isSelected({ kind: "builtin", id: "active" }))}
                >
                  <UserCircle className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">我的工作</span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {activeTickets.length}
                  </span>
                  {renderNodeChevron("node:active", "我的工作", true)}
                </button>
                {!isCollapsed("node:active", true)
                  ? renderNestedTickets(activeTickets.slice(0, 5), true)
                  : null}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => handleRowClick({ kind: "builtin", id: "running" }, "node:running", true)}
                  className={navBtnClass(isSelected({ kind: "builtin", id: "running" }))}
                >
                  <BotIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">运行中</span>
                  {runningTickets.length > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--mc-brand)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[var(--mc-brand)]">
                      <span className="size-1.5 animate-pulse rounded-full bg-[var(--mc-brand)]" />
                      {runningTickets.length}
                    </span>
                  ) : (
                    <span className="text-[11px] tabular-nums text-muted-foreground">0</span>
                  )}
                  {renderNodeChevron("node:running", "运行中", true)}
                </button>
                {!isCollapsed("node:running", true)
                  ? renderNestedTickets(runningTickets.slice(0, 5), true)
                  : null}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => handleRowClick({ kind: "builtin", id: "backlog" }, "node:backlog", true)}
                  className={navBtnClass(isSelected({ kind: "builtin", id: "backlog" }))}
                >
                  <CircleDashed className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">待规划</span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {backlogTickets.length}
                  </span>
                  {renderNodeChevron("node:backlog", "待规划", true)}
                </button>
                {!isCollapsed("node:backlog", true)
                  ? renderNestedTickets(backlogTickets.slice(0, 5), true)
                  : null}
              </div>

              {savedViews.map((view) => {
                const viewKey = `node:saved:${view.id}`;
                const viewMatches = filterAndSortTickets(
                  tickets,
                  {
                    search: "",
                    statuses: view.statuses,
                    priorities: view.priorities,
                    assigneeIds: view.assigneeIds,
                    labels: view.labels,
                    projectIds: view.projectIds ?? [],
                    customProperties: view.customProperties ?? {},
                    runningOnly: view.runningOnly,
                  },
                  { showSubIssues: true, sortBy: "updated_at", sortDir: "asc" },
                );
                return (
                  <div key={view.id}>
                    <div className="group flex items-center">
                      <button
                        type="button"
                        onClick={() => handleRowClick({ kind: "saved", id: view.id }, viewKey, true)}
                        className={navBtnClass(isSelected({ kind: "saved", id: view.id }))}
                      >
                        <Bookmark className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{view.name}</span>
                        <span className="text-[11px] tabular-nums text-muted-foreground group-hover:hidden">
                          {viewMatches.length}
                        </span>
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
                        {renderNodeChevron(viewKey, `视图「${view.name}」`, true)}
                      </button>
                    </div>
                    {!isCollapsed(viewKey, true)
                      ? renderNestedTickets(viewMatches.slice(0, 5), true)
                      : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>

        {/* Projects Section */}
        <section className="space-y-1">
          <div className="flex items-center justify-between px-1.5 text-[11px] font-medium text-muted-foreground">
            <button
              type="button"
              onClick={() => toggleCollapsed("section:projects")}
              aria-expanded={!isCollapsed("section:projects")}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-sidebar-accent hover:text-foreground"
            >
              {isCollapsed("section:projects") ? (
                <ChevronRight className="size-3 shrink-0" />
              ) : (
                <ChevronDown className="size-3 shrink-0" />
              )}
              <span>项目</span>
            </button>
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
                  cwd: "",
                  repoUrl: "",
                })
              }
              className="inline-flex size-5 items-center justify-center rounded hover:bg-sidebar-accent hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </button>
          </div>

          {!isCollapsed("section:projects") ? (
            <div className="space-y-0.5">
              <div>
                <button
                  type="button"
                  onClick={() =>
                    handleRowClick({ kind: "project", id: "__none__" }, "node:project:__none__", false)
                  }
                  className={navBtnClass(isSelected({ kind: "project", id: "__none__" }))}
                >
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">无项目</span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {noProjectTickets.length}
                  </span>
                  {renderNodeChevron("node:project:__none__", "无项目任务", false)}
                </button>
                {!isCollapsed("node:project:__none__", false)
                  ? renderNestedTickets(noProjectActivePreview, true)
                  : null}
              </div>

              {projects.map((project) => {
                const projectTickets = tickets.filter((t) => t.projectId === project.id);
                const count = projectTickets.length;
                const preview = sortActiveThenRecent(projectTickets).slice(0, 6);
                const nodeKey = `node:project:${project.id}`;
                return (
                  <div key={project.id}>
                    <div className="group flex items-center">
                      <button
                        type="button"
                        title={
                          project.cwd || project.repoUrl
                            ? `${project.name}\n${project.cwd ? `目录: ${project.cwd}` : ""}${project.cwd && project.repoUrl ? "\n" : ""}${project.repoUrl ? `仓库: ${project.repoUrl}` : ""}`
                            : project.name
                        }
                        onClick={() => handleRowClick({ kind: "project", id: project.id }, nodeKey, true)}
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
                                cwd: project.cwd ?? "",
                                repoUrl: project.repoUrl ?? "",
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
                              setDeletingProject(project);
                            }}
                            className="inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          >
                            <Trash2 className="size-3" />
                          </span>
                        </span>
                        {renderNodeChevron(nodeKey, `「${project.name}」任务`, true)}
                      </button>
                    </div>
                    {!isCollapsed(nodeKey, true) ? renderNestedTickets(preview, true) : null}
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
                    cwd: "",
                    repoUrl: "",
                  })
                }
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground"
              >
                <Plus className="size-3.5 shrink-0" />
                <span>新建项目</span>
              </button>
            </div>
          ) : null}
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
                <label className="block text-[12px] font-medium">工作目录（cwd，可选）</label>
                <Input
                  value={projectEditor.cwd}
                  onChange={(e) =>
                    setProjectEditor((p) => (p ? { ...p, cwd: e.target.value } : null))
                  }
                  placeholder="例如：/Users/you/repo 或 /workspace/app"
                  className="font-mono text-[12px]"
                />
                <p className="text-[11px] text-muted-foreground">
                  项目下工单将优先在此目录执行，并按工单号自动隔离 Git Worktree；留空时回退到 Bot 默认目录。
                </p>
              </div>
              <div className="space-y-1.5">
                <label className="block text-[12px] font-medium">Git 仓库地址（可选）</label>
                <Input
                  value={projectEditor.repoUrl}
                  onChange={(e) =>
                    setProjectEditor((p) => (p ? { ...p, repoUrl: e.target.value } : null))
                  }
                  placeholder="例如：https://github.com/org/repo.git"
                  className="font-mono text-[12px]"
                />
                <p className="text-[11px] text-muted-foreground">
                  云沙箱将自动克隆到 /workspace/项目名；本机目标目录为空时也会自动克隆。
                </p>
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
      {/* Delete Project Confirmation Dialog */}
      <AlertDialog
        open={deletingProject !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingProject(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              确认删除项目「{deletingProject?.name ?? ""}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              {(() => {
                const count = deletingProject
                  ? tickets.filter((t) => t.projectId === deletingProject.id).length
                  : 0;
                return count > 0
                  ? `该项目下当前有 ${count} 张工单。删除项目后，这些工单会自动移回「无项目」，不会删除工单本身。`
                  : "该项目下当前没有关联工单，删除后将从侧栏移除。";
              })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={() => {
                const target = deletingProject;
                setDeletingProject(null);
                if (target) void deleteProject(target);
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
