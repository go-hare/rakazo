import type {
  Bot,
  Ticket,
  TicketPermissionMode,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import { TICKET_PRIORITIES } from "@rakazo/contracts";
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
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  Textarea,
} from "@rakazo/ui-web";
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Check,
  Columns3,
  Filter,
  Folder,
  FolderKanban,
  Kanban,
  List,
  RotateCcw,
  SlidersHorizontal,
  SquarePen,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTicketPriorityLabels } from "../ticket-priority";
import { useBoardWorkflow } from "./workflow-context";
import {
  AssigneePicker,
  CompactSelect,
  DueDatePicker,
  LabelCatalogPicker,
  ParentTicketPicker,
  PermissionModePicker,
  PriorityIcon,
  PriorityPicker,
  StatusIcon,
  StatusPicker,
  TicketBotAvatar,
} from "./board-icons";
import type {
  BoardDisplayPrefs,
  BoardFilters,
  BoardGroupBy,
  BoardSortBy,
  BoardViewMode,
  CardPropertyKey,
  SwimlaneGroupBy,
} from "./board-state";
import {
  ALL_CARD_PROPERTIES,
  allBoardLabels,
  countActiveFilters,
  EMPTY_BOARD_FILTERS,
} from "./board-state";

const CARD_PROPERTY_LABELS: Record<CardPropertyKey, string> = {
  priority: "优先级",
  description: "描述摘要",
  assignee: "负责人",
  dueDate: "截止日期",
  project: "所属项目",
  labels: "标签",
  customProperties: "自定义属性",
  subIssues: "子工单",
  comments: "评论数",
};

const SORT_LABELS: Record<BoardSortBy, string> = {
  position: "手动排序",
  priority: "优先级",
  updated_at: "最近更新",
  created_at: "创建时间",
  due_date: "截止日期",
  title: "标题",
};

