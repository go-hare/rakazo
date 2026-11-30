import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type {
  BoardQuickAction,
  Bot,
  MessageBlock,
  Ticket,
  TicketComment,
  TicketCommentTriggerMode,
  TicketPriority,
  TicketRun,
  TicketStatus,
  TicketThreadMessage,
} from "@rakazo/contracts";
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
  ArrowLeft,
  AtSign,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  Link2,
  Maximize2,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  PanelLeftOpen,
  PanelRight,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Square,
  Trash2,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CloudScreenDialog } from "../../../components/computers/CloudScreenDialog";
import { AskCard } from "../../../components/messages/AskCard";
import { ToolSteps } from "../../../components/messages/ToolActivityDisclosure";
import {
  getCachedDaemonMachines,
  refreshDaemonMachinesCache,
  subscribeDaemonMachines,
} from "../../../lib/daemon-machines";
import { formatRelativeTime } from "../../../lib/locale/relative-time";
import { useSpaceQueries } from "../../../lib/query/query";
import { rpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import {
  AgentWorkingIndicator,
  AssigneePicker,
  CompactSelect,
  DueDatePicker,
  LabelCatalogPicker,
  ParentTicketPicker,
  PermissionModePicker,
  PriorityPicker,
  ProgressRing,
  StatusIcon,
  StatusPicker,
  TicketBotAvatar,
} from "./board-icons";
import type { TicketPatch } from "./BoardViews";
import { useBoardWorkflow } from "./workflow-context";

function formatElapsed(isoStart: string | null | undefined, nowMs: number): string {
  if (!isoStart) return "";
  const ms = Math.max(0, nowMs - new Date(isoStart).getTime());
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m ${secs % 60}s`;
}

function RunStatusBadge({ status }: { status: string }) {
  if (status === "running") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--mc-brand)]">
        <span className="size-1.5 animate-pulse rounded-full bg-[var(--mc-brand)]" />
        运行中
      </span>
    );
  }
  if (status === "queued") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
        <Clock className="size-3" />
        排队中
      </span>
    );
  }
  if (status === "completed") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="size-3" />
        已完成
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-destructive">
      <XCircle className="size-3" />
      {status === "cancelled" ? "已停止" : "失败"}
    </span>
  );
}

type TimelineItem =
  | { kind: "comment"; id: string; createdAt: string; comment: TicketComment }
  | { kind: "message"; id: string; createdAt: string; message: TicketThreadMessage };

export function TicketDetailView({
  ticket,
  allTickets,
  bots,
  mode,
  onBack,
  onOpenTicket,
  onExpandFull,
  onUpdateTicket,
  onDeleteTicket,
  onCreateSubIssue,
  onExpandSidebar,
}: {
  ticket: Ticket;
  allTickets: Ticket[];
  bots: Bot[];
  mode: "page" | "peek";
  onBack: () => void;
  onOpenTicket: (target: Ticket) => void;
  onExpandFull?: () => void;
  onUpdateTicket: (patch: TicketPatch) => void;
  onDeleteTicket: (id: string) => void;
  onCreateSubIssue: (payload: { title: string; parentTicketId: string; assigneeBotId: string | null }) => Promise<void>;
  onExpandSidebar?: () => void;
}) {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [sidebarOpen, setSidebarOpen] = useState(
    () => mode === "page" && (typeof window === "undefined" || window.innerWidth >= 1180),
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [cloudScreenOpen, setCloudScreenOpen] = useState(false);
  const [daemonSnap, setDaemonSnap] = useState(() => getCachedDaemonMachines());

  useEffect(() => {
    const unsub = subscribeDaemonMachines(() => {
      setDaemonSnap(getCachedDaemonMachines());
    });
    if (ticket.assigneeBotId && !getCachedDaemonMachines()) {
      void refreshDaemonMachinesCache();
    }
    return unsub;
  }, [ticket.assigneeBotId]);

  const assigneeGuiMachine = useMemo(() => {
    if (!ticket.assigneeBotId || !daemonSnap) return null;
    const pin = daemonSnap.pins[ticket.assigneeBotId];
    if (!pin?.machineId) return null;
    const machine = daemonSnap.machines.find((m) => m.id === pin.machineId);
    if (!machine || machine.kind !== "cloud" || !machine.guiEnabled || !machine.online || !machine.guiUrl) {
      return null;
    }
    return { name: machine.name, guiUrl: machine.guiUrl };
  }, [daemonSnap, ticket.assigneeBotId]);

  // Editable title & description
  const [titleDraft, setTitleDraft] = useState(ticket.title);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(ticket.description ?? "");

  // Sub-issues
  const [subsOpen, setSubsOpen] = useState(true);
  const [addingSub, setAddingSub] = useState(false);
  const [subTitle, setSubTitle] = useState("");
  const [subSaving, setSubSaving] = useState(false);

  // Comment composer
  const [commentBody, setCommentBody] = useState("");
  const [triggerMode, setTriggerMode] = useState<TicketCommentTriggerMode>("auto");
  const [commenting, setCommenting] = useState(false);
  const [runningAction, setRunningAction] = useState(false);
  const [cleaningWorktree, setCleaningWorktree] = useState(false);
  const [confirmCleanupWorktree, setConfirmCleanupWorktree] = useState(false);
  const [mergingWorktree, setMergingWorktree] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffStatus, setDiffStatus] = useState("");
  const [diffText, setDiffText] = useState("");
  const [diffError, setDiffError] = useState<string | null>(null);

  // Elapsed clock for active runs
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isActive = Boolean(ticket.activeRun);

  useEffect(() => {
    setTitleDraft(ticket.title);
  }, [ticket.id, ticket.title]);

  useEffect(() => {
    if (!editingDesc) setDescDraft(ticket.description ?? "");
  }, [ticket.id, ticket.description, editingDesc]);

  useEffect(() => {
    if (!isActive) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isActive]);

  // Queries for comments, runs, and dedicated ticket thread messages.
  // BoardPage's SSE subscription invalidates these immediately on every board event;
  // an 8s interval stays only as a lightweight safety net during active runs.
  const commentsQuery = useQuery({
    ...queries.tickets.comments.queryOptions({ input: { ticketId: ticket.id } }),
    refetchInterval: isActive ? 8000 : false,
  });

  const runsQuery = useQuery({
    ...queries.tickets.runs.queryOptions({ input: { ticketId: ticket.id } }),
    refetchInterval: isActive ? 8000 : false,
  });

  const threadMessagesQuery = useQuery({
    ...queries.tickets.threadMessages.queryOptions({ input: { ticketId: ticket.id } }),
    refetchInterval: isActive ? 8000 : false,
  });

  const comments = commentsQuery.data ?? [];
  const runs = runsQuery.data ?? [];
  const threadMessages = threadMessagesQuery.data ?? [];

  const assigneeBot = bots.find((b) => b.id === ticket.assigneeBotId);
  const parentTicket = ticket.parentTicketId
    ? allTickets.find((t) => t.id === ticket.parentTicketId)
    : undefined;
  const subIssues = useMemo(
    () => allTickets.filter((t) => t.parentTicketId === ticket.id),
    [allTickets, ticket.id],
  );
  const { isCompleted, properties, quickActions, projects, handlerBotId, columnKeys } =
    useBoardWorkflow();
  const subDoneCount = subIssues.filter((t) => isCompleted(t.status)).length;

  const handleQuickAction = async (action: BoardQuickAction) => {
    const prompt = action.prompt
      .replaceAll("{{ref}}", ticket.ref)
      .replaceAll("{{title}}", ticket.title);
    setRunningAction(true);
    try {
      const targetBotId = action.targetBotId ?? ticket.assigneeBotId;
      const canSetStatus = Boolean(
        action.setStatus &&
          action.setStatus !== ticket.status &&
          columnKeys.includes(action.setStatus),
      );
      const nextStepHandlerId =
        canSetStatus && action.setStatus ? handlerBotId(action.setStatus) : null;

      // Record the quick-action prompt in the ticket timeline first without waking yet.
      await rpc.tickets.comment({ ticketId: ticket.id, body: prompt, triggerMode: "skip" });

      // Apply status transition if configured (may trigger workflow handoff to nextStepHandlerId).
      if (canSetStatus && action.setStatus) {
        await rpc.tickets.update({ id: ticket.id, status: action.setStatus });
      }

      // Wake target Bot unless the status transition already handed off to that same Bot.
      const alreadyWokenByHandoff = Boolean(
        nextStepHandlerId && (!action.targetBotId || action.targetBotId === nextStepHandlerId),
      );
      if (targetBotId && !alreadyWokenByHandoff) {
        await rpc.tickets.run({ id: ticket.id, botId: targetBotId, prompt });
      }
      toast.success(`已触发快捷操作「${action.name}」`);
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setRunningAction(false);
    }
  };

  const timeline = useMemo<TimelineItem[]>(() => {
    const items: TimelineItem[] = [
      ...comments.map((comment) => ({
        kind: "comment" as const,
        id: `c-${comment.id}`,
        createdAt: comment.createdAt,
        comment,
      })),
      ...threadMessages
        .filter((m) => m.role === "bot" && m.blocks.length > 0)
        .map((message) => ({
          kind: "message" as const,
          id: `m-${message.id}`,
          createdAt: message.createdAt,
          message,
        })),
    ];
    return items.sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  }, [comments, threadMessages]);

  const refreshDetail = () => {
    void queryClient.invalidateQueries({
      queryKey: queries.tickets.comments.queryKey({ input: { ticketId: ticket.id } }),
    });
    void queryClient.invalidateQueries({
      queryKey: queries.tickets.runs.queryKey({ input: { ticketId: ticket.id } }),
    });
    void queryClient.invalidateQueries({
      queryKey: queries.tickets.threadMessages.queryKey({ input: { ticketId: ticket.id } }),
    });
    void queryClient.invalidateQueries({
      queryKey: queries.tickets.list.queryKey({ input: {} }),
    });
  };

  const handleRunTicket = async () => {
    if (!ticket.assigneeBotId) {
      toast.error("请先指派一个负责 Bot");
      return;
    }
    setRunningAction(true);
    try {
      await rpc.tickets.run({ id: ticket.id });
      toast.success(`已唤醒 ${assigneeBot?.name ?? "Agent"} 执行 ${ticket.ref}`);
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setRunningAction(false);
    }
  };

  const handleStopTicket = async () => {
    setRunningAction(true);
    try {
      await rpc.tickets.stop({ id: ticket.id });
      toast.success("已停止当前任务");
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setRunningAction(false);
    }
  };

  const handleSendComment = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const body = commentBody.trim();
    if (!body || commenting) return;
    setCommenting(true);
    try {
      await rpc.tickets.comment({
        ticketId: ticket.id,
        body,
        triggerMode,
      });
      setCommentBody("");
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setCommenting(false);
    }
  };

  const handleAddSubIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = subTitle.trim();
    if (!clean || subSaving) return;
    setSubSaving(true);
    try {
      await onCreateSubIssue({
        title: clean,
        parentTicketId: ticket.id,
        assigneeBotId: ticket.assigneeBotId,
      });
      setSubTitle("");
      setAddingSub(false);
    } finally {
      setSubSaving(false);
    }
  };

  const handleAnswerAsk = async (
    message: TicketThreadMessage,
    answer: string,
    dismiss = false,
  ) => {
    if (!message.runId) return;
    try {
      await rpc.tickets.answer({
        ticketId: ticket.id,
        runId: message.runId,
        messageId: message.id,
        answer,
        ...(dismiss ? { dismiss: true } : {}),
      });
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    }
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text);
    toast.success(`已复制${label}`);
  };

  const worktreeChangedFiles =
    typeof ticket.customProperties?._worktreeChangedFiles === "number"
      ? ticket.customProperties._worktreeChangedFiles
      : 0;

  const handleOpenWorktreeDiff = async () => {
    setDiffOpen(true);
    setDiffLoading(true);
    setDiffError(null);
    try {
      const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.id)}/worktree/diff`, {
        credentials: "include",
      });
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        status?: string;
        diff?: string;
        error?: string;
      };
      if (!response.ok || !data.ok) {
        throw new Error(data.error || "获取 Worktree Diff 失败");
      }
      setDiffStatus(data.status ?? "");
      setDiffText(data.diff ?? "");
    } catch (err) {
      setDiffError(errorText(err));
    } finally {
      setDiffLoading(false);
    }
  };

  const handleMergeWorktree = async () => {
    setMergingWorktree(true);
    try {
      const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.id)}/worktree/merge`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cleanupAfterMerge: true }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        targetBranch?: string;
        commitSha?: string;
        cleanedUp?: boolean;
        error?: string;
      };
      if (!response.ok || !data.ok) {
        throw new Error(data.error || "合并 Worktree 分支失败");
      }
      toast.success(
        `已合并到 ${data.targetBranch || "主分支"}${data.commitSha ? ` (${data.commitSha})` : ""}${data.cleanedUp ? " 并清理 Worktree" : ""}`,
      );
      setDiffOpen(false);
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setMergingWorktree(false);
    }
  };

  const handleCleanupWorktree = async () => {
    setCleaningWorktree(true);
    try {
      const response = await fetch(`/api/tickets/${encodeURIComponent(ticket.id)}/worktree/cleanup`, {
        method: "POST",
        credentials: "include",
      });
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        dispatched?: boolean;
        error?: string;
      };
      if (!response.ok) {
        throw new Error(data.error || "清理 Worktree 失败");
      }
      toast.success(
        data.dispatched
          ? "已通知 Daemon 清理隔离 Worktree 与分支"
          : "已清除工单 Worktree 记录（Daemon 离线时需手动清理本地目录）",
      );
      refreshDetail();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setCleaningWorktree(false);
    }
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground">
      {/* Top Breadcrumb Header (Multica style h-12) */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-4">
        <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
          {mode === "page" && onExpandSidebar ? (
            <button
              type="button"
              title="展开工作侧栏"
              aria-label="展开工作侧栏"
              onClick={onExpandSidebar}
              className="hidden size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground md:inline-flex"
            >
              <PanelLeftOpen className="size-4" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {mode === "page" ? <ArrowLeft className="size-3.5" /> : <X className="size-3.5" />}
            {mode === "page" ? <span>看板</span> : null}
          </button>
          {parentTicket ? (
            <>
              <span className="text-muted-foreground/50">/</span>
              <button
                type="button"
                onClick={() => onOpenTicket(parentTicket)}
                className="truncate text-muted-foreground hover:text-foreground"
              >
                {parentTicket.ref}
              </button>
            </>
          ) : null}
          <span className="text-muted-foreground/50">/</span>
          <span className="font-medium text-foreground">{ticket.ref}</span>
          {typeof ticket.customProperties?._worktreeBranch === "string" &&
          ticket.customProperties._worktreeBranch ? (
            <div className="ml-1 inline-flex items-center gap-1">
              <button
                type="button"
                data-testid="ticket-worktree-branch"
                onClick={() =>
                  copyText(String(ticket.customProperties?._worktreeBranch ?? ""), "Git 分支名")
                }
                title={
                  typeof ticket.customProperties?._worktreePath === "string"
                    ? `Worktree: ${ticket.customProperties._worktreePath}（点击复制分支名）`
                    : "点击复制 Issue 隔离分支名"
                }
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <GitBranch className="size-3" />
                <span>{ticket.customProperties._worktreeBranch}</span>
              </button>
              <button
                type="button"
                data-testid="ticket-worktree-diff"
                disabled={isActive}
                onClick={() => void handleOpenWorktreeDiff()}
                title={
                  typeof ticket.customProperties?._worktreeSummary === "string" &&
                  ticket.customProperties._worktreeSummary
                    ? `${ticket.customProperties._worktreeSummary}\n（点击查看完整 Diff）`
                    : "查看此 Worktree 的 Git 状态与 Diff"
                }
                className={
                  worktreeChangedFiles > 0
                    ? "inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10.5px] text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
                    : "inline-flex items-center gap-0.5 rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                }
              >
                <FileDiff className="size-3" />
                <span>{worktreeChangedFiles > 0 ? `${worktreeChangedFiles} 变更` : "Diff"}</span>
              </button>
              <button
                type="button"
                data-testid="ticket-worktree-merge"
                disabled={isActive || mergingWorktree || cleaningWorktree}
                onClick={() => void handleMergeWorktree()}
                title="自动提交 Worktree 改动并合并回主分支，完成后清理分支"
                className="inline-flex items-center gap-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-700 hover:bg-sky-500/20 disabled:opacity-50 dark:text-sky-300"
              >
                <GitMerge className="size-3" />
                <span>{mergingWorktree ? "合并中..." : "合并"}</span>
              </button>
              <button
                type="button"
                data-testid="ticket-worktree-cleanup"
                disabled={isActive || cleaningWorktree || mergingWorktree}
                onClick={() => {
                  if (worktreeChangedFiles > 0) {
                    setConfirmCleanupWorktree(true);
                  } else {
                    void handleCleanupWorktree();
                  }
                }}
                title="清理此工单的隔离 Git Worktree 目录与本地分支"
                className="inline-flex items-center gap-0.5 rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <Trash2 className="size-3" />
                <span>{cleaningWorktree ? "清理中..." : "清理"}</span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <AgentWorkingIndicator run={ticket.activeRun} bot={assigneeBot} />

          {assigneeBot ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-[12px]"
              data-testid="ticket-open-bot-chat"
              onClick={() => void navigate(`/app/${assigneeBot.id}`)}
              title={`打开 ${assigneeBot.name} 对话`}
            >
              <MessageSquare className="size-3.5" />
              <span>对话</span>
            </Button>
          ) : null}

          {assigneeGuiMachine ? (
            <Button
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-[12px]"
              data-testid="ticket-open-cloud-gui"
              onClick={() => setCloudScreenOpen(true)}
              title={`查看 ${assigneeGuiMachine.name} 远程桌面`}
            >
              <Monitor className="size-3.5 text-sky-500" />
              <span>云电脑</span>
            </Button>
          ) : null}

          {isActive ? (
            <Button
              size="sm"
              variant="destructive"
              className="h-7 gap-1 px-2 text-[12px]"
              disabled={runningAction}
              onClick={handleStopTicket}
            >
              <Square className="size-3 fill-current" />
              <span>停止</span>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              className="h-7 gap-1 px-2.5 text-[12px]"
              disabled={runningAction || !ticket.assigneeBotId}
              onClick={handleRunTicket}
              title={ticket.assigneeBotId ? "立即唤醒负责 Bot 执行此工单" : "请先分配负责人"}
            >
              <Play className="size-3 fill-current" />
              <span>执行</span>
            </Button>
          )}

          {mode === "peek" && onExpandFull ? (
            <button
              type="button"
              title="打开完整页面"
              onClick={onExpandFull}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Maximize2 className="size-3.5" />
            </button>
          ) : null}

          <Popover>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  title="更多操作"
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                />
              }
            >
              <MoreHorizontal className="size-4" />
            </PopoverTrigger>
            <PopoverContent align="end" className="w-44 p-1">
              <button
                type="button"
                onClick={() => copyText(ticket.ref, "工单编号")}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted"
              >
                <Copy className="size-3.5 text-muted-foreground" />
                <span>复制编号 ({ticket.ref})</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  copyText(`${window.location.origin}/app/board/${ticket.ref}`, "链接")
                }
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted"
              >
                <Link2 className="size-3.5 text-muted-foreground" />
                <span>复制链接</span>
              </button>
              <div className="my-1 border-t" />
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="size-3.5" />
                <span>删除工单</span>
              </button>
            </PopoverContent>
          </Popover>

          {mode === "page" ? (
            <button
              type="button"
              title={sidebarOpen ? "收起属性栏" : "展开属性栏"}
              onClick={() => setSidebarOpen((v) => !v)}
              className={`inline-flex size-7 items-center justify-center rounded-md hover:bg-muted ${
                sidebarOpen ? "text-foreground" : "text-muted-foreground"
              }`}
            >
              <PanelRight className="size-4" />
            </button>
          ) : null}
        </div>
      </header>

      {/* Main 2-column body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Reading & Activity Column */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="rk-scroll relative min-h-0 flex-1 overflow-y-auto">
            <div
              className={`mx-auto w-full ${
                mode === "page" ? "max-w-4xl px-8 py-6" : "px-5 py-4"
              } space-y-6`}
            >
              {/* Parent link */}
              {parentTicket ? (
                <button
                  type="button"
                  onClick={() => onOpenTicket(parentTicket)}
                  className="inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-1 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <StatusIcon status={parentTicket.status} className="size-3" />
                  <span>子工单，隶属于</span>
                  <span className="font-medium text-foreground">
                    {parentTicket.ref} {parentTicket.title}
                  </span>
                </button>
              ) : null}

              {/* Editable Title */}
              <div>
                <input
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => {
                    const clean = titleDraft.trim();
                    if (clean && clean !== ticket.title) {
                      onUpdateTicket({ id: ticket.id, title: clean });
                    } else {
                      setTitleDraft(ticket.title);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                  }}
                  className={`w-full bg-transparent font-semibold tracking-tight text-foreground outline-none ${
                    mode === "page" ? "text-[24px] leading-8" : "text-[19px] leading-7"
                  }`}
                />

                {/* Compact Property Pills Row in Peek mode or when Sidebar collapsed */}
                {mode === "peek" || !sidebarOpen ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <StatusPicker
                      value={ticket.status}
                      bots={bots}
                      onChange={(status) => onUpdateTicket({ id: ticket.id, status })}
                      className="border border-border/70 bg-muted/30"
                    />
                    <PriorityPicker
                      value={ticket.priority}
                      showLabel
                      onChange={(priority) => onUpdateTicket({ id: ticket.id, priority })}
                      className="border border-border/70 bg-muted/30 px-2"
                    />
                    <AssigneePicker
                      value={ticket.assigneeBotId}
                      bots={bots}
                      onChange={(assigneeBotId) =>
                        onUpdateTicket({ id: ticket.id, assigneeBotId })
                      }
                      className="border border-border/70 bg-muted/30 px-2 py-1"
                    />
                    <DueDatePicker
                      value={ticket.dueDate}
                      status={ticket.status}
                      onChange={(dueDate) => onUpdateTicket({ id: ticket.id, dueDate })}
                    />
                    <PermissionModePicker
                      value={ticket.permissionMode}
                      onChange={(permissionMode) =>
                        onUpdateTicket({ id: ticket.id, permissionMode })
                      }
                      className="border-border/70 bg-muted/30"
                    />
                  </div>
                ) : null}
              </div>

              {/* Description (Markdown view / click to edit) */}
              <div>
                {editingDesc ? (
                  <div className="space-y-2">
                    <Textarea
                      autoFocus
                      value={descDraft}
                      onChange={(e) => setDescDraft(e.target.value)}
                      rows={6}
                      placeholder="输入工单描述（支持 Markdown）..."
                      className="text-[14px]"
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          onUpdateTicket({
                            id: ticket.id,
                            description: descDraft.trim() || null,
                          } as TicketPatch & { description?: string | null });
                          setEditingDesc(false);
                        }}
                      >
                        保存描述
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setDescDraft(ticket.description ?? "");
                          setEditingDesc(false);
                        }}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setEditingDesc(true)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") setEditingDesc(true);
                    }}
                    className="min-h-[56px] cursor-text rounded-lg border border-transparent px-2 py-1.5 text-[14px] leading-relaxed transition-colors hover:border-border/70 hover:bg-muted/20"
                  >
                    {ticket.description?.trim() ? (
                      <ChatMarkdown>{ticket.description}</ChatMarkdown>
                    ) : (
                      <span className="text-muted-foreground/70">点击添加描述...</span>
                    )}
                  </div>
                )}
              </div>

              {/* Sub-issues Section */}
              <div className="rounded-lg border bg-muted/10">
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => setSubsOpen((v) => !v)}
                    className="flex shrink-0 items-center gap-2 whitespace-nowrap text-[13px] font-semibold"
                  >
                    {subsOpen ? (
                      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span>子工单</span>
                    {subIssues.length > 0 ? (
                      <span className="inline-flex items-center gap-1 text-[12px] font-normal tabular-nums text-muted-foreground">
                        <ProgressRing done={subDoneCount} total={subIssues.length} />
                        {subDoneCount}/{subIssues.length}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSubsOpen(true);
                      setAddingSub(true);
                    }}
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Plus className="size-3.5 shrink-0" />
                    <span>添加子工单</span>
                  </button>
                </div>

                {subsOpen ? (
                  <div className="divide-y border-t">
                    {subIssues.map((sub) => {
                      const subBot = bots.find((b) => b.id === sub.assigneeBotId);
                      return (
                        <div
                          key={sub.id}
                          onClick={() => onOpenTicket(sub)}
                          className="flex cursor-pointer items-center gap-2 px-3 py-2 text-[13px] hover:bg-muted/40"
                        >
                          <PriorityPicker
                            value={sub.priority}
                            onChange={(priority) => onUpdateTicket({ id: sub.id, priority })}
                          />
                          <StatusPicker
                            value={sub.status}
                            showLabel={false}
                            onChange={(status) => onUpdateTicket({ id: sub.id, status })}
                          />
                          <span className="shrink-0 text-[12px] text-muted-foreground">
                            {sub.ref}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium">{sub.title}</span>
                          <AgentWorkingIndicator run={sub.activeRun} bot={subBot} compact />
                          <AssigneePicker
                            value={sub.assigneeBotId}
                            bots={bots}
                            showName={false}
                            onChange={(assigneeBotId) =>
                              onUpdateTicket({ id: sub.id, assigneeBotId })
                            }
                          />
                        </div>
                      );
                    })}

                    {addingSub ? (
                      <form
                        onSubmit={handleAddSubIssue}
                        className="flex items-center gap-2 bg-background p-2.5"
                      >
                        <Input
                          autoFocus
                          value={subTitle}
                          onChange={(e) => setSubTitle(e.target.value)}
                          placeholder="输入子工单标题后回车创建..."
                          className="h-8 flex-1 text-[13px]"
                        />
                        <Button size="sm" type="submit" disabled={!subTitle.trim() || subSaving}>
                          创建
                        </Button>
                        <Button
                          size="sm"
                          type="button"
                          variant="ghost"
                          onClick={() => {
                            setAddingSub(false);
                            setSubTitle("");
                          }}
                        >
                          取消
                        </Button>
                      </form>
                    ) : subIssues.length === 0 ? (
                      <div className="px-3 py-2.5 text-[12px] text-muted-foreground">
                        暂无子工单，可拆解任务交给多个 Bot 并行推进。
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Activity & Live Execution Timeline */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[15px] font-semibold">活动与执行流</h2>
                  <button
                    type="button"
                    onClick={refreshDetail}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <RefreshCw className="size-3" />
                    <span>刷新</span>
                  </button>
                </div>

                {timeline.length === 0 && !ticket.activeRun ? (
                  <div className="rounded-lg border border-dashed px-4 py-6 text-center text-[13px] text-muted-foreground">
                    暂无评论或执行记录。发送一条评论或点击右上角「执行」即可唤醒负责 Bot。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {timeline.map((entry) => {
                      if (entry.kind === "comment") {
                        const c = entry.comment;
                        const cBot = c.authorBotId
                          ? bots.find((b) => b.id === c.authorBotId)
                          : undefined;
                        return (
                          <div
                            key={entry.id}
                            className="rounded-lg border bg-background p-3.5"
                            style={{ boxShadow: "var(--mc-surface-shadow)" }}
                          >
                            <div className="mb-2 flex items-center justify-between gap-2 text-[12px]">
                              <div className="flex min-w-0 items-center gap-2">
                                {cBot ? (
                                  <TicketBotAvatar bot={cBot} size={20} />
                                ) : (
                                  <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                                    {(c.authorName ?? "U").slice(0, 1).toUpperCase()}
                                  </span>
                                )}
                                <span className="truncate font-medium text-foreground">
                                  {c.authorName ?? (cBot ? cBot.name : "成员")}
                                </span>
                                {cBot ? (
                                  <span className="shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                    Bot 评论
                                  </span>
                                ) : null}
                              </div>
                              <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                                {formatRelativeTime(c.createdAt)}
                              </span>
                            </div>
                            <div className="text-[13.5px] leading-relaxed">
                              <ChatMarkdown>{c.body}</ChatMarkdown>
                            </div>
                          </div>
                        );
                      }

                      // Live or completed Agent Execution Message from the dedicated ticket thread
                      const m = entry.message;
                      const mBot = m.authorBotId
                        ? bots.find((b) => b.id === m.authorBotId)
                        : undefined;
                      const isLiveMsg = m.id.startsWith("live-");
                      return (
                        <div
                          key={entry.id}
                          className={`rounded-lg border p-3.5 ${
                            isLiveMsg
                              ? "border-[var(--mc-brand)]/35 bg-[color-mix(in_oklab,var(--mc-brand)_4%,var(--background))]"
                              : "bg-muted/25"
                          }`}
                        >
                          <div className="mb-2 flex items-center justify-between gap-2 text-[12px]">
                            <div className="flex min-w-0 items-center gap-2">
                              <TicketBotAvatar bot={mBot} size={20} />
                              <span className="truncate font-medium text-foreground">
                                {m.authorName ?? mBot?.name ?? "Agent"}
                              </span>
                              <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--mc-brand)]/12 px-1.5 py-0.5 text-[10px] font-medium text-[var(--mc-brand)]">
                                {isLiveMsg ? "实时执行中" : "执行输出"}
                              </span>
                            </div>
                            <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                              {formatRelativeTime(m.createdAt)}
                            </span>
                          </div>

                          <div className="space-y-2.5 text-[13.5px]">
                            {m.blocks.map((block, idx) => {
                              if (block.kind === "steps") {
                                return (
                                  <div
                                    key={idx}
                                    className="rounded-md border bg-background/80 px-2.5 py-2"
                                  >
                                    <ToolSteps steps={block.steps} />
                                  </div>
                                );
                              }
                              if (block.kind === "ask") {
                                return (
                                  <AskCard
                                    key={idx}
                                    block={block}
                                    canAnswer={block.status !== "answered" && Boolean(m.runId)}
                                    canDismiss={block.status !== "answered" && Boolean(m.runId)}
                                    onAnswer={(ans) => handleAnswerAsk(m, ans)}
                                    onDismiss={() => handleAnswerAsk(m, "", true)}
                                  />
                                );
                              }
                              if (block.kind === "text") {
                                return (
                                  <ChatMarkdown key={idx} streaming={isLiveMsg}>
                                    {block.text}
                                  </ChatMarkdown>
                                );
                              }
                              return null;
                            })}
                          </div>
                        </div>
                      );
                    })}
                    {/* Live Active Run Banner at the bottom of the chronological timeline */}
                    {ticket.activeRun ? (
                      <div className="flex items-center justify-between rounded-lg border border-[var(--mc-brand)]/30 bg-[color-mix(in_oklab,var(--mc-brand)_7%,transparent)] px-3.5 py-2.5">
                        <div className="flex items-center gap-2.5">
                          <Spinner className="size-4 text-[var(--mc-brand)]" />
                          <TicketBotAvatar
                            bot={bots.find((b) => b.id === ticket.activeRun?.botId)}
                            size={20}
                          />
                          <div className="text-[13px]">
                            <span className="font-medium">
                              {bots.find((b) => b.id === ticket.activeRun?.botId)?.name ?? "Agent"}
                            </span>{" "}
                            <span className="mc-shimmer-text font-medium text-[var(--mc-brand)]">
                              {ticket.activeRun.status === "running"
                                ? "正在独立工单线程中执行..."
                                : "已加入执行队列..."}
                            </span>
                            <span className="ml-2 text-[12px] tabular-nums text-muted-foreground">
                              {formatElapsed(
                                ticket.activeRun.startedAt ?? ticket.activeRun.createdAt,
                                nowMs,
                              )}
                            </span>
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 text-[12px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={handleStopTicket}
                        >
                          <Square className="mr-1 size-3 fill-current" />
                          停止
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Sticky Bottom Multica Comment & Trigger Composer */}
          <form
            onSubmit={handleSendComment}
            className="shrink-0 border-t bg-background/95 px-4 py-3 backdrop-blur"
          >
            <div className={`mx-auto w-full ${mode === "page" ? "max-w-4xl" : ""}`}>
              {quickActions.length > 0 ? (
                <div className="mb-2 flex flex-wrap items-center gap-1.5">
                  {quickActions.map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      disabled={runningAction}
                      title={action.description || action.prompt}
                      onClick={() => void handleQuickAction(action)}
                      className="inline-flex h-6 items-center gap-1 rounded-full border border-border/80 bg-muted/40 px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      <Zap className="size-3 text-[var(--mc-brand)]" />
                      <span>{action.name}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="rounded-lg border bg-background p-2 focus-within:border-foreground/30">
                <Textarea
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void handleSendComment();
                    }
                  }}
                  placeholder={
                    assigneeBot
                      ? `给 ${assigneeBot.name} 留言或补充指令（支持 @其他Bot；前缀 /note 仅记录不触发）...`
                      : "添加评论（可用 @BotName 唤醒指定 Bot；⌘+Enter 发送）..."
                  }
                  rows={2}
                  className="min-h-[48px] resize-none border-0 p-1 text-[13px] shadow-none focus-visible:ring-0"
                />
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t pt-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {/* Quick @mention picker */}
                    <Popover>
                      <PopoverTrigger
                        render={
                          <button
                            type="button"
                            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                          />
                        }
                      >
                        <AtSign className="size-3" />
                        <span>提及 Bot</span>
                      </PopoverTrigger>
                      <PopoverContent align="start" side="top" className="w-44 p-1">
                        {bots.map((bot) => (
                          <button
                            key={bot.id}
                            type="button"
                            onClick={() =>
                              setCommentBody((prev) =>
                                prev ? `${prev} @${bot.name} ` : `@${bot.name} `,
                              )
                            }
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-[12px] hover:bg-muted"
                          >
                            <TicketBotAvatar bot={bot} size={16} />
                            <span className="truncate">{bot.name}</span>
                          </button>
                        ))}
                      </PopoverContent>
                    </Popover>

                    {/* Multica styled trigger mode popover pill */}
                    <CompactSelect<TicketCommentTriggerMode>
                      ariaLabel="评论触发方式"
                      side="top"
                      align="start"
                      value={triggerMode}
                      onChange={setTriggerMode}
                      className="h-6 rounded-full border-border/70 bg-muted/40 px-2 text-[11px] font-medium"
                      menuClassName="w-64"
                      options={[
                        {
                          value: "auto",
                          label: assigneeBot ? `自动唤醒 ${assigneeBot.name}` : "自动唤醒（需 @Bot）",
                          description: "发送评论后立即唤醒负责 Bot 或被 @ 提及的 Bot",
                          icon: <Zap className="size-3.5 text-[var(--mc-brand)]" />,
                        },
                        {
                          value: "restart",
                          label: "停止当前任务并重新执行",
                          description: "中断正在运行的任务，带着新评论重新启动",
                          icon: <RotateCw className="size-3.5 text-amber-500" />,
                        },
                        {
                          value: "skip",
                          label: "仅记录评论（不唤醒）",
                          description: "只保存备注，不触发任何 Bot 运行",
                          icon: <FileText className="size-3.5 text-muted-foreground" />,
                        },
                      ]}
                    />
                  </div>

                  <Button
                    size="sm"
                    type="submit"
                    disabled={!commentBody.trim() || commenting}
                    className="h-7 gap-1 px-2.5 text-[12px]"
                  >
                    <Send className="size-3" />
                    <span>发送</span>
                  </Button>
                </div>
              </div>
            </div>
          </form>
        </div>

        {/* Right Collapsible Sidebar (320px, Multica full-page mode) */}
        {mode === "page" && sidebarOpen ? (
          <aside className="rk-scroll relative w-[320px] shrink-0 overflow-y-auto border-l bg-muted/10 p-4 text-[13px]">
            <div className="space-y-5">
              {/* Properties Section */}
              <div className="space-y-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  属性
                </div>

                <div className="grid grid-cols-[84px_1fr] items-center gap-y-2">
                  <span className="text-[12px] text-muted-foreground">状态</span>
                  <StatusPicker
                    value={ticket.status}
                    bots={bots}
                    onChange={(status) => onUpdateTicket({ id: ticket.id, status })}
                  />

                  <span className="text-[12px] text-muted-foreground">负责人</span>
                  <AssigneePicker
                    value={ticket.assigneeBotId}
                    bots={bots}
                    onChange={(assigneeBotId) =>
                      onUpdateTicket({ id: ticket.id, assigneeBotId })
                    }
                  />

                  <span className="text-[12px] text-muted-foreground">优先级</span>
                  <PriorityPicker
                    value={ticket.priority}
                    showLabel
                    onChange={(priority) => onUpdateTicket({ id: ticket.id, priority })}
                  />

                  <span className="text-[12px] text-muted-foreground">执行权限</span>
                  <PermissionModePicker
                    value={ticket.permissionMode}
                    align="end"
                    onChange={(permissionMode) =>
                      onUpdateTicket({ id: ticket.id, permissionMode })
                    }
                    className="border-0 bg-transparent px-1.5"
                  />

                  <span className="text-[12px] text-muted-foreground">截止日期</span>
                  <DueDatePicker
                    value={ticket.dueDate}
                    status={ticket.status}
                    onChange={(dueDate) => onUpdateTicket({ id: ticket.id, dueDate })}
                  />

                  <span className="text-[12px] text-muted-foreground">父工单</span>
                  <ParentTicketPicker
                    value={ticket.parentTicketId}
                    tickets={allTickets.filter(
                      (t) => t.id !== ticket.id && t.parentTicketId !== ticket.id,
                    )}
                    onChange={(parentTicketId) =>
                      onUpdateTicket({ id: ticket.id, parentTicketId })
                    }
                  />

                  {projects.length > 0 ? (
                    <>
                      <span className="text-[12px] text-muted-foreground">项目</span>
                      <OptionSelect
                        size="sm"
                        aria-label="所属项目"
                        value={
                          ticket.projectId && projects.some((p) => p.id === ticket.projectId)
                            ? ticket.projectId
                            : "__none__"
                        }
                        options={[
                          { value: "__none__", label: "无项目" },
                          ...projects.map((p) => ({ value: p.id, label: p.name })),
                        ]}
                        onValueChange={(v) =>
                          onUpdateTicket({ id: ticket.id, projectId: v === "__none__" ? null : v })
                        }
                      />
                    </>
                  ) : null}
                </div>

                {/* Labels editor (Catalog multi-select dropdown + quick add) */}
                <div className="space-y-1.5 pt-1">
                  <div className="text-[12px] text-muted-foreground">标签</div>
                  <LabelCatalogPicker
                    value={ticket.labels ?? []}
                    onChange={(nextLabels) =>
                      onUpdateTicket({ id: ticket.id, labels: nextLabels })
                    }
                    placeholder="+ 选择或新建标签"
                  />
                </div>

                {/* Custom Properties defined in Settings -> 任务与工作流 -> 属性 */}
                {properties.length > 0 ? (
                  <div className="space-y-2 border-t pt-3">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      自定义属性
                    </div>
                    <div className="space-y-2">
                      {properties.map((prop) => {
                        const rawVal = ticket.customProperties?.[prop.key] ?? null;
                        const updateProp = (nextVal: string | number | boolean | null) =>
                          onUpdateTicket({
                            id: ticket.id,
                            customProperties: {
                              ...(ticket.customProperties ?? {}),
                              [prop.key]: nextVal,
                            },
                          });
                        return (
                          <div
                            key={prop.id}
                            className="grid grid-cols-[84px_1fr] items-center gap-2"
                          >
                            <span
                              className="truncate text-[12px] text-muted-foreground"
                              title={prop.description || prop.name}
                            >
                              {prop.name}
                            </span>
                            {prop.type === "checkbox" ? (
                              <div className="flex items-center">
                                <Switch
                                  checked={Boolean(rawVal)}
                                  onCheckedChange={(checked) => updateProp(checked)}
                                  aria-label={prop.name}
                                />
                              </div>
                            ) : prop.type === "select" ? (
                              <OptionSelect
                                size="sm"
                                aria-label={prop.name}
                                value={typeof rawVal === "string" && rawVal ? rawVal : "__empty__"}
                                options={[
                                  { value: "__empty__", label: "未设置" },
                                  ...prop.options.map((opt) => ({
                                    value: opt.label,
                                    label: opt.label,
                                  })),
                                ]}
                                onValueChange={(v) => updateProp(v === "__empty__" ? null : v)}
                              />
                            ) : prop.type === "date" ? (
                              <Input
                                type="date"
                                value={typeof rawVal === "string" ? rawVal : ""}
                                onChange={(e) => updateProp(e.target.value || null)}
                                className="h-7 text-[12px]"
                              />
                            ) : prop.type === "number" ? (
                              <Input
                                type="number"
                                defaultValue={
                                  typeof rawVal === "number"
                                    ? String(rawVal)
                                    : typeof rawVal === "string"
                                      ? rawVal
                                      : ""
                                }
                                key={`${ticket.id}-${prop.key}-${String(rawVal ?? "")}`}
                                onBlur={(e) => {
                                  const v = e.target.value.trim();
                                  if (v === "") {
                                    if (rawVal !== null) updateProp(null);
                                    return;
                                  }
                                  const num = Number(v);
                                  if (!Number.isFinite(num)) return;
                                  if (num !== rawVal) updateProp(num);
                                }}
                                placeholder="输入数字..."
                                className="h-7 text-[12px]"
                              />
                            ) : (
                              <Input
                                type={prop.type === "url" ? "url" : "text"}
                                defaultValue={typeof rawVal === "string" ? rawVal : ""}
                                key={`${ticket.id}-${prop.key}-${String(rawVal ?? "")}`}
                                onBlur={(e) => {
                                  const next = e.target.value.trim() || null;
                                  if (next !== rawVal) updateProp(next);
                                }}
                                placeholder={prop.type === "url" ? "https://..." : "未设置"}
                                className="h-7 text-[12px]"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Execution Log Section (Multica ExecutionLogSection) */}
              <div className="space-y-2 border-t pt-4">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    执行记录 ({runs.length})
                  </span>
                </div>
                {runs.length === 0 ? (
                  <p className="text-[12px] text-muted-foreground">暂无 Agent 执行记录</p>
                ) : (
                  <div className="space-y-1.5">
                    {runs.slice(0, 6).map((run: TicketRun) => {
                      const rBot = bots.find((b) => b.id === run.botId);
                      return (
                        <div
                          key={run.id}
                          className="rounded-md border bg-background p-2 text-[12px]"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <TicketBotAvatar bot={rBot} size={16} />
                              <span className="truncate font-medium">
                                {run.botName ?? rBot?.name ?? "Agent"}
                              </span>
                            </div>
                            <RunStatusBadge status={run.status} />
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
                            <span>{formatRelativeTime(run.createdAt)}</span>
                            {run.status === "failed" || run.status === "cancelled" ? (
                              <button
                                type="button"
                                onClick={handleRunTicket}
                                className="text-[var(--mc-brand)] hover:underline"
                              >
                                重试
                              </button>
                            ) : null}
                          </div>
                          {run.error ? (
                            <div className="mt-1 line-clamp-2 text-[11px] text-destructive">
                              {run.error}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Metadata Footer */}
              <div className="space-y-1.5 border-t pt-4 text-[12px] text-muted-foreground">
                <div className="flex justify-between">
                  <span>创建于</span>
                  <span>{formatRelativeTime(ticket.createdAt)}</span>
                </div>
                <div className="flex justify-between">
                  <span>更新于</span>
                  <span>{formatRelativeTime(ticket.updatedAt)}</span>
                </div>
                {ticket.completedAt ? (
                  <div className="flex justify-between">
                    <span>完成于</span>
                    <span>{formatRelativeTime(ticket.completedAt)}</span>
                  </div>
                ) : null}
              </div>
            </div>
          </aside>
        ) : null}
      </div>

      {/* Delete Confirm Dialog */}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除 {ticket.ref}？</AlertDialogTitle>
            <AlertDialogDescription>
              工单「{ticket.title}」及其评论将被永久删除，运行中的任务会被立即停止。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmDelete(false);
                onDeleteTicket(ticket.id);
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Dirty Worktree Cleanup Confirm Dialog */}
      <AlertDialog open={confirmCleanupWorktree} onOpenChange={setConfirmCleanupWorktree}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认丢弃未提交变更并清理 Worktree？</AlertDialogTitle>
            <AlertDialogDescription>
              分支{" "}
              <code className="font-mono">{String(ticket.customProperties?._worktreeBranch ?? "")}</code>{" "}
              当前仍有 {worktreeChangedFiles} 处未提交变更。直接清理会永久删除本地 Worktree 目录与分支；如需保留改动，请先点击「合并」。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmCleanupWorktree(false);
                void handleCleanupWorktree();
              }}
            >
              确认强制清理
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Worktree Diff Preview Dialog */}
      <Dialog open={diffOpen} onOpenChange={setDiffOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="flex items-center justify-between gap-2 pr-6">
              <span className="flex items-center gap-2 font-mono text-sm">
                <FileDiff className="size-4 text-emerald-500" />
                {String(ticket.customProperties?._worktreeBranch ?? ticket.ref)} Diff
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2 text-xs"
                  disabled={diffLoading}
                  onClick={() => void handleOpenWorktreeDiff()}
                >
                  <RefreshCw className={`size-3 ${diffLoading ? "animate-spin" : ""}`} />
                  刷新
                </Button>
                <Button
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  disabled={isActive || mergingWorktree}
                  onClick={() => void handleMergeWorktree()}
                >
                  <GitMerge className="size-3" />
                  {mergingWorktree ? "合并中..." : "合并到主分支"}
                </Button>
              </div>
            </DialogTitle>
          </DialogHeader>
          {diffLoading ? (
            <div className="flex items-center justify-center py-10">
              <Spinner />
            </div>
          ) : diffError ? (
            <p className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {diffError}
            </p>
          ) : (
            <div className="space-y-3">
              {diffStatus ? (
                <div>
                  <p className="mb-1 text-[11px] font-medium text-muted-foreground">变更文件</p>
                  <pre className="max-h-32 overflow-auto rounded-lg bg-muted/60 p-2.5 font-mono text-[11.5px] leading-relaxed">
                    {diffStatus}
                  </pre>
                </div>
              ) : null}
              <div>
                <p className="mb-1 text-[11px] font-medium text-muted-foreground">代码 Diff</p>
                {diffText ? (
                  <pre className="max-h-[420px] overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-[11.5px] leading-relaxed text-zinc-100">
                    {diffText.split("\n").map((line, idx) => (
                      <div
                        key={idx}
                        className={
                          line.startsWith("+") && !line.startsWith("+++")
                            ? "text-emerald-400"
                            : line.startsWith("-") && !line.startsWith("---")
                              ? "text-rose-400"
                              : line.startsWith("@@")
                                ? "text-sky-400"
                                : undefined
                        }
                      >
                        {line || " "}
                      </div>
                    ))}
                  </pre>
                ) : (
                  <p className="rounded-lg bg-muted/40 px-3 py-6 text-center text-xs text-muted-foreground">
                    {diffStatus
                      ? "仅包含新增未追踪文件（点击「合并到主分支」将自动纳入提交并合并）。"
                      : "当前 Worktree 暂无未提交的代码变更。"}
                  </p>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {assigneeGuiMachine ? (
        <CloudScreenDialog
          open={cloudScreenOpen}
          onOpenChange={setCloudScreenOpen}
          machineName={assigneeGuiMachine.name}
          guiUrl={assigneeGuiMachine.guiUrl}
        />
      ) : null}
    </div>
  );
}
