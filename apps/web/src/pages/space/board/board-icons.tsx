import type {
  BoardStatusIcon,
  Bot,
  Ticket,
  TicketPermissionMode,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import { DEFAULT_BOARD_STATUSES } from "@rakazo/contracts";
import {
  BotAvatar,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import {
  Calendar,
  Check,
  ChevronDown,
  Eye,
  Folder,
  FolderKanban,
  GitBranch,
  Plus,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Tag,
  UserRound,
  X,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { useTicketPriorityLabels } from "../ticket-priority";
import { formatShortDate, isTicketOverdue } from "./board-state";
import { useBoardWorkflow } from "./workflow-context";

const BUILTIN_COLOR_VAR: Record<string, string> = {
  backlog: "var(--mc-status-backlog)",
  todo: "var(--mc-status-todo)",
  doing: "var(--mc-status-doing)",
  review: "var(--mc-status-review)",
  blocked: "var(--mc-status-blocked)",
  done: "var(--mc-status-done)",
  closed: "var(--mc-status-closed)",
};

const DEFAULT_HEX_BY_KEY = new Map<string, string>(
  DEFAULT_BOARD_STATUSES.map((s) => [s.key, s.color.toLowerCase()]),
);

const PRIORITY_COLOR_VAR: Record<TicketPriority, string> = {
  urgent: "var(--mc-priority-urgent)",
  high: "var(--mc-priority-high)",
  normal: "var(--mc-priority-normal)",
  low: "var(--mc-priority-low)",
};

/** Exact Multica SVG status geometry by icon kind & color. */
export function StatusGlyph({
  icon,
  color,
  className = "size-3.5 shrink-0",
}: {
  icon: BoardStatusIcon;
  color: string;
  className?: string;
}) {
  switch (icon) {
    case "dotted":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle
            cx="8"
            cy="8"
            r="6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="1.6 2.1"
          />
        </svg>
      );
    case "circle":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case "half":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 3.5 A4.5 4.5 0 0 1 8 12.5 Z" fill="currentColor" />
        </svg>
      );
    case "three_quarters":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 3.5 A4.5 4.5 0 1 1 3.5 8 L8 8 Z" fill="currentColor" />
        </svg>
      );
    case "slash":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path d="M4.2 11.8 L11.8 4.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "check":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle cx="8" cy="8" r="6.5" fill="currentColor" />
          <path
            d="M5.2 8.2 L7.1 10.1 L10.9 6.1"
            stroke="white"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "cross":
      return (
        <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5.7 5.7 L10.3 10.3 M10.3 5.7 L5.7 10.3"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

/** Workflow-aware Multica status icon supporting built-in and custom statuses. */
export function StatusIcon({
  status,
  icon,
  color,
  className = "size-3.5 shrink-0",
}: {
  status: TicketStatus;
  icon?: BoardStatusIcon;
  color?: string;
  className?: string;
}) {
  const { statusMeta } = useBoardWorkflow();
  const meta = statusMeta(status);
  const resolvedIcon = icon ?? meta.icon;
  const defaultHex = DEFAULT_HEX_BY_KEY.get(status);
  const useBuiltinVar =
    !color &&
    Boolean(BUILTIN_COLOR_VAR[status]) &&
    (!defaultHex || meta.color.toLowerCase() === defaultHex);
  const resolvedColor = color ?? (useBuiltinVar ? BUILTIN_COLOR_VAR[status]! : meta.color);
  return <StatusGlyph icon={resolvedIcon} color={resolvedColor} className={className} />;
}

/** Exact Multica SVG priority icons (urgent ! square, 3 ascending signal bars for high/normal/low). */
export function PriorityIcon({
  priority,
  className = "size-3.5 shrink-0",
}: {
  priority: TicketPriority;
  className?: string;
}) {
  const color = PRIORITY_COLOR_VAR[priority];
  if (priority === "urgent") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
        <rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor" />
        <path d="M8 4.8 V8.8" stroke="white" strokeWidth="1.7" strokeLinecap="round" />
        <circle cx="8" cy="11.3" r="0.95" fill="white" />
      </svg>
    );
  }
  const activeBars = priority === "high" ? 3 : priority === "normal" ? 2 : 1;
  return (
    <svg viewBox="0 0 16 16" fill="none" className={className} style={{ color }} aria-hidden>
      <rect x="2.5" y="9.5" width="2.5" height="4" rx="0.7" fill="currentColor" />
      <rect
        x="6.75"
        y="6.5"
        width="2.5"
        height="7"
        rx="0.7"
        fill="currentColor"
        opacity={activeBars >= 2 ? 1 : 0.28}
      />
      <rect
        x="11"
        y="3.5"
        width="2.5"
        height="10"
        rx="0.7"
        fill="currentColor"
        opacity={activeBars >= 3 ? 1 : 0.28}
      />
    </svg>
  );
}

/** 14px circular SVG progress ring matching Multica sub-issue completion indicator. */
export function ProgressRing({
  done,
  total,
  className = "size-3.5 shrink-0",
}: {
  done: number;
  total: number;
  className?: string;
}) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - ratio);
  return (
    <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden>
      <circle
        cx="8"
        cy="8"
        r={radius}
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.8"
      />
      <circle
        cx="8"
        cy="8"
        r={radius}
        stroke={ratio >= 1 ? "var(--mc-status-done)" : "var(--mc-brand)"}
        strokeWidth="1.8"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

/** Bot avatar helper using Rakazo's native BotAvatar. */
export function TicketBotAvatar({ bot, size = 18 }: { bot?: Bot; size?: number }) {
  if (!bot) {
    return (
      <span
        className="inline-flex shrink-0 items-center justify-center rounded-full border border-dashed border-muted-foreground/40 text-muted-foreground/70"
        style={{ width: size, height: size }}
      >
        <UserRound className="size-2.5" />
      </span>
    );
  }
  return (
    <BotAvatar
      avatarSet={bot.avatarSet}
      color={bot.color}
      identity={bot.id}
      size={size}
      status={bot.status}
    />
  );
}

/** Multica-style live working/queued indicator on cards, table rows, and detail headers. */
export function AgentWorkingIndicator({
  run,
  bot,
  compact = false,
}: {
  run: Ticket["activeRun"];
  bot?: Bot;
  compact?: boolean;
}) {
  if (!run) return null;
  const isRunning = run.status === "running";
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-full leading-none font-medium ${
        compact ? "h-5 gap-1 px-1.5 text-[11px]" : "h-7 gap-1.5 px-2.5 text-[12px]"
      } ${
        isRunning
          ? "bg-[color-mix(in_oklab,var(--mc-brand)_12%,transparent)] text-[var(--mc-brand)]"
          : "bg-muted text-muted-foreground"
      }`}
      title={isRunning ? `${bot?.name ?? "Agent"} 执行中` : `${bot?.name ?? "Agent"} 排队中`}
    >
      <span
        className={`size-1.5 shrink-0 rounded-full ${
          isRunning ? "animate-pulse bg-[var(--mc-brand)]" : "bg-muted-foreground/60"
        }`}
      />
      {!compact && bot ? <TicketBotAvatar bot={bot} size={16} /> : null}
      <span className={isRunning ? "mc-shimmer-text" : ""}>
        {isRunning ? "运行中" : "排队中"}
      </span>
    </span>
  );
}

export function LabelChip({
  label,
  onRemove,
}: {
  label: string;
  onRemove?: () => void;
}) {
  const { labelColor } = useBoardWorkflow();
  const color = labelColor(label);
  return (
    <span className="inline-flex max-w-[120px] items-center gap-1 rounded-[4px] border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[11px] leading-tight font-medium text-foreground/85">
      <span
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: color ?? "color-mix(in oklab, var(--mc-brand) 75%, transparent)" }}
      />
      <span className="truncate">{label}</span>
      {onRemove ? (
        <button
          type="button"
          className="ml-0.5 rounded hover:bg-foreground/10"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <X className="size-2.5" />
        </button>
      ) : null}
    </span>
  );
}

/** Compact badge for a ticket's assigned board project. */
export function ProjectChip({ projectId }: { projectId: string | null | undefined }) {
  const { projects } = useBoardWorkflow();
  if (!projectId) return null;
  const project = projects.find((p) => p.id === projectId);
  if (!project) return null;
  return (
    <span
      className="inline-flex max-w-[120px] items-center gap-1 rounded-[4px] border border-border/60 bg-background/80 px-1.5 py-0.5 text-[11px] leading-tight font-medium text-foreground/85"
      title={`项目：${project.name}`}
    >
      <FolderKanban className="size-3 shrink-0" style={{ color: project.color }} />
      <span className="truncate">{project.name}</span>
    </span>
  );
}

/** Inline Popover picker for changing a ticket's project in list/table views. */
export function ProjectPicker({
  value,
  onChange,
  compact = false,
  className = "",
}: {
  value: string | null | undefined;
  onChange: (next: string | null) => void;
  compact?: boolean;
  className?: string;
}) {
  const { projects } = useBoardWorkflow();
  const [open, setOpen] = useState(false);
  if (projects.length === 0) return null;
  const current = value ? projects.find((p) => p.id === value) : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex max-w-[140px] items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] transition-colors hover:bg-muted/80 ${
              current ? "font-medium text-foreground" : "text-muted-foreground"
            } ${className}`}
            title={current ? `项目：${current.name}` : "选择项目"}
          />
        }
      >
        {current ? (
          <>
            <FolderKanban className="size-3.5 shrink-0" style={{ color: current.color }} />
            <span className="truncate">{current.name}</span>
          </>
        ) : (
          <>
            <Folder className="size-3.5 shrink-0 opacity-60" />
            {!compact ? <span className="truncate">无项目</span> : null}
          </>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-48 p-1" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] text-muted-foreground hover:bg-muted ${
            !current ? "bg-muted/70 font-medium text-foreground" : ""
          }`}
          onClick={() => {
            onChange(null);
            setOpen(false);
          }}
        >
          <Folder className="size-3.5 shrink-0" />
          <span className="flex-1 truncate text-left">无项目</span>
          {!current ? <Check className="size-3.5 text-primary" /> : null}
        </button>
        {projects.map((p) => {
          const active = current?.id === p.id;
          return (
            <button
              key={p.id}
              type="button"
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted ${
                active ? "bg-muted/70 font-medium" : ""
              }`}
              onClick={() => {
                onChange(p.id);
                setOpen(false);
              }}
            >
              <FolderKanban className="size-3.5 shrink-0" style={{ color: p.color }} />
              <span className="flex-1 truncate text-left">{p.name}</span>
              {active ? <Check className="size-3.5 text-primary" /> : null}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

