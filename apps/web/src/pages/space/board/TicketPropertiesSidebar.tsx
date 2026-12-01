import type { Bot, Ticket, TicketRun } from "@rakazo/contracts";
import { Input, OptionSelect, Switch } from "@rakazo/ui-web";
import { CheckCircle2, Clock, FolderGit2, XCircle } from "lucide-react";
import { formatRelativeTime } from "../../../lib/locale/relative-time";
import {
  AssigneePicker,
  DueDatePicker,
  LabelCatalogPicker,
  ParentTicketPicker,
  PermissionModePicker,
  PriorityPicker,
  StatusPicker,
  TicketBotAvatar,
} from "./board-icons";
import type { TicketPatch } from "./BoardViews";
import { useBoardWorkflow } from "./workflow-context";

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

export function TicketPropertiesSidebar({
  ticket,
  allTickets,
  bots,
  runs,
  onUpdateTicket,
  onRunTicket,
}: {
  ticket: Ticket;
  allTickets: Ticket[];
  bots: Bot[];
  runs: TicketRun[];
  onUpdateTicket: (patch: TicketPatch) => void;
  onRunTicket: () => void;
}) {
  const { properties, projects } = useBoardWorkflow();
  const selectedProject = ticket.projectId
    ? projects.find((p) => p.id === ticket.projectId)
    : undefined;

  return (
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
              onChange={(assigneeBotId) => onUpdateTicket({ id: ticket.id, assigneeBotId })}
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
              onChange={(permissionMode) => onUpdateTicket({ id: ticket.id, permissionMode })}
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
              onChange={(parentTicketId) => onUpdateTicket({ id: ticket.id, parentTicketId })}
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
                {selectedProject?.cwd || selectedProject?.repoUrl ? (
                  <>
                    <span className="text-[12px] text-muted-foreground">执行仓库</span>
                    <div
                      className="flex min-w-0 items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-1 text-[11px] text-muted-foreground"
                      title={[
                        selectedProject.cwd ? `工作目录: ${selectedProject.cwd}` : "",
                        selectedProject.repoUrl ? `Git 仓库: ${selectedProject.repoUrl}` : "",
                      ]
                        .filter(Boolean)
                        .join("\n")}
                    >
                      <FolderGit2 className="size-3 shrink-0 text-muted-foreground/80" />
                      <span className="min-w-0 truncate font-mono text-foreground/85">
                        {selectedProject.cwd || selectedProject.repoUrl}
                      </span>
                    </div>
                  </>
                ) : null}
              </>
            ) : null}
          </div>

          {/* Labels editor */}
          <div className="space-y-1.5 pt-1">
            <div className="text-[12px] text-muted-foreground">标签</div>
            <LabelCatalogPicker
              value={ticket.labels ?? []}
              onChange={(nextLabels) => onUpdateTicket({ id: ticket.id, labels: nextLabels })}
              placeholder="+ 选择或新建标签"
            />
          </div>

          {/* Custom Properties */}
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

        {/* Execution Log Section */}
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
                          onClick={onRunTicket}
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
  );
}
