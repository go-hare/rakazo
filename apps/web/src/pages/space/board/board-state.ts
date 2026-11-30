import type {
  BoardWorkflow,
  Bot,
  Ticket,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import {
  isTicketCompletedStatus,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from "@rakazo/contracts";

export type BoardViewMode = "board" | "list" | "table" | "swimlane";
export type BoardGroupBy = "status" | "assignee" | "priority" | "none";
export type SwimlaneGroupBy = "assignee" | "parent";
export type BoardSortBy =
  | "position"
  | "priority"
  | "updated_at"
  | "created_at"
  | "due_date"
  | "title";
export type BoardSortDir = "asc" | "desc";

export type CardPropertyKey =
  | "priority"
  | "description"
  | "assignee"
  | "dueDate"
  | "project"
  | "labels"
  | "customProperties"
  | "subIssues"
  | "comments";

export const ALL_CARD_PROPERTIES: CardPropertyKey[] = [
  "priority",
  "description",
  "assignee",
  "dueDate",
  "project",
  "labels",
  "customProperties",
  "subIssues",
  "comments",
];

export const DEFAULT_CARD_PROPERTIES: CardPropertyKey[] = [
  "priority",
  "assignee",
  "dueDate",
  "project",
  "labels",
  "subIssues",
];

export interface BoardFilters {
  search: string;
  statuses: TicketStatus[];
  priorities: TicketPriority[];
  assigneeIds: string[]; // "__unassigned__" represents unassigned
  labels: string[];
  projectIds: string[]; // "__none__" represents no project
  customProperties: Record<string, string>; // key -> stringified expected value
  runningOnly: boolean;
}

export const EMPTY_BOARD_FILTERS: BoardFilters = {
  search: "",
  statuses: [],
  priorities: [],
  assigneeIds: [],
  labels: [],
  projectIds: [],
  customProperties: {},
  runningOnly: false,
};

export interface BoardDisplayPrefs {
  viewMode: BoardViewMode;
  groupBy: BoardGroupBy;
  swimlaneBy: SwimlaneGroupBy;
  sortBy: BoardSortBy;
  sortDir: BoardSortDir;
  showSubIssues: boolean;
  hiddenStatuses: TicketStatus[];
  cardProperties: CardPropertyKey[];
}

export const DEFAULT_DISPLAY_PREFS: BoardDisplayPrefs = {
  viewMode: "board",
  groupBy: "status",
  swimlaneBy: "assignee",
  sortBy: "position",
  sortDir: "asc",
  showSubIssues: true,
  hiddenStatuses: ["closed"],
  cardProperties: DEFAULT_CARD_PROPERTIES,
};

export const PRIORITY_RANK: Record<TicketPriority, number> = {
  urgent: 4,
  high: 3,
  normal: 2,
  low: 1,
};

export const STATUS_RANK: Record<TicketStatus, number> = Object.fromEntries(
  TICKET_STATUSES.map((s, idx) => [s, idx]),
) as Record<TicketStatus, number>;

export function countActiveFilters(filters: BoardFilters): number {
  let n = 0;
  if (filters.search.trim()) n += 1;
  if (filters.statuses.length > 0) n += 1;
  if (filters.priorities.length > 0) n += 1;
  if (filters.assigneeIds.length > 0) n += 1;
  if (filters.labels.length > 0) n += 1;
  if (filters.projectIds.length > 0) n += 1;
  for (const val of Object.values(filters.customProperties)) {
    if (val) n += 1;
  }
  if (filters.runningOnly) n += 1;
  return n;
}

export function isTicketOverdue(
  ticket: Pick<Ticket, "dueDate" | "status">,
  workflow?: BoardWorkflow | null,
): boolean {
  if (!ticket.dueDate || isTicketCompletedStatus(ticket.status, workflow)) return false;
  const due = new Date(ticket.dueDate);
  if (Number.isNaN(due.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return due.getTime() < today.getTime();
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function filterAndSortTickets(
  tickets: Ticket[],
  filters: BoardFilters,
  prefs: Pick<BoardDisplayPrefs, "showSubIssues" | "sortBy" | "sortDir">,
): Ticket[] {
  const q = filters.search.trim().toLowerCase();
  const filtered = tickets.filter((ticket) => {
    if (!prefs.showSubIssues && ticket.parentTicketId) return false;
    if (filters.runningOnly && !ticket.activeRun) return false;
    if (filters.statuses.length > 0 && !filters.statuses.includes(ticket.status)) return false;
    if (filters.priorities.length > 0 && !filters.priorities.includes(ticket.priority)) return false;
    if (filters.assigneeIds.length > 0) {
      const key = ticket.assigneeBotId ?? "__unassigned__";
      if (!filters.assigneeIds.includes(key)) return false;
    }
    if (filters.labels.length > 0) {
      const lowerLabels = (ticket.labels ?? []).map((l) => l.toLowerCase());
      if (!filters.labels.some((target) => lowerLabels.includes(target.toLowerCase()))) return false;
    }
    if (filters.projectIds.length > 0) {
      const key = ticket.projectId ?? "__none__";
      if (!filters.projectIds.includes(key)) return false;
    }
    const propEntries = Object.entries(filters.customProperties).filter(([, val]) => Boolean(val));
    if (propEntries.length > 0) {
      const props = ticket.customProperties ?? {};
      for (const [key, expected] of propEntries) {
        const raw = props[key];
        if (expected === "true") {
          if (raw !== true) return false;
        } else if (expected === "false") {
          if (Boolean(raw)) return false;
        } else if (String(raw ?? "").toLowerCase() !== expected.toLowerCase()) {
          return false;
        }
      }
    }
    if (q) {
      const hay = `${ticket.ref} ${ticket.title} ${ticket.description ?? ""} ${(ticket.labels ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const dir = prefs.sortDir === "desc" ? -1 : 1;
  return [...filtered].sort((a, b) => {
    let cmp = 0;
    switch (prefs.sortBy) {
      case "position":
        cmp = (a.position ?? 0) - (b.position ?? 0);
        if (cmp === 0) cmp = a.number - b.number;
        break;
      case "priority":
        cmp = PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
        break;
      case "updated_at":
        cmp = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
        break;
      case "created_at":
        cmp = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        break;
      case "due_date": {
        const da = a.dueDate ? new Date(a.dueDate).getTime() : Number.MAX_SAFE_INTEGER;
        const db = b.dueDate ? new Date(b.dueDate).getTime() : Number.MAX_SAFE_INTEGER;
        cmp = da - db;
        break;
      }
      case "title":
        cmp = a.title.localeCompare(b.title);
        break;
    }
    return cmp * dir;
  });
}

export function exportTicketsCsv(
  tickets: Ticket[],
  bots: Bot[],
  statusLabels: Record<TicketStatus, string>,
  priorityLabels: Record<TicketPriority, string>,
) {
  const botMap = new Map(bots.map((b) => [b.id, b.name]));
  const escape = (val: string) => `"${val.replace(/"/g, '""')}"`;
  const headers = ["Ref", "Title", "Status", "Priority", "Assignee", "DueDate", "Labels", "UpdatedAt"];
  const lines = [
    headers.join(","),
    ...tickets.map((t) =>
      [
        t.ref,
        t.title,
        statusLabels[t.status] ?? t.status,
        priorityLabels[t.priority] ?? t.priority,
        t.assigneeBotId ? (botMap.get(t.assigneeBotId) ?? "") : "",
        t.dueDate ? t.dueDate.slice(0, 10) : "",
        (t.labels ?? []).join("; "),
        t.updatedAt,
      ]
        .map(escape)
        .join(","),
    ),
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `board-tickets-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function allBoardLabels(tickets: Ticket[]): string[] {
  const set = new Set<string>();
  for (const t of tickets) {
    for (const label of t.labels ?? []) {
      if (label.trim()) set.add(label.trim());
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export { TICKET_PRIORITIES, TICKET_STATUSES };