export function BoardHeader({
  boardName,
  tickets,
  bots,
  filters,
  onFiltersChange,
  prefs,
  onPrefsChange,
  onNewTicket,
  leftSlot,
}: {
  boardName: string;
  tickets: Ticket[];
  bots: Bot[];
  filters: BoardFilters;
  onFiltersChange: (next: BoardFilters) => void;
  prefs: BoardDisplayPrefs;
  onPrefsChange: (next: BoardDisplayPrefs) => void;
  onNewTicket: () => void;
  leftSlot?: React.ReactNode;
}) {
  const { columnKeys, statusLabel, projects, properties } = useBoardWorkflow();
  const priorityLabels = useTicketPriorityLabels();
  const activeFilterCount = countActiveFilters(filters);
  const workingCount = tickets.filter((t) => Boolean(t.activeRun)).length;
  const availableLabels = allBoardLabels(tickets);
  const filterableProps = properties.filter((p) => p.type === "select" || p.type === "checkbox");

  const toggleItem = <T,>(arr: T[], item: T): T[] =>
    arr.includes(item) ? arr.filter((x) => x !== item) : [...arr, item];

  return (
    <header className="app-drag flex h-12 shrink-0 items-center justify-between gap-2 border-b px-4">
      <div className="flex min-w-0 items-center gap-2">
        {leftSlot}
        <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
          {boardName || "所有工单"}
        </h1>
        <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
          {tickets.length}
        </span>

        {/* Filter Popover */}
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                className={`app-no-drag inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[12px] font-medium transition-colors ${
                  activeFilterCount > 0
                    ? "border-[var(--mc-brand)]/30 bg-[color-mix(in_oklab,var(--mc-brand)_10%,transparent)] text-[var(--mc-brand)]"
                    : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              />
            }
          >
            <Filter className="size-3.5" />
            <span>筛选</span>
            {activeFilterCount > 0 ? (
              <span className="rounded bg-[var(--mc-brand)]/15 px-1 text-[11px] tabular-nums">
                {activeFilterCount}
              </span>
            ) : null}
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 space-y-3 p-3">
            <div>
              <Input
                value={filters.search}
                onChange={(e) => onFiltersChange({ ...filters, search: e.target.value })}
                placeholder="搜索编号、标题、描述..."
                className="h-8 text-[13px]"
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium text-muted-foreground">仅看 Agent 运行中</span>
              <Switch
                checked={filters.runningOnly}
                onCheckedChange={(checked) =>
                  onFiltersChange({ ...filters, runningOnly: checked })
                }
              />
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                状态
              </div>
              <div className="flex flex-wrap gap-1">
                {columnKeys.map((status) => {
                  const active = filters.statuses.includes(status);
                  return (
                    <button
                      key={status}
                      type="button"
                      onClick={() =>
                        onFiltersChange({
                          ...filters,
                          statuses: toggleItem(filters.statuses, status),
                        })
                      }
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] transition-colors ${
                        active
                          ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                          : "border-border/70 text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      <StatusIcon status={status} className="size-3" />
                      <span>{statusLabel(status)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                优先级
              </div>
              <div className="flex flex-wrap gap-1">
                {(["urgent", "high", "normal", "low"] as TicketPriority[]).map((priority) => {
                  const active = filters.priorities.includes(priority);
                  return (
                    <button
                      key={priority}
                      type="button"
                      onClick={() =>
                        onFiltersChange({
                          ...filters,
                          priorities: toggleItem(filters.priorities, priority),
                        })
                      }
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] transition-colors ${
                        active
                          ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                          : "border-border/70 text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      <PriorityIcon priority={priority} className="size-3" />
                      <span>{priorityLabels[priority]}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                负责人
              </div>
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() =>
                    onFiltersChange({
                      ...filters,
                      assigneeIds: toggleItem(filters.assigneeIds, "__unassigned__"),
                    })
                  }
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] transition-colors ${
                    filters.assigneeIds.includes("__unassigned__")
                      ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                      : "border-border/70 text-muted-foreground hover:bg-muted"
                  }`}
                >
                  <span>未分配</span>
                </button>
                {bots.map((bot) => {
                  const active = filters.assigneeIds.includes(bot.id);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() =>
                        onFiltersChange({
                          ...filters,
                          assigneeIds: toggleItem(filters.assigneeIds, bot.id),
                        })
                      }
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] transition-colors ${
                        active
                          ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                          : "border-border/70 text-muted-foreground hover:bg-muted"
                      }`}
                    >
                      <TicketBotAvatar bot={bot} size={14} />
                      <span>{bot.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {availableLabels.length > 0 ? (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  标签
                </div>
                <div className="flex flex-wrap gap-1">
                  {availableLabels.map((label) => {
                    const active = filters.labels.includes(label);
                    return (
                      <button
                        key={label}
                        type="button"
                        onClick={() =>
                          onFiltersChange({
                            ...filters,
                            labels: toggleItem(filters.labels, label),
                          })
                        }
                        className={`rounded-md border px-2 py-0.5 text-[12px] ${
                          active
                            ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                            : "border-border/70 text-muted-foreground hover:bg-muted"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {projects.length > 0 ? (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  所属项目
                </div>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      onFiltersChange({
                        ...filters,
                        projectIds: toggleItem(filters.projectIds, "__none__"),
                      })
                    }
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] transition-colors ${
                      filters.projectIds.includes("__none__")
                        ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                        : "border-border/70 text-muted-foreground hover:bg-muted"
                    }`}
                  >
                    <Folder className="size-3" />
                    <span>无项目</span>
                  </button>
                  {projects.map((p) => {
                    const active = filters.projectIds.includes(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() =>
                          onFiltersChange({
                            ...filters,
                            projectIds: toggleItem(filters.projectIds, p.id),
                          })
                        }
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px] transition-colors ${
                          active
                            ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                            : "border-border/70 text-muted-foreground hover:bg-muted"
                        }`}
                      >
                        <FolderKanban className="size-3" style={{ color: p.color }} />
                        <span>{p.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {filterableProps.length > 0 ? (
              <div className="space-y-2 border-t pt-2.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  自定义属性
                </div>
                {filterableProps.map((prop) => {
                  const selectedVal = filters.customProperties[prop.key] ?? "";
                  const setPropFilter = (val: string) => {
                    const nextProps = { ...filters.customProperties };
                    if (!val || selectedVal === val) delete nextProps[prop.key];
                    else nextProps[prop.key] = val;
                    onFiltersChange({ ...filters, customProperties: nextProps });
                  };
                  return (
                    <div key={prop.id} className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">{prop.name}</div>
                      <div className="flex flex-wrap gap-1">
                        {prop.type === "checkbox"
                          ? [
                              { value: "true", label: "是" },
                              { value: "false", label: "否" },
                            ].map((opt) => (
                              <button
                                key={opt.value}
                                type="button"
                                onClick={() => setPropFilter(opt.value)}
                                className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                                  selectedVal === opt.value
                                    ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                                    : "border-border/70 text-muted-foreground hover:bg-muted"
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))
                          : prop.options.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => setPropFilter(opt.label)}
                                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                                  selectedVal === opt.label
                                    ? "border-[var(--mc-brand)]/40 bg-[var(--mc-brand)]/10 text-foreground"
                                    : "border-border/70 text-muted-foreground hover:bg-muted"
                                }`}
                              >
                                <span
                                  className="size-1.5 rounded-full"
                                  style={{ backgroundColor: opt.color }}
                                />
                                <span>{opt.label}</span>
                              </button>
                            ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </PopoverContent>
        </Popover>

        {activeFilterCount > 0 ? (
          <button
            type="button"
            onClick={() => onFiltersChange(EMPTY_BOARD_FILTERS)}
            className="app-no-drag inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <RotateCcw className="size-3" />
            <span>重置</span>
          </button>
        ) : null}
      </div>

      {/* Right side: Workspace working chip, Display popover, New Issue */}
      <div className="app-no-drag flex items-center gap-1.5">
        {workingCount > 0 || filters.runningOnly ? (
          <button
            type="button"
            onClick={() => onFiltersChange({ ...filters, runningOnly: !filters.runningOnly })}
            className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors ${
              filters.runningOnly
                ? "border-[var(--mc-brand)]/40 bg-[color-mix(in_oklab,var(--mc-brand)_14%,transparent)] text-[var(--mc-brand)]"
                : "border-border/70 bg-background text-foreground hover:bg-muted"
            }`}
          >
            <span className="size-1.5 animate-pulse rounded-full bg-[var(--mc-brand)]" />
            <span className="tabular-nums">{workingCount} 个运行中</span>
          </button>
        ) : null}

        {/* Display Popover (Multica 352px popover) */}
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 text-[12px] font-medium text-foreground hover:bg-muted transition-colors"
              />
            }
          >
            <SlidersHorizontal className="size-3.5 text-muted-foreground" />
            <span>视图</span>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-[340px] space-y-3.5 p-3">
            {/* Segmented view switcher */}
            <div className="grid grid-cols-4 gap-0.5 rounded-lg bg-muted p-0.5">
              {(
                [
                  { id: "board", label: "看板", icon: Kanban },
                  { id: "list", label: "列表", icon: List },
                  { id: "table", label: "表格", icon: Table2 },
                  { id: "swimlane", label: "泳道", icon: Columns3 },
                ] as { id: BoardViewMode; label: string; icon: typeof Kanban }[]
              ).map(({ id, label, icon: Icon }) => {
                const active = prefs.viewMode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onPrefsChange({ ...prefs, viewMode: id })}
                    className={`flex items-center justify-center gap-1 rounded-md py-1.5 text-[12px] font-medium transition-all ${
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="size-3.5" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            {/* Grouping */}
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-muted-foreground">
                {prefs.viewMode === "swimlane" ? "泳道分组" : "分组方式"}
              </span>
              {prefs.viewMode === "swimlane" ? (
                <CompactSelect<SwimlaneGroupBy>
                  value={prefs.swimlaneBy}
                  onChange={(swimlaneBy) => onPrefsChange({ ...prefs, swimlaneBy })}
                  menuClassName="w-36"
                  options={[
                    { value: "assignee", label: "按负责人" },
                    { value: "parent", label: "按父工单" },
                  ]}
                />
              ) : (
                <CompactSelect<BoardGroupBy>
                  value={prefs.groupBy}
                  onChange={(groupBy) => onPrefsChange({ ...prefs, groupBy })}
                  menuClassName="w-36"
                  options={[
                    { value: "status", label: "按状态" },
                    { value: "assignee", label: "按负责人" },
                    { value: "priority", label: "按优先级" },
                    ...(prefs.viewMode === "table"
                      ? [{ value: "none" as const, label: "不分组" }]
                      : []),
                  ]}
                />
              )}
            </div>

            {/* Ordering */}
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-muted-foreground">排序</span>
              <div className="flex items-center gap-1">
                <CompactSelect<BoardSortBy>
                  value={prefs.sortBy}
                  onChange={(sortBy) => onPrefsChange({ ...prefs, sortBy })}
                  menuClassName="w-36"
                  options={(Object.keys(SORT_LABELS) as BoardSortBy[]).map((key) => ({
                    value: key,
                    label: SORT_LABELS[key],
                  }))}
                />
                <button
                  type="button"
                  title={prefs.sortDir === "asc" ? "升序" : "降序"}
                  onClick={() =>
                    onPrefsChange({
                      ...prefs,
                      sortDir: prefs.sortDir === "asc" ? "desc" : "asc",
                    })
                  }
                  className="inline-flex size-7 items-center justify-center rounded-md border bg-background hover:bg-muted"
                >
                  {prefs.sortDir === "asc" ? (
                    <ArrowUpNarrowWide className="size-3.5" />
                  ) : (
                    <ArrowDownWideNarrow className="size-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Show sub-issues */}
            <div className="flex items-center justify-between">
              <span className="text-[12px] text-muted-foreground">显示子工单</span>
              <Switch
                checked={prefs.showSubIssues}
                onCheckedChange={(checked) =>
                  onPrefsChange({ ...prefs, showSubIssues: checked })
                }
              />
            </div>

            {/* Visible columns */}
            <div className="space-y-1.5 border-t pt-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">显示列</div>
              <div className="flex flex-wrap gap-1">
                {columnKeys.map((status) => {
                  const visible = !prefs.hiddenStatuses.includes(status);
                  return (
                    <button
                      key={status}
                      type="button"
                      onClick={() =>
                        onPrefsChange({
                          ...prefs,
                          hiddenStatuses: visible
                            ? [...prefs.hiddenStatuses, status]
                            : prefs.hiddenStatuses.filter((s) => s !== status),
                        })
                      }
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                        visible
                          ? "border-foreground/20 bg-muted/80 font-medium text-foreground"
                          : "border-border/50 text-muted-foreground/60 hover:bg-muted/40"
                      }`}
                    >
                      <StatusIcon status={status} className="size-3" />
                      <span>{statusLabel(status)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Card properties */}
            {prefs.viewMode === "board" || prefs.viewMode === "swimlane" ? (
              <div className="space-y-1.5 border-t pt-2.5">
                <div className="text-[11px] font-medium text-muted-foreground">卡片显示字段</div>
                <div className="flex flex-wrap gap-1">
                  {ALL_CARD_PROPERTIES.map((prop) => {
                    const active = prefs.cardProperties.includes(prop);
                    return (
                      <button
                        key={prop}
                        type="button"
                        onClick={() =>
                          onPrefsChange({
                            ...prefs,
                            cardProperties: active
                              ? prefs.cardProperties.filter((p) => p !== prop)
                              : [...prefs.cardProperties, prop],
                          })
                        }
                        className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                          active
                            ? "border-foreground/20 bg-muted/80 font-medium text-foreground"
                            : "border-border/50 text-muted-foreground/60 hover:bg-muted/40"
                        }`}
                      >
                        {CARD_PROPERTY_LABELS[prop]}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </PopoverContent>
        </Popover>

        <Button size="sm" className="h-7 gap-1.5 px-2.5 text-[12px]" onClick={onNewTicket}>
          <SquarePen className="size-3.5" />
          <span>新建工单</span>
        </Button>
      </div>
    </header>
  );
}

export function FilterChipsBar({
  filters,
  bots,
  onChange,
}: {
  filters: BoardFilters;
  bots: Bot[];
  onChange: (next: BoardFilters) => void;
}) {
  const { columnKeys, statusLabel, projects, properties } = useBoardWorkflow();
  const priorityLabels = useTicketPriorityLabels();
  if (countActiveFilters(filters) === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b bg-muted/20 px-4 py-1.5 text-[12px]">
      {filters.search.trim() ? (
        <span className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5">
          <span className="text-muted-foreground">搜索:</span>
          <span>{filters.search.trim()}</span>
          <button
            type="button"
            onClick={() => onChange({ ...filters, search: "" })}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </span>
      ) : null}
      {filters.runningOnly ? (
        <span className="inline-flex items-center gap-1 rounded-md border border-[var(--mc-brand)]/30 bg-[var(--mc-brand)]/10 px-2 py-0.5 text-[var(--mc-brand)]">
          <span>Agent 运行中</span>
          <button type="button" onClick={() => onChange({ ...filters, runningOnly: false })}>
            <X className="size-3" />
          </button>
        </span>
      ) : null}
      {filters.statuses.map((s) => (
        <span
          key={s}
          className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5"
        >
          <StatusIcon status={s} className="size-3" />
          <span>{statusLabel(s)}</span>
          <button
            type="button"
            onClick={() =>
              onChange({ ...filters, statuses: filters.statuses.filter((x) => x !== s) })
            }
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {filters.priorities.map((p) => (
        <span
          key={p}
          className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5"
        >
          <PriorityIcon priority={p} className="size-3" />
          <span>{priorityLabels[p]}</span>
          <button
            type="button"
            onClick={() =>
              onChange({ ...filters, priorities: filters.priorities.filter((x) => x !== p) })
            }
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {filters.assigneeIds.map((id) => {
        const bot = bots.find((b) => b.id === id);
        return (
          <span
            key={id}
            className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5"
          >
            {bot ? <TicketBotAvatar bot={bot} size={14} /> : null}
            <span>{id === "__unassigned__" ? "未分配" : (bot?.name ?? id)}</span>
            <button
              type="button"
              onClick={() =>
                onChange({
                  ...filters,
                  assigneeIds: filters.assigneeIds.filter((x) => x !== id),
                })
              }
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}
      {filters.labels.map((label) => (
        <span
          key={label}
          className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5"
        >
          <span>#{label}</span>
          <button
            type="button"
            onClick={() =>
              onChange({ ...filters, labels: filters.labels.filter((x) => x !== label) })
            }
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {filters.projectIds.map((pid) => {
        const proj = projects.find((p) => p.id === pid);
        return (
          <span
            key={pid}
            className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5"
          >
            {proj ? (
              <FolderKanban className="size-3" style={{ color: proj.color }} />
            ) : (
              <Folder className="size-3 text-muted-foreground" />
            )}
            <span>{pid === "__none__" ? "无项目" : (proj?.name ?? pid)}</span>
            <button
              type="button"
              onClick={() =>
                onChange({
                  ...filters,
                  projectIds: filters.projectIds.filter((x) => x !== pid),
                })
              }
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}
      {Object.entries(filters.customProperties)
        .filter(([, val]) => Boolean(val))
        .map(([key, val]) => {
          const prop = properties.find((p) => p.key === key);
          const displayVal =
            prop?.type === "checkbox" ? (val === "true" ? "是" : "否") : val;
          return (
            <span
              key={key}
              className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5"
            >
              <span className="text-muted-foreground">{prop?.name ?? key}:</span>
              <span>{displayVal}</span>
              <button
                type="button"
                onClick={() => {
                  const nextProps = { ...filters.customProperties };
                  delete nextProps[key];
                  onChange({ ...filters, customProperties: nextProps });
                }}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          );
        })}
    </div>
  );
}

/** Multica fixed-bottom batch action toolbar for multi-selected tickets. */
export function BatchActionToolbar({
  selectedIds,
  bots,
  busy,
  onBatchUpdate,
  onBatchDelete,
  onClear,
}: {
  selectedIds: string[];
  bots: Bot[];
  busy: boolean;
  onBatchUpdate: (patch: {
    status?: TicketStatus;
    priority?: TicketPriority;
    assigneeBotId?: string | null;
    projectId?: string | null;
  }) => void;
  onBatchDelete: () => void;
  onClear: () => void;
}) {
  const { columnKeys, statusLabel, projects } = useBoardWorkflow();
  const priorityLabels = useTicketPriorityLabels();
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (selectedIds.length === 0) return null;

  return (
    <>
      <div
        className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1.5 rounded-xl border bg-background px-3 py-2 text-[12px]"
        style={{ boxShadow: "var(--mc-floating-shadow)" }}
      >
        <span className="mr-1 font-medium tabular-nums">已选 {selectedIds.length} 项</span>

        {/* Batch Status */}
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                disabled={busy}
                className="rounded-md border px-2 py-1 hover:bg-muted"
              />
            }
          >
            改状态
          </PopoverTrigger>
          <PopoverContent align="center" side="top" className="w-40 p-1">
            {columnKeys.map((s) => (
              <button
                key={s}
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted"
                onClick={() => onBatchUpdate({ status: s })}
              >
                <StatusIcon status={s} className="size-3.5" />
                <span>{statusLabel(s)}</span>
              </button>
            ))}
          </PopoverContent>
        </Popover>

        {/* Batch Priority */}
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                disabled={busy}
                className="rounded-md border px-2 py-1 hover:bg-muted"
              />
            }
          >
            改优先级
          </PopoverTrigger>
          <PopoverContent align="center" side="top" className="w-36 p-1">
            {(["urgent", "high", "normal", "low"] as TicketPriority[]).map((p) => (
              <button
                key={p}
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted"
                onClick={() => onBatchUpdate({ priority: p })}
              >
                <PriorityIcon priority={p} className="size-3.5" />
                <span>{priorityLabels[p]}</span>
              </button>
            ))}
          </PopoverContent>
        </Popover>

        {/* Batch Assignee */}
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                disabled={busy}
                className="rounded-md border px-2 py-1 hover:bg-muted"
              />
            }
          >
            指派负责人
          </PopoverTrigger>
          <PopoverContent align="center" side="top" className="w-44 p-1">
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] text-muted-foreground hover:bg-muted"
              onClick={() => onBatchUpdate({ assigneeBotId: null })}
            >
              <TicketBotAvatar size={16} />
              <span>未分配</span>
            </button>
            {bots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted"
                onClick={() => onBatchUpdate({ assigneeBotId: bot.id })}
              >
                <TicketBotAvatar bot={bot} size={16} />
                <span className="truncate">{bot.name}</span>
              </button>
            ))}
          </PopoverContent>
        </Popover>

        {/* Batch Project */}
        {projects.length > 0 ? (
          <Popover>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  disabled={busy}
                  className="rounded-md border px-2 py-1 hover:bg-muted"
                />
              }
            >
              移至项目
            </PopoverTrigger>
            <PopoverContent align="center" side="top" className="w-44 p-1">
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] text-muted-foreground hover:bg-muted"
                onClick={() => onBatchUpdate({ projectId: null })}
              >
                <Folder className="size-3.5 shrink-0" />
                <span>无项目</span>
              </button>
              {projects.map((proj) => (
                <button
                  key={proj.id}
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted"
                  onClick={() => onBatchUpdate({ projectId: proj.id })}
                >
                  <FolderKanban className="size-3.5 shrink-0" style={{ color: proj.color }} />
                  <span className="truncate">{proj.name}</span>
                </button>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}

        <button
          type="button"
          disabled={busy}
          onClick={() => setConfirmDelete(true)}
          className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-destructive hover:bg-destructive/10"
        >
          <Trash2 className="size-3.5" />
          <span>删除</span>
        </button>

        <button
          type="button"
          onClick={onClear}
          className="ml-1 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          title="取消选择"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除 {selectedIds.length} 张工单？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后工单及其评论无法恢复，正在运行中的任务也会被立即停止。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmDelete(false);
                onBatchDelete();
              }}
            >
              确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Multica-style issue creation dialog with status/priority/assignee/dueDate/labels/parent. */
export function CreateTicketModal({
  open,
  onOpenChange,
  bots,
  tickets,
  defaults,
  submitting,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: Bot[];
  tickets: Ticket[];
  defaults?: {
    status?: TicketStatus;
    assigneeBotId?: string | null;
    parentTicketId?: string | null;
    projectId?: string | null;
  };
  submitting: boolean;
  onSubmit: (payload: {
    title: string;
    description?: string;
    status: TicketStatus;
    priority: TicketPriority;
    permissionMode: TicketPermissionMode | null;
    assigneeBotId: string | null;
    dueDate: string | null;
    labels: string[];
    projectId?: string | null;
    parentTicketId: string | null;
  }) => void;
}) {
  const { handlerBotId, isCompleted, projects } = useBoardWorkflow();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<TicketStatus>(defaults?.status ?? "todo");
  const [priority, setPriority] = useState<TicketPriority>("normal");
  const [permissionMode, setPermissionMode] = useState<TicketPermissionMode | null>(null);
  const [assigneeBotId, setAssigneeBotId] = useState<string | null>(
    defaults?.assigneeBotId !== undefined ? defaults.assigneeBotId : (bots[0]?.id ?? null),
  );
  const stepHandlerId = handlerBotId(status);
  const stepHandlerBot = stepHandlerId ? bots.find((b) => b.id === stepHandlerId) : undefined;
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [labels, setLabels] = useState<string[]>([]);
  const [projectId, setProjectId] = useState<string | null>(defaults?.projectId ?? null);
  const [parentTicketId, setParentTicketId] = useState<string | null>(
    defaults?.parentTicketId ?? null,
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    onSubmit({
      title: cleanTitle,
      description: description.trim() || undefined,
      status,
      priority,
      permissionMode,
      assigneeBotId,
      dueDate,
      labels,
      ...(projectId ? { projectId } : {}),
      parentTicketId,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl overflow-hidden p-0">
        <DialogHeader className="border-b px-5 py-3.5">
          <DialogTitle className="text-[14px] font-semibold">
            {parentTicketId ? "新建子工单" : "新建工单"}
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 p-5">
          <Input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="工单标题..."
            className="border-0 px-0 text-[16px] font-medium shadow-none focus-visible:ring-0"
          />
          <Textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="补充需求说明、验收标准或上下文（支持 Markdown）..."
            rows={4}
            className="resize-none text-[13px]"
          />

          {/* Multica styled property pills row (zero native selects) */}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <StatusPicker
              value={status}
              bots={bots}
              onChange={setStatus}
              className="border border-border/70 bg-muted/30"
            />
            <PriorityPicker
              value={priority}
              showLabel
              onChange={setPriority}
              className="border border-border/70 bg-muted/30 px-2"
            />
            <AssigneePicker
              value={assigneeBotId}
              bots={bots}
              onChange={setAssigneeBotId}
              className="border border-border/70 bg-muted/30 px-2 py-1"
            />
            <div className="inline-flex h-7 items-center rounded-md border border-border/70 bg-muted/30 px-1">
              <DueDatePicker value={dueDate} status={status} onChange={setDueDate} />
            </div>
            <ParentTicketPicker
              value={parentTicketId}
              tickets={tickets.filter((t) => !t.parentTicketId)}
              onChange={setParentTicketId}
              className="max-w-[180px] border border-border/70 bg-muted/30"
            />
            <PermissionModePicker
              value={permissionMode}
              onChange={setPermissionMode}
              className="border-border/70 bg-muted/30"
            />
            {projects.length > 0 ? (
              <CompactSelect<string>
                ariaLabel="所属项目"
                value={projectId ?? "__none__"}
                onChange={(v) => setProjectId(v === "__none__" ? null : v)}
                className="h-7 rounded-md border-border/70 bg-muted/30 px-2 text-[12px]"
                options={[
                  { value: "__none__", label: "无项目" },
                  ...projects.map((p) => ({ value: p.id, label: p.name })),
                ]}
              />
            ) : null}
          </div>

          <LabelCatalogPicker
            value={labels}
            onChange={setLabels}
            placeholder="选择预设标签或输入新标签回车..."
          />

          <div className="flex items-center justify-between border-t pt-3">
            <span className="text-[11px] text-muted-foreground">
              {status === "backlog"
                ? "放入 Backlog 不会自动触发 Agent 执行"
                : isCompleted(status)
                  ? "创建为已完成/已取消状态不会触发 Agent 执行"
                  : assigneeBotId
                    ? "创建后将自动唤醒负责 Bot 在独立工单线程中执行"
                    : stepHandlerBot
                      ? `未指定负责人时，创建后将按工作流自动交给 ${stepHandlerBot.name}`
                      : "未指定负责人时仅创建工单"}
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={!title.trim() || submitting}>
                <Check className="mr-1 size-3.5" />
                创建工单
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
