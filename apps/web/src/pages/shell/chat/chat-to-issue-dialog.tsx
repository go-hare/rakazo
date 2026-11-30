import type { Bot, TicketStatus } from "@rakazo/contracts";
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
import { SquareKanban } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { RpcClient } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";

export interface ChatToIssueDraft {
  title: string;
  description: string;
  assigneeBotId: string | null;
  sourceThreadId: string | null;
}

const NONE_BOT = "__none__";

export function ChatToIssueDialog({
  draft,
  bots,
  rpc,
  onClose,
  onOpenBoardTicket,
}: {
  draft: ChatToIssueDraft | null;
  bots: readonly Bot[];
  rpc: RpcClient;
  onClose: () => void;
  onOpenBoardTicket: (ref: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState<string>(NONE_BOT);
  const [status, setStatus] = useState<TicketStatus>("todo");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!draft) return;
    setTitle(draft.title);
    setDescription(draft.description);
    setAssignee(draft.assigneeBotId || NONE_BOT);
    setStatus("todo");
  }, [draft]);

  const botOptions = useMemo(
    () => [
      { value: NONE_BOT, label: "暂不指派（按列规则分配）" },
      ...bots.map((bot) => ({ value: bot.id, label: bot.name })),
    ],
    [bots],
  );

  const statusOptions = useMemo(
    () => [
      { value: "todo" as TicketStatus, label: "待办（创建后立即唤醒负责 Bot）" },
      { value: "backlog" as TicketStatus, label: "Backlog（暂存，不立即触发）" },
    ],
    [],
  );

  async function handleSubmit() {
    if (!draft) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      toast.error("请输入工单标题");
      return;
    }
    setSubmitting(true);
    try {
      const created = await rpc.tickets.create({
        title: cleanTitle,
        description: description.trim() || undefined,
        status,
        assigneeBotId: assignee === NONE_BOT ? null : assignee,
        ...(draft.sourceThreadId
          ? { customProperties: { _sourceThreadId: draft.sourceThreadId } }
          : {}),
      });
      onClose();
      toast.success(`已创建工单 ${created.ref}`, {
        action: {
          label: "查看工单",
          onClick: () => onOpenBoardTicket(created.ref),
        },
      });
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={draft !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="chat-to-issue-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <SquareKanban className="size-4 text-sky-500" />
            <span>转为看板 Issue</span>
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="chat-issue-title">
              工单标题
            </label>
            <Input
              id="chat-issue-title"
              data-testid="chat-to-issue-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="简明描述要交付的任务"
              disabled={submitting}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="chat-issue-desc">
              需求与聊天上下文
            </label>
            <Textarea
              id="chat-issue-desc"
              data-testid="chat-to-issue-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={5}
              placeholder="补充验收标准、代码路径或约束条件"
              disabled={submitting}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span className="text-xs font-medium text-muted-foreground">负责 Bot</span>
              <OptionSelect<string>
                size="sm"
                aria-label="负责 Bot"
                value={assignee}
                options={botOptions}
                onValueChange={setAssignee}
                disabled={submitting}
              />
            </div>
            <div className="space-y-1">
              <span className="text-xs font-medium text-muted-foreground">初始阶段</span>
              <OptionSelect<TicketStatus>
                size="sm"
                aria-label="初始阶段"
                value={status}
                options={statusOptions}
                onValueChange={setStatus}
                disabled={submitting}
              />
            </div>
          </div>
          {draft?.sourceThreadId ? (
            <p className="text-[11.5px] text-muted-foreground">
              工单卡审批、失败、子单完工或交付完成时，会自动把状态回推到当前聊天。
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            type="button"
            data-testid="chat-to-issue-submit"
            onClick={() => void handleSubmit()}
            disabled={submitting || !title.trim()}
          >
            {submitting ? "创建中..." : "创建 Issue"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