/** Multi-select label picker backed by the board's label catalog + quick custom creation. */
export function LabelCatalogPicker({
  value,
  onChange,
  compactTrigger = false,
  placeholder = "+ 添加或选择标签",
}: {
  value: string[];
  onChange: (next: string[]) => void;
  compactTrigger?: boolean;
  placeholder?: string;
}) {
  const { labelsCatalog } = useBoardWorkflow();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const hasLabel = (name: string) =>
    value.some((l) => l.trim().toLowerCase() === name.trim().toLowerCase());

  const toggleLabel = (name: string) => {
    const clean = name.trim();
    if (!clean) return;
    if (hasLabel(clean)) {
      onChange(value.filter((l) => l.trim().toLowerCase() !== clean.toLowerCase()));
    } else {
      onChange([...value, clean]);
    }
  };

  const q = query.trim();
  const filteredCatalog = q
    ? labelsCatalog.filter((item) => item.name.toLowerCase().includes(q.toLowerCase()))
    : labelsCatalog;
  const exactInCatalog =
    q.length > 0 &&
    labelsCatalog.some((item) => item.name.trim().toLowerCase() === q.toLowerCase());

  const handleCreateCustom = () => {
    if (!q) return;
    if (!hasLabel(q)) onChange([...value, q]);
    setQuery("");
  };

  return (
    <div className="space-y-1.5">
      {value.length > 0 && !compactTrigger ? (
        <div className="flex flex-wrap gap-1">
          {value.map((label) => (
            <LabelChip
              key={label}
              label={label}
              onRemove={() => toggleLabel(label)}
            />
          ))}
        </div>
      ) : null}

      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              onClick={(e) => e.stopPropagation()}
              className={
                compactTrigger
                  ? "inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 text-[12px] text-foreground hover:bg-muted transition-colors"
                  : "flex h-7 w-full items-center justify-between rounded-md border border-input bg-background px-2.5 text-[12px] text-muted-foreground hover:bg-muted/40 hover:text-foreground transition-colors"
              }
            />
          }
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <Tag className="size-3 shrink-0 opacity-70" />
            {compactTrigger ? (
              value.length > 0 ? (
                <span className="truncate">标签 ({value.length})</span>
              ) : (
                <span>标签</span>
              )
            ) : (
              <span className="truncate">{placeholder}</span>
            )}
          </span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-60 space-y-1.5 p-2"
          onClick={(e) => e.stopPropagation()}
        >
          <Input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (q) handleCreateCustom();
              }
            }}
            placeholder="搜索或输入新标签回车..."
            className="h-7 text-[12px]"
          />

          <div className="rk-scroll max-h-48 space-y-0.5 overflow-y-auto">
            {filteredCatalog.map((item) => {
              const selected = hasLabel(item.name);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => toggleLabel(item.name)}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[12px] transition-colors hover:bg-muted ${
                    selected ? "bg-muted/70 font-medium" : ""
                  }`}
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                  <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
                  {selected ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
                </button>
              );
            })}

            {q && !exactInCatalog ? (
              <button
                type="button"
                onClick={handleCreateCustom}
                className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-[12px] text-[var(--mc-brand)] hover:bg-muted"
              >
                <Plus className="size-3.5 shrink-0" />
                <span className="truncate">添加标签「{q}」</span>
              </button>
            ) : null}

            {filteredCatalog.length === 0 && !q ? (
              <div className="px-2 py-2 text-center text-[11px] text-muted-foreground">
                暂无预设标签，直接输入名称回车添加
              </div>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>

      {value.length > 0 && compactTrigger ? (
        <div className="flex flex-wrap gap-1 pt-0.5">
          {value.map((label) => (
            <LabelChip
              key={label}
              label={label}
              onRemove={() => toggleLabel(label)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function StatusPicker({
  value,
  onChange,
  showLabel = true,
  className = "",
  bots = [],
}: {
  value: TicketStatus;
  onChange: (next: TicketStatus) => void;
  showLabel?: boolean;
  className?: string;
  bots?: readonly Bot[];
}) {
  const { columnKeys, statusLabel, handlerBotId } = useBoardWorkflow();
  const [open, setOpen] = useState(false);
  const botById = new Map(bots.map((b) => [b.id, b]));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] font-medium text-foreground hover:bg-muted/80 transition-colors ${className}`}
          />
        }
      >
        <StatusIcon status={value} />
        {showLabel ? <span className="truncate">{statusLabel(value)}</span> : null}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-52 p-1" onClick={(e) => e.stopPropagation()}>
        {columnKeys.map((status) => {
          const handoffId = handlerBotId(status);
          const handoffBot = handoffId ? botById.get(handoffId) : undefined;
          return (
            <button
              key={status}
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-muted"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                if (status !== value) onChange(status);
              }}
            >
              <StatusIcon status={status} />
              <span className="flex-1 truncate">{statusLabel(status)}</span>
              {handoffBot ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  <TicketBotAvatar bot={handoffBot} size={12} />
                  <span className="max-w-14 truncate">{handoffBot.name}</span>
                </span>
              ) : null}
              {status === value ? <Check className="size-3.5 shrink-0 text-muted-foreground" /> : null}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

export function PriorityPicker({
  value,
  onChange,
  showLabel = false,
  className = "",
}: {
  value: TicketPriority;
  onChange: (next: TicketPriority) => void;
  showLabel?: boolean;
  className?: string;
}) {
  const labels = useTicketPriorityLabels();
  const [open, setOpen] = useState(false);
  const ordered: TicketPriority[] = ["urgent", "high", "normal", "low"];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            title={`优先级：${labels[value]}`}
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex items-center gap-1.5 rounded-md p-1 text-[12px] font-medium text-foreground hover:bg-muted/80 transition-colors ${className}`}
          />
        }
      >
        <PriorityIcon priority={value} />
        {showLabel ? <span className="truncate">{labels[value]}</span> : null}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-40 p-1" onClick={(e) => e.stopPropagation()}>
        {ordered.map((priority) => (
          <button
            key={priority}
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-muted"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
              if (priority !== value) onChange(priority);
            }}
          >
            <PriorityIcon priority={priority} />
            <span className="flex-1 truncate">{labels[priority]}</span>
            {priority === value ? <Check className="size-3.5 text-muted-foreground" /> : null}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export function AssigneePicker({
  value,
  bots,
  onChange,
  showName = true,
  className = "",
}: {
  value: string | null;
  bots: Bot[];
  onChange: (next: string | null) => void;
  showName?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = bots.find((b) => b.id === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            title={selected ? `负责人：${selected.name}` : "未分配"}
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] text-muted-foreground hover:bg-muted/80 hover:text-foreground transition-colors ${className}`}
          />
        }
      >
        <TicketBotAvatar bot={selected} size={18} />
        {showName ? (
          <span className="truncate text-foreground/90">{selected?.name ?? "未分配"}</span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-48 p-1" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-muted-foreground hover:bg-muted"
          onClick={(e) => {
            e.stopPropagation();
            setOpen(false);
            if (value !== null) onChange(null);
          }}
        >
          <TicketBotAvatar size={18} />
          <span className="flex-1 truncate">未分配</span>
          {value === null ? <Check className="size-3.5" /> : null}
        </button>
        {bots.map((bot) => (
          <button
            key={bot.id}
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-muted"
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
              if (bot.id !== value) onChange(bot.id);
            }}
          >
            <TicketBotAvatar bot={bot} size={18} />
            <span className="flex-1 truncate">{bot.name}</span>
            {bot.id === value ? <Check className="size-3.5 text-muted-foreground" /> : null}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export function DueDatePicker({
  value,
  status,
  onChange,
  compact = false,
}: {
  value: string | null;
  status: TicketStatus;
  onChange: (next: string | null) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { workflow } = useBoardWorkflow();
  const overdue = isTicketOverdue({ dueDate: value, status }, workflow);
  const dateInputVal = value ? value.slice(0, 10) : "";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            title={value ? `截止日期：${value.slice(0, 10)}` : "设置截止日期"}
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] tabular-nums transition-colors hover:bg-muted/80 ${
              overdue
                ? "font-medium text-destructive"
                : value
                  ? "text-muted-foreground"
                  : "text-muted-foreground/60"
            }`}
          />
        }
      >
        <Calendar className="size-3 shrink-0" />
        {value ? <span>{formatShortDate(value)}</span> : !compact ? <span>设置日期</span> : null}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-2.5" onClick={(e) => e.stopPropagation()}>
        <div className="space-y-2">
          <div className="text-[12px] font-medium text-muted-foreground">截止日期</div>
          <input
            type="date"
            value={dateInputVal}
            onChange={(e) => {
              const v = e.target.value;
              onChange(v ? new Date(`${v}T12:00:00Z`).toISOString() : null);
              setOpen(false);
            }}
            className="w-full rounded-md border bg-background px-2 py-1 text-[13px]"
          />
          {value ? (
            <button
              type="button"
              className="w-full rounded-md px-2 py-1 text-left text-[12px] text-destructive hover:bg-destructive/10"
              onClick={() => {
                onChange(null);
                setOpen(false);
              }}
            >
              清除截止日期
            </button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Sleek Multica-style Popover select (replaces raw native <select>). */
export function CompactSelect<T extends string>({
  value,
  options,
  onChange,
  side = "bottom",
  align = "end",
  className = "",
  menuClassName = "w-48",
  ariaLabel,
}: {
  value: T;
  options: Array<{ value: T; label: string; description?: string; icon?: React.ReactNode }>;
  onChange: (next: T) => void;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  className?: string;
  menuClassName?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((opt) => opt.value === value) ?? options[0];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2 text-[12px] font-medium text-foreground transition-colors hover:bg-muted/70 ${className}`}
          />
        }
      >
        {current?.icon ? <span className="shrink-0">{current.icon}</span> : null}
        <span className="truncate">{current?.label ?? ""}</span>
        <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        className={`p-1 ${menuClassName}`}
        onClick={(e) => e.stopPropagation()}
      >
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                if (opt.value !== value) onChange(opt.value);
              }}
              className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted ${
                active ? "bg-muted/60" : ""
              }`}
            >
              {opt.icon ? <span className="mt-0.5 shrink-0">{opt.icon}</span> : null}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium text-foreground">
                  {opt.label}
                </span>
                {opt.description ? (
                  <span className="block text-[11px] leading-snug text-muted-foreground">
                    {opt.description}
                  </span>
                ) : null}
              </span>
              {active ? (
                <Check className="mt-0.5 size-3.5 shrink-0 text-[var(--mc-brand)]" />
              ) : null}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

/** Sleek Multica-style Parent Ticket picker Popover. */
export function ParentTicketPicker({
  value,
  tickets,
  onChange,
  className = "",
}: {
  value: string | null;
  tickets: Ticket[];
  onChange: (next: string | null) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = value ? tickets.find((t) => t.id === value) : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            className={`inline-flex h-7 max-w-full items-center gap-1.5 rounded-md px-1.5 text-[12px] transition-colors hover:bg-muted/80 ${
              selected ? "font-medium text-foreground" : "text-muted-foreground"
            } ${className}`}
          />
        }
      >
        {selected ? (
          <>
            <StatusIcon status={selected.status} className="size-3 shrink-0" />
            <span className="truncate">
              {selected.ref} {selected.title}
            </span>
          </>
        ) : (
          <>
            <GitBranch className="size-3 shrink-0 text-muted-foreground/70" />
            <span>无父工单</span>
          </>
        )}
        <ChevronDown className="ml-auto size-3 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-64 w-64 overflow-y-auto p-1" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            if (value !== null) onChange(null);
          }}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-muted-foreground hover:bg-muted"
        >
          <span className="flex-1">无父工单</span>
          {value === null ? <Check className="size-3.5 text-[var(--mc-brand)]" /> : null}
        </button>
        {tickets.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => {
              setOpen(false);
              if (t.id !== value) onChange(t.id);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-muted"
          >
            <StatusIcon status={t.status} className="size-3 shrink-0" />
            <span className="shrink-0 text-muted-foreground">{t.ref}</span>
            <span className="min-w-0 flex-1 truncate">{t.title}</span>
            {t.id === value ? <Check className="size-3.5 shrink-0 text-[var(--mc-brand)]" /> : null}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

type PermissionChoice = "inherit" | TicketPermissionMode;

/** Sleek Multica-style Execution Permission Mode picker for tickets. */
export function PermissionModePicker({
  value,
  onChange,
  side = "bottom",
  align = "start",
  className = "",
}: {
  value: TicketPermissionMode | null | undefined;
  onChange: (next: TicketPermissionMode | null) => void;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  className?: string;
}) {
  return (
    <CompactSelect<PermissionChoice>
      ariaLabel="执行权限"
      side={side}
      align={align}
      value={value ?? "inherit"}
      onChange={(next) => onChange(next === "inherit" ? null : next)}
      className={className}
      menuClassName="w-64"
      options={[
        {
          value: "inherit",
          label: "跟随 Bot 默认",
          description: "使用「设置 → 电脑」里为该 Bot 配置的权限模式",
          icon: <Shield className="size-3.5 text-muted-foreground" />,
        },
        {
          value: "bypassPermissions",
          label: "全自动（免审批）",
          description: "自动执行本地读写与命令，不逐条弹窗确认",
          icon: <Zap className="size-3.5 text-amber-500" />,
        },
        {
          value: "acceptEdits",
          label: "自动允许编辑",
          description: "文件读写/编辑自动通过，Shell 命令仍需确认",
          icon: <ShieldCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />,
        },
        {
          value: "default",
          label: "每次询问",
          description: "每次敏感工具调用都弹出审批卡片",
          icon: <ShieldAlert className="size-3.5 text-[var(--mc-brand)]" />,
        },
        {
          value: "plan",
          label: "只读计划",
          description: "仅分析与制定方案，不修改本地文件",
          icon: <Eye className="size-3.5 text-muted-foreground" />,
        },
      ]}
    />
  );
}
