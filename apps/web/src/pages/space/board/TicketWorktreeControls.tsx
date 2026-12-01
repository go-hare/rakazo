import type { Ticket } from "@rakazo/contracts";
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
  Spinner,
  toast,
} from "@rakazo/ui-web";
import { FileDiff, GitBranch, GitMerge, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { errorText } from "../../../lib/query/user-error";

export function TicketWorktreeControls({
  ticket,
  isActive,
  onCopyText,
  onRefresh,
}: {
  ticket: Ticket;
  isActive: boolean;
  onCopyText: (text: string, label: string) => void;
  onRefresh: () => void;
}) {
  const branch = ticket.worktreeBranch ?? null;
  const worktreePath = ticket.worktreePath ?? null;
  const changedFiles = ticket.worktreeChangedFiles ?? 0;
  const summary = ticket.worktreeSummary ?? null;

  const [cleaningWorktree, setCleaningWorktree] = useState(false);
  const [confirmCleanupWorktree, setConfirmCleanupWorktree] = useState(false);
  const [mergingWorktree, setMergingWorktree] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffStatus, setDiffStatus] = useState("");
  const [diffText, setDiffText] = useState("");
  const [diffError, setDiffError] = useState<string | null>(null);

  if (!branch) return null;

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
      onRefresh();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setMergingWorktree(false);
    }
  };

  const handleCleanupWorktree = async () => {
    setCleaningWorktree(true);
    try {
      const response = await fetch(
        `/api/tickets/${encodeURIComponent(ticket.id)}/worktree/cleanup`,
        {
          method: "POST",
          credentials: "include",
        },
      );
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
      onRefresh();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setCleaningWorktree(false);
    }
  };

  return (
    <>
      <div className="ml-1 inline-flex flex-wrap items-center gap-1">
        <button
          type="button"
          data-testid="ticket-worktree-branch"
          onClick={() => onCopyText(branch, "Git 分支名")}
          title={worktreePath ? `Worktree: ${worktreePath}（点击复制分支名）` : "点击复制 Issue 隔离分支名"}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
        >
          <GitBranch className="size-3 shrink-0" />
          <span className="max-w-[160px] truncate">{branch}</span>
        </button>
        <button
          type="button"
          data-testid="ticket-worktree-diff"
          disabled={isActive}
          onClick={() => void handleOpenWorktreeDiff()}
          title={
            summary ? `${summary}\n（点击查看完整 Diff）` : "查看此 Worktree 的 Git 状态与 Diff"
          }
          className={
            changedFiles > 0
              ? "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10.5px] text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
              : "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
          }
        >
          <FileDiff className="size-3 shrink-0" />
          <span>{changedFiles > 0 ? `${changedFiles} 变更` : "Diff"}</span>
        </button>
        <button
          type="button"
          data-testid="ticket-worktree-merge"
          disabled={isActive || mergingWorktree || cleaningWorktree}
          onClick={() => void handleMergeWorktree()}
          title="自动提交 Worktree 改动并合并回主分支，完成后清理分支"
          className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-700 hover:bg-sky-500/20 disabled:opacity-50 dark:text-sky-300"
        >
          <GitMerge className="size-3 shrink-0" />
          <span>{mergingWorktree ? "合并中..." : "合并"}</span>
        </button>
        <button
          type="button"
          data-testid="ticket-worktree-cleanup"
          disabled={isActive || cleaningWorktree || mergingWorktree}
          onClick={() => {
            if (changedFiles > 0) {
              setConfirmCleanupWorktree(true);
            } else {
              void handleCleanupWorktree();
            }
          }}
          title="清理此工单的隔离 Git Worktree 目录与本地分支"
          className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
        >
          <Trash2 className="size-3 shrink-0" />
          <span>{cleaningWorktree ? "清理中..." : "清理"}</span>
        </button>
      </div>

      {/* Dirty Worktree Cleanup Confirm Dialog */}
      <AlertDialog open={confirmCleanupWorktree} onOpenChange={setConfirmCleanupWorktree}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认丢弃未提交变更并清理 Worktree？</AlertDialogTitle>
            <AlertDialogDescription>
              分支 <code className="font-mono">{branch}</code> 当前仍有 {changedFiles}{" "}
              处未提交变更。直接清理会永久删除本地 Worktree 目录与分支；如需保留改动，请先点击「合并」。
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
                {branch} Diff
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
    </>
  );
}
