import type {
  Bot,
  Ticket,
  TicketPermissionMode,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import { TICKET_PRIORITIES } from "@rakazo/contracts";
import {
  Checkbox,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
} from "lucide-react";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { useTicketPriorityLabels } from "../ticket-priority";
import { useBoardWorkflow } from "./workflow-context";
import {
  AgentWorkingIndicator,
  AssigneePicker,
  DueDatePicker,
  LabelChip,
  PriorityIcon,
  PriorityPicker,
  ProgressRing,
  ProjectChip,
  ProjectPicker,
  StatusIcon,
  StatusPicker,
  TicketBotAvatar,
} from "./board-icons";
import type { BoardDisplayPrefs, CardPropertyKey } from "./board-state";
import { exportTicketsCsv } from "./board-state";

const DRAG_MIME = "application/x-rakazo-ticket";

export type TicketPatch = {
  id: string;
  title?: string;
  status?: TicketStatus;
  priority?: TicketPriority;
  permissionMode?: TicketPermissionMode | null;
  assigneeBotId?: string | null;
  dueDate?: string | null;
  labels?: string[];
  customProperties?: Record<string, string | number | boolean | null>;
  projectId?: string | null;
  parentTicketId?: string | null;
  position?: number;
};

export interface SharedViewProps {
  tickets: Ticket[];
  allTickets: Ticket[];
  bots: Bot[];
  prefs: BoardDisplayPrefs;
  selectedIds: string[];
  onToggleSelect: (id: string, shiftKey?: boolean) => void;
  onSelectMany: (ids: string[]) => void;
  onOpenTicket: (ticket: Ticket, peek?: boolean) => void;
  onUpdateTicket: (patch: TicketPatch) => void;
  onQuickCreate: (defaults: {
    status?: TicketStatus;
    assigneeBotId?: string | null;
    parentTicketId?: string | null;
  }) => void;
  onHideStatus: (status: TicketStatus) => void;
  onHoverCard?: (ticketId: string | null) => void;
}

function MulticaBoardCard({
  ticket,
  bot,
  bots,
  cardProperties,
  onOpen,
  onPeek,
  onUpdate,
  onDragStart,
  onDragEnd,
  onHover,
}: {
  ticket: Ticket;
  bot?: Bot;
  bots: Bot[];
  cardProperties: CardPropertyKey[];
  onOpen: () => void;
  onPeek: () => void;
  onUpdate: (patch: TicketPatch) => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onHover?: (hovering: boolean) => void;
}) {
  const { properties } = useBoardWorkflow();
  const show = (key: CardPropertyKey) => cardProperties.includes(key);
  const labels = ticket.labels ?? [];
  const subTotal = ticket.subIssueCount ?? 0;
  const subDone = ticket.subIssueDoneCount ?? 0;
  const commentCount = ticket.commentCount ?? 0;
  const customPropBadges = show("customProperties")
    ? properties
        .map((prop) => {
          const val = ticket.customProperties?.[prop.key];
          if (val === undefined || val === null || val === "") return null;
          if (prop.type === "checkbox") {
            return { key: prop.key, name: prop.name, display: val ? "是" : "否", color: undefined };
          }
          const opt =
            prop.type === "select"
              ? prop.options.find((o) => o.label === String(val))
              : undefined;
          return { key: prop.key, name: prop.name, display: String(val), color: opt?.color };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
    : [];

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={`board-card-${ticket.id}`}
      draggable
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onMouseEnter={() => onHover?.(true)}
      onMouseLeave={() => onHover?.(false)}
      onClick={(e) => {
        if (e.shiftKey) {
          onPeek();
        } else {
          onOpen();
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") onOpen();
        if (e.key === " ") {
          e.preventDefault();
          onPeek();
        }
      }}
      className="group relative flex w-full cursor-pointer flex-col rounded-[8px] border-[0.5px] px-2.5 py-3 text-left transition-colors hover:border-foreground/15 focus-visible:outline-2 focus-visible:outline-ring"
      style={{
        backgroundColor: "var(--mc-board-card)",
        borderColor: "var(--mc-board-card-border)",
        boxShadow: "var(--mc-surface-shadow)",
      }}
    >
      {/* Row 1: Priority + Ref + Working indicator / Peek button */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1">
          {show("priority") ? (
            <PriorityPicker
              value={ticket.priority}
              onChange={(priority) => onUpdate({ id: ticket.id, priority })}
              className="-ml-1 size-5 justify-center p-0"
            />
          ) : null}
          <span className="truncate text-[12px] font-medium text-muted-foreground">
            {ticket.ref}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <AgentWorkingIndicator run={ticket.activeRun} bot={bot} compact />
          <button
            type="button"
            title="快速预览 (Space)"
            onClick={(e) => {
              e.stopPropagation();
              onPeek();
            }}
            className="hidden rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground group-hover:inline-flex"
          >
            <Eye className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Row 2: Title + optional 1-line description */}
      <div className="mt-1 line-clamp-2 break-words text-[13.5px] leading-snug font-medium text-foreground">
        {ticket.title}
      </div>
      {show("description") && ticket.description?.trim() ? (
        <div className="mt-1 line-clamp-1 text-[12px] text-muted-foreground">
          {ticket.description.trim()}
        </div>
      ) : null}

      {/* Row 3: Project + Labels + Custom Properties */}
      {(show("project") && ticket.projectId) ||
      (show("labels") && labels.length > 0) ||
      customPropBadges.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {show("project") && ticket.projectId ? (
            <ProjectChip projectId={ticket.projectId} />
          ) : null}
          {show("labels")
            ? labels.slice(0, 2).map((label) => <LabelChip key={label} label={label} />)
            : null}
          {show("labels") && labels.length > 2 ? (
            <span className="text-[11px] text-muted-foreground">+{labels.length - 2}</span>
          ) : null}
          {customPropBadges.slice(0, 2).map((item) => (
            <span
              key={item.key}
              className="inline-flex max-w-[130px] items-center gap-1 rounded-[4px] border border-border/60 bg-muted/40 px-1.5 py-0.5 text-[10.5px] leading-tight text-muted-foreground"
              title={`${item.name}: ${item.display}`}
            >
              {item.color ? (
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: item.color }}
                />
              ) : null}
              <span className="truncate">
                {item.name}: {item.display}
              </span>
            </span>
          ))}
        </div>
      ) : null}

      {/* Row 4: Meta row (Assignee left; DueDate + SubIssues + Comments right) */}
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          {show("assignee") ? (
            <AssigneePicker
              value={ticket.assigneeBotId}
              bots={bots}
              showName={!show("dueDate") || !ticket.dueDate}
              onChange={(assigneeBotId) => onUpdate({ id: ticket.id, assigneeBotId })}
              className="-ml-1.5"
            />
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          {show("dueDate") && ticket.dueDate ? (
            <DueDatePicker
              value={ticket.dueDate}
              status={ticket.status}
              compact
              onChange={(dueDate) => onUpdate({ id: ticket.id, dueDate })}
            />
          ) : null}
          {show("subIssues") && subTotal > 0 ? (
            <span
              className="inline-flex items-center gap-1 tabular-nums"
              title={`子工单 ${subDone}/${subTotal}`}
            >
              <ProgressRing done={subDone} total={subTotal} />
              <span>
                {subDone}/{subTotal}
              </span>
            </span>
          ) : null}
          {show("comments") && commentCount > 0 ? (
            <span className="inline-flex items-center gap-0.5 tabular-nums">
              <MessageSquare className="size-3" />
              <span>{commentCount}</span>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** 1. Multica Kanban Board View */
export function MulticaBoardView({
  tickets,
  bots,
  prefs,
  onOpenTicket,
  onUpdateTicket,
  onQuickCreate,
  onHideStatus,
  onHoverCard,
}: SharedViewProps) {
  const { columnKeys, statusLabel, handlerBotId, isCompleted } = useBoardWorkflow();
  const priorityLabels = useTicketPriorityLabels();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropColKey, setDropColKey] = useState<string | null>(null);
  const [hideEmptyCols, setHideEmptyCols] = useState(false);
  const colRefs = useRef<Record<string, HTMLElement | null>>({});

  const visibleStatuses = columnKeys.filter((s) => !prefs.hiddenStatuses.includes(s));

  type BoardColumnSpec = {
    key: string;
    label: string;
    icon?: React.ReactNode;
    handoffBot?: Bot;
    items: Ticket[];
    onDropTicket: (ticketId: string) => void;
    onCreate: () => void;
    onHide?: () => void;
  };

  let columns: BoardColumnSpec[] = [];
  if (prefs.groupBy === "assignee") {
    columns = [
      {
        key: "__unassigned__",
        label: "未分配",
        icon: <TicketBotAvatar size={16} />,
        items: tickets.filter((t) => !t.assigneeBotId),
        onDropTicket: (id) => onUpdateTicket({ id, assigneeBotId: null }),
        onCreate: () => onQuickCreate({ assigneeBotId: null }),
      },
      ...bots.map((bot) => ({
        key: bot.id,
        label: bot.name,
        icon: <TicketBotAvatar bot={bot} size={16} />,
        items: tickets.filter((t) => t.assigneeBotId === bot.id),
        onDropTicket: (id: string) => onUpdateTicket({ id, assigneeBotId: bot.id }),
        onCreate: () => onQuickCreate({ assigneeBotId: bot.id }),
      })),
    ];
  } else if (prefs.groupBy === "priority") {
    columns = (["urgent", "high", "normal", "low"] as TicketPriority[]).map((priority) => ({
      key: priority,
      label: priorityLabels[priority],
      icon: <PriorityIcon priority={priority} className="size-3.5" />,
      items: tickets.filter((t) => t.priority === priority),
      onDropTicket: (id) => onUpdateTicket({ id, priority }),
      onCreate: () => onQuickCreate({ status: "todo" }),
    }));
  } else {
    columns = visibleStatuses.map((status) => {
      const handoffId = handlerBotId(status);
      const colItems = tickets.filter((t) => t.status === status);
      if (isCompleted(status) && prefs.sortBy === "position") {
        colItems.sort(
          (a, b) =>
            new Date(b.completedAt ?? b.updatedAt).getTime() -
            new Date(a.completedAt ?? a.updatedAt).getTime(),
        );
      }
      return {
        key: status,
        label: statusLabel(status),
        icon: <StatusIcon status={status} className="size-3.5" />,
        handoffBot: handoffId ? bots.find((b) => b.id === handoffId) : undefined,
        items: colItems,
        onDropTicket: (id) => onUpdateTicket({ id, status }),
        onCreate: () => onQuickCreate({ status }),
        onHide: () => onHideStatus(status),
      };
    });
  }

  const displayedColumns = hideEmptyCols
    ? columns.filter((col) => col.items.length > 0)
    : columns;
  const finalColumns = displayedColumns.length > 0 ? displayedColumns : columns;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Column quick-jump & empty-column toggle bar so off-screen columns (e.g. 完成) are immediately discoverable */}
      <div
        data-testid="board-column-nav"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/80 px-4 py-1.5"
      >
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {columns.map((col) => {
            const hasItems = col.items.length > 0;
            return (
              <button
                key={col.key}
                type="button"
                data-testid={`board-col-jump-${col.key}`}
                onClick={() => {
                  if (hideEmptyCols && !hasItems) setHideEmptyCols(false);
                  requestAnimationFrame(() => {
                    colRefs.current[col.key]?.scrollIntoView({
                      behavior: "smooth",
                      inline: "center",
                      block: "nearest",
                    });
                  });
                }}
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] transition-colors ${
                  hasItems
                    ? "bg-muted/80 font-medium text-foreground hover:bg-muted"
                    : "text-muted-foreground/75 hover:bg-muted/50 hover:text-foreground"
                }`}
              >
                {col.icon}
                <span>{col.label}</span>
                <span
                  className={`tabular-nums text-[11px] ${
                    hasItems ? "text-foreground/80" : "text-muted-foreground/60"
                  }`}
                >
                  {col.items.length}
                </span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          data-testid="board-toggle-empty-columns"
          onClick={() => setHideEmptyCols((v) => !v)}
          className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] transition-colors ${
            hideEmptyCols
              ? "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300"
              : "border-border/70 bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
        >
          <span>{hideEmptyCols ? "显示空列" : "隐藏空列"}</span>
        </button>
      </div>

      <div
        data-testid="board-columns"
        className="flex min-h-0 flex-1 items-start gap-4 overflow-x-auto p-4"
      >
        {finalColumns.map((col) => {
          const isOver = dropColKey === col.key && draggedId !== null;
          return (
            <section
              key={col.key}
              ref={(el) => {
                colRefs.current[col.key] = el;
              }}
              aria-label={col.label}
              className={`flex max-h-full w-[280px] shrink-0 flex-col rounded-[12px] p-2 transition-colors ${
                isOver ? "ring-1 ring-[var(--mc-brand)]/50" : ""
              }`}
              style={{ backgroundColor: "var(--mc-board-column)" }}
              onDragOver={(e) => {
                if (!draggedId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setDropColKey(col.key);
              }}
              onDragLeave={(e) => {
                if (
                  !(e.relatedTarget instanceof Node) ||
                  !e.currentTarget.contains(e.relatedTarget)
                ) {
                  setDropColKey((curr) => (curr === col.key ? null : curr));
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              const id = e.dataTransfer.getData(DRAG_MIME) || draggedId;
              setDraggedId(null);
              setDropColKey(null);
              if (id) col.onDropTicket(id);
            }}
          >
            {/* Column Header */}
            <div className="mb-2 flex items-center justify-between px-1.5 py-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {col.icon}
                <h2 className="truncate text-[12px] font-semibold text-foreground">{col.label}</h2>
                <span className="text-[12px] tabular-nums text-muted-foreground">
                  {col.items.length}
                </span>
                {col.handoffBot ? (
                  <span
                    title={`移入此列时自动交给 ${col.handoffBot.name}`}
                    className="inline-flex min-w-0 items-center gap-1 rounded-full bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground ring-1 ring-border/60"
                  >
                    <TicketBotAvatar bot={col.handoffBot} size={12} />
                    <span className="max-w-16 truncate">{col.handoffBot.name}</span>
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-0.5">
                {col.onHide ? (
                  <Popover>
                    <PopoverTrigger
                      render={
                        <button
                          type="button"
                          title="列操作"
                          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                        />
                      }
                    >
                      <MoreHorizontal className="size-3.5" />
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-36 p-1">
                      <button
                        type="button"
                        onClick={col.onHide}
                        className="w-full rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-muted"
                      >
                        隐藏此列
                      </button>
                    </PopoverContent>
                  </Popover>
                ) : null}
                <button
                  type="button"
                  title={`在「${col.label}」新建工单`}
                  onClick={col.onCreate}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                </button>
              </div>
            </div>

            {/* Cards Stack */}
            <div className="rk-scroll flex min-h-[48px] flex-col gap-2 overflow-y-auto pb-1">
              {col.items.map((ticket) => (
                <MulticaBoardCard
                  key={ticket.id}
                  ticket={ticket}
                  bot={bots.find((b) => b.id === ticket.assigneeBotId)}
                  bots={bots}
                  cardProperties={prefs.cardProperties}
                  onOpen={() => onOpenTicket(ticket, false)}
                  onPeek={() => onOpenTicket(ticket, true)}
                  onUpdate={onUpdateTicket}
                  onHover={(h) => onHoverCard?.(h ? ticket.id : null)}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData(DRAG_MIME, ticket.id);
                    setDraggedId(ticket.id);
                  }}
                  onDragEnd={() => {
                    setDraggedId(null);
                    setDropColKey(null);
                  }}
                />
              ))}
            </div>
          </section>
        );
      })}
      </div>
    </div>
  );
}

/** 2. Multica List View (Linear-style grouped compact rows) */
export function MulticaListView({
  tickets,
  bots,
  prefs,
  selectedIds,
  onToggleSelect,
  onOpenTicket,
  onUpdateTicket,
  onQuickCreate,
}: SharedViewProps) {
  const { columnKeys, statusLabel } = useBoardWorkflow();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const visibleStatuses = columnKeys.filter((s) => !prefs.hiddenStatuses.includes(s));

  return (
    <div className="mx-auto max-w-6xl space-y-3 p-4">
      {visibleStatuses.map((status) => {
        const items = tickets.filter((t) => t.status === status);
        const isCollapsed = Boolean(collapsed[status]);
        return (
          <div key={status} className="overflow-hidden rounded-lg border bg-background">
            <div className="flex items-center justify-between bg-muted/40 px-3 py-2">
              <button
                type="button"
                onClick={() => setCollapsed((c) => ({ ...c, [status]: !c[status] }))}
                className="flex items-center gap-2 text-[12px] font-semibold"
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3.5 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                )}
                <StatusIcon status={status} />
                <span>{statusLabel(status)}</span>
                <span className="font-normal tabular-nums text-muted-foreground">
                  {items.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onQuickCreate({ status })}
                className="inline-flex size-6 items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground"
              >
                <Plus className="size-3.5" />
              </button>
            </div>
            {!isCollapsed && items.length > 0 ? (
              <div className="divide-y">
                {items.map((ticket) => {
                  const checked = selectedIds.includes(ticket.id);
                  const bot = bots.find((b) => b.id === ticket.assigneeBotId);
                  return (
                    <div
                      key={ticket.id}
                      onClick={(e) => onOpenTicket(ticket, e.shiftKey)}
                      className={`group flex cursor-pointer items-center gap-2.5 px-3 py-2 text-[13px] hover:bg-muted/40 ${
                        checked ? "bg-[var(--mc-brand)]/5" : ""
                      }`}
                    >
                      <div
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleSelect(ticket.id, e.shiftKey);
                        }}
                      >
                        <Checkbox checked={checked} />
                      </div>
                      <PriorityPicker
                        value={ticket.priority}
                        onChange={(priority) => onUpdateTicket({ id: ticket.id, priority })}
                      />
                      <span className="w-16 shrink-0 text-[12px] text-muted-foreground">
                        {ticket.ref}
                      </span>
                      <StatusPicker
                        value={ticket.status}
                        showLabel={false}
                        onChange={(next) => onUpdateTicket({ id: ticket.id, status: next })}
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{ticket.title}</span>
                      <AgentWorkingIndicator run={ticket.activeRun} bot={bot} />
                      <ProjectPicker
                        value={ticket.projectId}
                        compact
                        onChange={(projectId) => onUpdateTicket({ id: ticket.id, projectId })}
                      />
                      {(ticket.labels ?? []).slice(0, 2).map((l) => (
                        <LabelChip key={l} label={l} />
                      ))}
                      {(ticket.subIssueCount ?? 0) > 0 ? (
                        <span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-muted-foreground">
                          <ProgressRing
                            done={ticket.subIssueDoneCount ?? 0}
                            total={ticket.subIssueCount ?? 0}
                          />
                          {ticket.subIssueDoneCount ?? 0}/{ticket.subIssueCount ?? 0}
                        </span>
                      ) : null}
                      <DueDatePicker
                        value={ticket.dueDate}
                        status={ticket.status}
                        compact
                        onChange={(dueDate) => onUpdateTicket({ id: ticket.id, dueDate })}
                      />
                      <AssigneePicker
                        value={ticket.assigneeBotId}
                        bots={bots}
                        onChange={(assigneeBotId) =>
                          onUpdateTicket({ id: ticket.id, assigneeBotId })
                        }
                      />
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** 3. Multica Table View (inline title edit, hierarchy, search toolbar, CSV export, multi-select) */
export function MulticaTableView({
  tickets,
  allTickets,
  bots,
  prefs,
  selectedIds,
  onToggleSelect,
  onSelectMany,
  onOpenTicket,
  onUpdateTicket,
  onQuickCreate,
}: SharedViewProps) {
  const { columnKeys, statusLabel, projects } = useBoardWorkflow();
  const hasProjects = projects.length > 0;
  const statusLabels = Object.fromEntries(columnKeys.map((k) => [k, statusLabel(k)]));
  const priorityLabels = useTicketPriorityLabels();
  const [tableSearch, setTableSearch] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const q = tableSearch.trim().toLowerCase();
  const visibleTickets = q
    ? tickets.filter((t) => `${t.ref} ${t.title} ${(t.labels ?? []).join(" ")}`.toLowerCase().includes(q))
    : tickets;

  const childrenByParent = new Map<string, Ticket[]>();
  for (const t of allTickets) {
    if (!t.parentTicketId) continue;
    const arr = childrenByParent.get(t.parentTicketId) ?? [];
    arr.push(t);
    childrenByParent.set(t.parentTicketId, arr);
  }

  const allSelected =
    visibleTickets.length > 0 && visibleTickets.every((t) => selectedIds.includes(t.id));

  const renderRow = (ticket: Ticket, depth = 0): ReactNode => {
    const checked = selectedIds.includes(ticket.id);
    const bot = bots.find((b) => b.id === ticket.assigneeBotId);
    const children = childrenByParent.get(ticket.id) ?? [];
    const isExpanded = Boolean(expandedParents[ticket.id]);
    const isEditing = editingId === ticket.id;

    return (
      <Fragment key={ticket.id}>
        <tr
          onClick={(e) => {
            if (isEditing) return;
            onOpenTicket(ticket, e.shiftKey);
          }}
          className={`group cursor-pointer border-b text-[13px] transition-colors hover:bg-muted/40 ${
            checked ? "bg-[var(--mc-brand)]/6" : ""
          }`}
        >
          <td
            className="w-10 px-3 py-2"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect(ticket.id, e.shiftKey);
            }}
          >
            <Checkbox checked={checked} />
          </td>
          <td className="min-w-[280px] px-3 py-2">
            <div
              className="flex items-center gap-1.5"
              style={{ paddingLeft: `${depth * 18}px` }}
            >
              {children.length > 0 ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpandedParents((prev) => ({ ...prev, [ticket.id]: !prev[ticket.id] }));
                  }}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted"
                >
                  {isExpanded ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                </button>
              ) : (
                <span className="inline-block w-4 shrink-0" />
              )}
              <span className="shrink-0 text-[12px] text-muted-foreground">{ticket.ref}</span>
              {isEditing ? (
                <Input
                  autoFocus
                  value={editingTitle}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditingTitle(e.target.value)}
                  onBlur={() => {
                    const clean = editingTitle.trim();
                    if (clean && clean !== ticket.title) {
                      onUpdateTicket({ id: ticket.id, title: clean });
                    }
                    setEditingId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    if (e.key === "Escape") setEditingId(null);
                  }}
                  className="h-7 flex-1 text-[13px]"
                />
              ) : (
                <span className="min-w-0 flex-1 truncate font-medium">{ticket.title}</span>
              )}
              <AgentWorkingIndicator run={ticket.activeRun} bot={bot} />
              {!isEditing ? (
                <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                  <button
                    type="button"
                    title="添加子工单"
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickCreate({ parentTicketId: ticket.id, status: "todo" });
                    }}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Plus className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="重命名"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditingId(ticket.id);
                      setEditingTitle(ticket.title);
                    }}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Pencil className="size-3" />
                  </button>
                </div>
              ) : null}
            </div>
          </td>
          <td className="w-36 px-3 py-2">
            <StatusPicker
              value={ticket.status}
              onChange={(status) => onUpdateTicket({ id: ticket.id, status })}
            />
          </td>
          <td className="w-28 px-3 py-2">
            <PriorityPicker
              value={ticket.priority}
              showLabel
              onChange={(priority) => onUpdateTicket({ id: ticket.id, priority })}
            />
          </td>
          <td className="w-40 px-3 py-2">
            <AssigneePicker
              value={ticket.assigneeBotId}
              bots={bots}
              onChange={(assigneeBotId) => onUpdateTicket({ id: ticket.id, assigneeBotId })}
            />
          </td>
          {hasProjects ? (
            <td className="w-36 px-3 py-2">
              <ProjectPicker
                value={ticket.projectId}
                onChange={(projectId) => onUpdateTicket({ id: ticket.id, projectId })}
              />
            </td>
          ) : null}
          <td className="w-28 px-3 py-2">
            <DueDatePicker
              value={ticket.dueDate}
              status={ticket.status}
              onChange={(dueDate) => onUpdateTicket({ id: ticket.id, dueDate })}
            />
          </td>
          <td className="w-44 px-3 py-2">
            <div className="flex flex-wrap gap-1">
              {(ticket.labels ?? []).slice(0, 2).map((l) => (
                <LabelChip key={l} label={l} />
              ))}
            </div>
          </td>
        </tr>
        {isExpanded ? children.map((child) => renderRow(child, depth + 1)) : null}
      </Fragment>
    );
  };

  const groups =
    prefs.groupBy === "none"
      ? [{ key: "all", label: "", items: visibleTickets.filter((t) => !t.parentTicketId) }]
      : columnKeys.filter((s) => !prefs.hiddenStatuses.includes(s)).map((status) => ({
          key: status,
          label: statusLabel(status),
          status,
          items: visibleTickets.filter((t) => t.status === status && !t.parentTicketId),
        }));

  return (
    <div className="flex h-full flex-col overflow-hidden p-4">
      {/* Table toolbar (Multica TableIssueSearch + CSV export) */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="relative w-72">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={tableSearch}
            onChange={(e) => setTableSearch(e.target.value)}
            placeholder="在表格中搜索..."
            className="h-8 pl-8 text-[12px]"
          />
        </div>
        <button
          type="button"
          onClick={() => exportTicketsCsv(visibleTickets, bots, statusLabels, priorityLabels)}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-2.5 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Download className="size-3.5" />
          <span>导出 CSV</span>
        </button>
      </div>

      <div className="rk-scroll min-h-0 flex-1 overflow-auto rounded-lg border bg-background">
        <table className="w-full min-w-[820px] border-collapse text-left">
          <thead className="sticky top-0 z-10 border-b bg-muted/60 text-[12px] text-muted-foreground backdrop-blur">
            <tr>
              <th className="w-10 px-3 py-2">
                <Checkbox
                  checked={allSelected}
                  onCheckedChange={(checked) =>
                    onSelectMany(checked ? visibleTickets.map((t) => t.id) : [])
                  }
                />
              </th>
              <th className="px-3 py-2 font-medium">工单</th>
              <th className="px-3 py-2 font-medium">状态</th>
              <th className="px-3 py-2 font-medium">优先级</th>
              <th className="px-3 py-2 font-medium">负责人</th>
              {hasProjects ? <th className="px-3 py-2 font-medium">项目</th> : null}
              <th className="px-3 py-2 font-medium">截止日期</th>
              <th className="px-3 py-2 font-medium">标签</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => {
              const isCollapsed = Boolean(collapsedGroups[group.key]);
              return (
                <Fragment key={group.key}>
                  {group.label ? (
                    <tr
                      className="border-b bg-muted/30 text-[12px] font-semibold"
                    >
                      <td colSpan={hasProjects ? 8 : 7} className="px-3 py-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedGroups((prev) => ({
                              ...prev,
                              [group.key]: !prev[group.key],
                            }))
                          }
                          className="flex items-center gap-1.5"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="size-3.5 text-muted-foreground" />
                          ) : (
                            <ChevronDown className="size-3.5 text-muted-foreground" />
                          )}
                          {"status" in group && group.status ? (
                            <StatusIcon status={group.status} />
                          ) : null}
                          <span>{group.label}</span>
                          <span className="font-normal tabular-nums text-muted-foreground">
                            {group.items.length}
                          </span>
                        </button>
                      </td>
                    </tr>
                  ) : null}
                  {!isCollapsed ? group.items.map((ticket) => renderRow(ticket, 0)) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 4. Multica Swimlane View (rows by Assignee or Parent Ticket, columns by Status) */
export function MulticaSwimlaneView({
  tickets,
  allTickets,
  bots,
  prefs,
  onOpenTicket,
  onUpdateTicket,
  onQuickCreate,
  onHoverCard,
}: SharedViewProps) {
  const { columnKeys, statusLabel } = useBoardWorkflow();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const visibleStatuses = columnKeys.filter((s) => !prefs.hiddenStatuses.includes(s));

  type Lane = {
    key: string;
    label: string;
    icon?: React.ReactNode;
    items: Ticket[];
    assigneeBotId?: string | null;
    parentTicketId?: string | null;
  };

  let lanes: Lane[] = [];
  if (prefs.swimlaneBy === "parent") {
    const parents = allTickets.filter((t) => !t.parentTicketId);
    lanes = [
      ...parents.map((parent) => ({
        key: parent.id,
        label: `${parent.ref} ${parent.title}`,
        icon: <StatusIcon status={parent.status} />,
        items: tickets.filter((t) => t.id === parent.id || t.parentTicketId === parent.id),
        parentTicketId: parent.id,
      })),
    ];
  } else {
    lanes = [
      ...bots.map((bot) => ({
        key: bot.id,
        label: bot.name,
        icon: <TicketBotAvatar bot={bot} size={18} />,
        items: tickets.filter((t) => t.assigneeBotId === bot.id),
        assigneeBotId: bot.id,
      })),
      {
        key: "__unassigned__",
        label: "未分配",
        icon: <TicketBotAvatar size={18} />,
        items: tickets.filter((t) => !t.assigneeBotId),
        assigneeBotId: null,
      },
    ];
  }

  return (
    <div className="rk-scroll h-full overflow-auto p-4">
      <div className="min-w-max space-y-4">
        {/* Sticky status column header row */}
        <div className="flex gap-3 pl-[180px]">
          {visibleStatuses.map((status) => (
            <div
              key={status}
              className="flex w-[250px] shrink-0 items-center gap-1.5 px-2 text-[12px] font-semibold"
            >
              <StatusIcon status={status} />
              <span>{statusLabel(status)}</span>
            </div>
          ))}
        </div>

        {lanes.map((lane) => (
          <div key={lane.key} className="flex items-stretch gap-3 rounded-xl border bg-muted/15 p-2">
            {/* Lane label */}
            <div className="flex w-[168px] shrink-0 flex-col justify-between p-2">
              <div className="flex items-center gap-2">
                {lane.icon}
                <span className="truncate text-[13px] font-semibold">{lane.label}</span>
              </div>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {lane.items.length} 张工单
              </span>
            </div>

            {visibleStatuses.map((status) => {
              const cellItems = lane.items.filter((t) => t.status === status);
              return (
                <div
                  key={status}
                  className="flex min-h-[84px] w-[250px] shrink-0 flex-col gap-2 rounded-lg p-1.5"
                  style={{ backgroundColor: "var(--mc-board-column)" }}
                  onDragOver={(e) => {
                    if (!draggedId) return;
                    e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const id = e.dataTransfer.getData(DRAG_MIME) || draggedId;
                    setDraggedId(null);
                    if (!id) return;
                    onUpdateTicket({
                      id,
                      status,
                      ...(prefs.swimlaneBy === "assignee"
                        ? { assigneeBotId: lane.assigneeBotId ?? null }
                        : {}),
                    });
                  }}
                >
                  {cellItems.map((ticket) => (
                    <MulticaBoardCard
                      key={ticket.id}
                      ticket={ticket}
                      bot={bots.find((b) => b.id === ticket.assigneeBotId)}
                      bots={bots}
                      cardProperties={prefs.cardProperties}
                      onOpen={() => onOpenTicket(ticket, false)}
                      onPeek={() => onOpenTicket(ticket, true)}
                      onUpdate={onUpdateTicket}
                      onHover={(h) => onHoverCard?.(h ? ticket.id : null)}
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData(DRAG_MIME, ticket.id);
                        setDraggedId(ticket.id);
                      }}
                      onDragEnd={() => setDraggedId(null)}
                    />
                  ))}
                  <button
                    type="button"
                    onClick={() =>
                      onQuickCreate({
                        status,
                        assigneeBotId: lane.assigneeBotId,
                        parentTicketId: lane.parentTicketId,
                      })
                    }
                    className="flex items-center justify-center rounded-md py-1 text-[11px] text-muted-foreground/70 hover:bg-foreground/5 hover:text-foreground"
                  >
                    <Plus className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
