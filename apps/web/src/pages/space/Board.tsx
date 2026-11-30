import { useLingui } from "@lingui/react/macro";
import type {
  BoardWorkflow,
  Ticket,
  TicketPermissionMode,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import { isTicketCompletedStatus, resolveTicketWorkflow } from "@rakazo/contracts";
import { abortableDelay, isRetryableError, reconnectDelayMs, retryDelayMs } from "@rakazo/core";
import { fetchFresh } from "@rakazo/core/query";
import { buttonVariants, Spinner, toast } from "@rakazo/ui-web";
import { isCancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, PanelLeftOpen } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { IconTooltip } from "../../components/IconTooltip";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import {
  BatchActionToolbar,
  BoardHeader,
  CreateTicketModal,
  FilterChipsBar,
} from "./board/BoardControls";
import type { BoardDisplayPrefs, BoardFilters, BoardViewMode } from "./board/board-state";
import {
  DEFAULT_DISPLAY_PREFS,
  EMPTY_BOARD_FILTERS,
  filterAndSortTickets,
} from "./board/board-state";
import type { TicketPatch } from "./board/BoardViews";
import {
  MulticaBoardView,
  MulticaListView,
  MulticaSwimlaneView,
  MulticaTableView,
} from "./board/BoardViews";
import { TicketDetailView } from "./board/TicketDetailView";
import { BoardSettingsOverlay } from "./board/BoardSettingsOverlay";
import type { WorkNavScope } from "./board/BoardWorkSidebar";
import { BoardWorkSidebar, scopeTitle } from "./board/BoardWorkSidebar";
import { BoardWorkflowProvider } from "./board/workflow-context";

const PREFS_STORAGE_KEY = "rakazo.multica-board.prefs.v1";
const SIDEBAR_STORAGE_KEY = "rakazo.multica-board.sidebar.v1";

function loadSidebarOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw === "0") return false;
  } catch {
    // ignore
  }
  return true;
}

function loadDisplayPrefs(urlView: string | null): BoardDisplayPrefs {
  let stored: Partial<BoardDisplayPrefs> = {};
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) stored = JSON.parse(raw) as Partial<BoardDisplayPrefs>;
  } catch {
    // ignore storage errors
  }
  const viewMode: BoardViewMode =
    urlView === "table" || urlView === "list" || urlView === "swimlane" || urlView === "board"
      ? urlView
      : (stored.viewMode ?? DEFAULT_DISPLAY_PREFS.viewMode);
  return { ...DEFAULT_DISPLAY_PREFS, ...stored, viewMode };
}

function parseScopeFromParams(params: URLSearchParams): WorkNavScope {
  const project = params.get("project");
  if (project === "none" || project === "__none__") {
    return { kind: "project", id: "__none__" };
  }
  if (project) {
    return { kind: "project", id: project };
  }
  const scopeParam = params.get("scope");
  if (
    scopeParam === "all" ||
    scopeParam === "active" ||
    scopeParam === "running" ||
    scopeParam === "backlog"
  ) {
    return { kind: "builtin", id: scopeParam };
  }
  if (scopeParam?.startsWith("saved:") && scopeParam.length > 6) {
    return { kind: "saved", id: scopeParam.slice(6) };
  }
  return { kind: "builtin", id: "all" };
}

function applyScopeToParams(params: URLSearchParams, next: WorkNavScope): URLSearchParams {
  const out = new URLSearchParams(params);
  out.delete("project");
  out.delete("scope");
  if (next.kind === "project") {
    out.set("project", next.id === "__none__" ? "none" : next.id);
  } else if (next.kind === "saved") {
    out.set("scope", `saved:${next.id}`);
  } else if (next.id !== "all") {
    out.set("scope", next.id);
  }
  return out;
}

export function BoardPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const navigate = useNavigate();
  const { ticketRef } = useParams<{ ticketRef?: string }>();
  const [params, setParams] = useSearchParams();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const boardQuery = useQuery(queries.boards.get.queryOptions());
  const ticketsOptions = queries.tickets.list.queryOptions({ input: {} });
  const ticketsQuery = useQuery(ticketsOptions);
  const botsQuery = useQuery(queries.bots.list.queryOptions());

  const allTickets = ticketsQuery.data?.tickets ?? [];
  const bots = botsQuery.data ?? [];

  const [filters, setFilters] = useState<BoardFilters>(EMPTY_BOARD_FILTERS);
  const [prefs, setPrefs] = useState<BoardDisplayPrefs>(() => loadDisplayPrefs(params.get("view")));
  const [workSidebarOpen, setWorkSidebarOpen] = useState<boolean>(() => loadSidebarOpen());
  const [scope, setScopeState] = useState<WorkNavScope>(() => parseScopeFromParams(params));

  // Keep scope in sync if URL search params change (e.g. browser back/forward on /app/board).
  useEffect(() => {
    if (ticketRef) return;
    const fromUrl = parseScopeFromParams(params);
    setScopeState((prev) =>
      prev.kind === fromUrl.kind && prev.id === fromUrl.id ? prev : fromUrl,
    );
  }, [params, ticketRef]);

  const toggleWorkSidebar = useCallback((open: boolean) => {
    setWorkSidebarOpen(open);
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, open ? "1" : "0");
    } catch {
      // ignore
    }
  }, []);

  const baseWorkflow = boardQuery.data?.workflow;
  const effectiveWorkflow = useMemo<BoardWorkflow | undefined>(() => {
    if (!baseWorkflow) return undefined;
    const projectId =
      scope.kind === "project" && scope.id !== "__none__" ? scope.id : null;
    return resolveTicketWorkflow(baseWorkflow, projectId);
  }, [baseWorkflow, scope]);

  // Prune stale status filters if the active workflow removed a custom column.
  useEffect(() => {
    const wf = effectiveWorkflow;
    if (!wf) return;
    const valid = new Set(wf.steps.map((s) => s.statusKey));
    setFilters((prev) => {
      if (prev.statuses.length === 0 || prev.statuses.every((s) => valid.has(s))) return prev;
      return { ...prev, statuses: prev.statuses.filter((s) => valid.has(s)) };
    });
  }, [effectiveWorkflow]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const lastSelectedRef = useRef<string | null>(null);
  const [peekTicketId, setPeekTicketId] = useState<string | null>(null);
  const hoveredCardRef = useRef<string | null>(null);
  const [createDefaults, setCreateDefaults] = useState<{
    status?: TicketStatus;
    assigneeBotId?: string | null;
    parentTicketId?: string | null;
    projectId?: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [streamError, setStreamError] = useState("");

  const updatePrefs = useCallback(
    (next: BoardDisplayPrefs) => {
      setPrefs(next);
      try {
        window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      setParams(
        (prev) => {
          const nextParams = new URLSearchParams(prev);
          if (next.viewMode === "board") nextParams.delete("view");
          else nextParams.set("view", next.viewMode);
          return nextParams;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  // Live SSE subscription for board + runs + comments + threadMessages
  useEffect(() => {
    let currentController: AbortController | undefined;
    let active = true;
    const refreshTicketQueries = (ticketId?: string) => {
      void queryClient.invalidateQueries({
        queryKey: ticketId
          ? queries.tickets.comments.queryKey({ input: { ticketId } })
          : queries.tickets.comments.key(),
      });
      void queryClient.invalidateQueries({
        queryKey: ticketId
          ? queries.tickets.runs.queryKey({ input: { ticketId } })
          : queries.tickets.runs.key(),
      });
      void queryClient.invalidateQueries({
        queryKey: ticketId
          ? queries.tickets.threadMessages.queryKey({ input: { ticketId } })
          : queries.tickets.threadMessages.key(),
      });
    };
    async function refreshTickets() {
      try {
        await fetchFresh(queryClient, ticketsOptions);
      } catch (error) {
        if (!isCancelledError(error)) throw error;
      }
    }
    const stopped = new AbortController();
    void (async () => {
      while (active) {
        const controller = new AbortController();
        currentController = controller;
        let failure: unknown;
        let opened = false;
        try {
          const stream = await rpc.boards.subscribe(undefined, {
            signal: controller.signal,
          });
          if (!active) return;
          await refreshTickets();
          if (!active) return;
          refreshTicketQueries();
          setStreamError("");
          opened = true;
          for await (const event of stream) {
            if (!active) return;
            void queryClient.invalidateQueries({ queryKey: queries.boards.get.key() });
            refreshTicketQueries(event.ticketId);
            await refreshTickets();
          }
        } catch (cause) {
          failure = cause;
          if (active) setStreamError(errorText(cause));
        } finally {
          controller.abort();
        }
        if (!active || !isRetryableError(failure)) return;
        await abortableDelay(
          opened ? reconnectDelayMs(failure) : retryDelayMs(failure, 1_000),
          stopped.signal,
        );
      }
    })();
    return () => {
      active = false;
      currentController?.abort();
      stopped.abort();
    };
  }, [queries]);

  const scopedTickets = useMemo(() => {
    if (scope.kind === "builtin") {
      switch (scope.id) {
        case "all":
          return allTickets;
        case "active":
          return allTickets.filter(
            (item) =>
              !isTicketCompletedStatus(item.status, effectiveWorkflow) &&
              item.status !== "backlog",
          );
        case "running":
          return allTickets.filter((item) => Boolean(item.activeRun));
        case "backlog":
          return allTickets.filter((item) => item.status === "backlog");
      }
    }
    if (scope.kind === "project") {
      return scope.id === "__none__"
        ? allTickets.filter((item) => !item.projectId)
        : allTickets.filter((item) => item.projectId === scope.id);
    }
    const saved = (baseWorkflow?.savedViews ?? []).find((v) => v.id === scope.id);
    if (!saved) return allTickets;
    return filterAndSortTickets(
      allTickets,
      {
        search: "",
        statuses: saved.statuses,
        priorities: saved.priorities,
        assigneeIds: saved.assigneeIds,
        labels: saved.labels,
        projectIds: saved.projectIds ?? [],
        customProperties: saved.customProperties ?? {},
        runningOnly: saved.runningOnly,
      },
      prefs,
    );
  }, [allTickets, scope, effectiveWorkflow, baseWorkflow?.savedViews, prefs]);

  const filteredTickets = useMemo(
    () => filterAndSortTickets(scopedTickets, filters, prefs),
    [scopedTickets, filters, prefs],
  );

  // Multica keyboard shortcuts on Board: Space toggles peek on hovered card, Esc closes peek, J/K steps peek
  useEffect(() => {
    if (ticketRef) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (inInput) return;

      if (e.key === "Escape" && peekTicketId) {
        setPeekTicketId(null);
        return;
      }
      if (e.key === " " && hoveredCardRef.current) {
        e.preventDefault();
        setPeekTicketId((curr) => (curr === hoveredCardRef.current ? null : hoveredCardRef.current));
        return;
      }
      if (peekTicketId && (e.key === "j" || e.key === "k")) {
        const idx = filteredTickets.findIndex((item) => item.id === peekTicketId);
        if (idx >= 0) {
          const nextIdx =
            e.key === "j"
              ? Math.min(filteredTickets.length - 1, idx + 1)
              : Math.max(0, idx - 1);
          const next = filteredTickets[nextIdx];
          if (next) setPeekTicketId(next.id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ticketRef, peekTicketId, filteredTickets]);

  const refreshBoard = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ticketsOptions.queryKey });
  }, [queryClient, ticketsOptions.queryKey]);

  const handleUpdateTicket = useCallback(
    async (patch: TicketPatch & { description?: string | null }) => {
      // Optimistic cache update
      const prev = queryClient.getQueryData(ticketsOptions.queryKey);
      queryClient.setQueryData(ticketsOptions.queryKey, (current) => {
        if (!current) return current;
        return {
          tickets: current.tickets.map((item) =>
            item.id === patch.id
              ? {
                  ...item,
                  ...(patch.title !== undefined ? { title: patch.title } : {}),
                  ...(patch.description !== undefined ? { description: patch.description } : {}),
                  ...(patch.status !== undefined ? { status: patch.status } : {}),
                  ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
                  ...(patch.permissionMode !== undefined
                    ? { permissionMode: patch.permissionMode }
                    : {}),
                  ...(patch.assigneeBotId !== undefined
                    ? { assigneeBotId: patch.assigneeBotId }
                    : {}),
                  ...(patch.dueDate !== undefined ? { dueDate: patch.dueDate } : {}),
                  ...(patch.labels !== undefined ? { labels: patch.labels } : {}),
                  ...(patch.customProperties !== undefined
                    ? { customProperties: patch.customProperties }
                    : {}),
                  ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
                  ...(patch.parentTicketId !== undefined
                    ? { parentTicketId: patch.parentTicketId }
                    : {}),
                }
              : item,
          ),
        };
      });
      try {
        await rpc.tickets.update(patch);
        refreshBoard();
      } catch (err) {
        if (prev) queryClient.setQueryData(ticketsOptions.queryKey, prev);
        toast.error(errorText(err));
      }
    },
    [queryClient, ticketsOptions.queryKey, refreshBoard],
  );

  const handleCreateTicket = useCallback(
    async (payload: {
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
    }) => {
      setBusy(true);
      try {
        const created = await rpc.tickets.create(payload);
        setCreateDefaults(null);
        refreshBoard();
        toast.success(`已创建工单 ${created.ref}`);
      } catch (err) {
        toast.error(errorText(err));
      } finally {
        setBusy(false);
      }
    },
    [refreshBoard],
  );

  const handleDeleteTicket = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        await rpc.tickets.delete({ id });
        setSelectedIds((prev) => prev.filter((x) => x !== id));
        if (peekTicketId === id) setPeekTicketId(null);
        if (ticketRef) navigate("/app/board");
        refreshBoard();
        toast.success("已删除工单");
      } catch (err) {
        toast.error(errorText(err));
      } finally {
        setBusy(false);
      }
    },
    [peekTicketId, ticketRef, navigate, refreshBoard],
  );

  const handleBatchUpdate = useCallback(
    async (patch: {
      status?: TicketStatus;
      priority?: TicketPriority;
      assigneeBotId?: string | null;
      projectId?: string | null;
    }) => {
      if (selectedIds.length === 0) return;
      setBusy(true);
      try {
        await rpc.tickets.batchUpdate({ ids: selectedIds, ...patch });
        setSelectedIds([]);
        refreshBoard();
        toast.success(`已批量更新 ${selectedIds.length} 张工单`);
      } catch (err) {
        toast.error(errorText(err));
      } finally {
        setBusy(false);
      }
    },
    [selectedIds, refreshBoard],
  );

  const handleBatchDelete = useCallback(async () => {
    if (selectedIds.length === 0) return;
    setBusy(true);
    try {
      await rpc.tickets.batchDelete({ ids: selectedIds });
      setSelectedIds([]);
      refreshBoard();
      toast.success("已批量删除工单");
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }, [selectedIds, refreshBoard]);

  const handleToggleSelect = useCallback(
    (id: string, shiftKey = false) => {
      setSelectedIds((prev) => {
        if (shiftKey && lastSelectedRef.current) {
          const ids = filteredTickets.map((item) => item.id);
          const start = ids.indexOf(lastSelectedRef.current);
          const end = ids.indexOf(id);
          if (start >= 0 && end >= 0) {
            const [lo, hi] = start < end ? [start, end] : [end, start];
            return [...new Set([...prev, ...ids.slice(lo, hi + 1)])];
          }
        }
        lastSelectedRef.current = id;
        return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      });
    },
    [filteredTickets],
  );

  const handleCreateSubIssue = useCallback(
    async (payload: { title: string; parentTicketId: string; assigneeBotId: string | null }) => {
      try {
        const parent = allTickets.find((item) => item.id === payload.parentTicketId);
        const created = await rpc.tickets.create({
          title: payload.title,
          parentTicketId: payload.parentTicketId,
          ...(parent?.projectId ? { projectId: parent.projectId } : {}),
          assigneeBotId: payload.assigneeBotId,
          status: "todo",
          priority: "normal",
        });
        refreshBoard();
        toast.success(`已创建子工单 ${created.ref}`);
      } catch (err) {
        toast.error(errorText(err));
      }
    },
    [allTickets, refreshBoard],
  );

  const handlePersistWorkflow = useCallback(
    async (next: BoardWorkflow, successMessage: string) => {
      try {
        // Merge only sidebar-owned catalogs (projects / savedViews) onto the Space's baseWorkflow
        // so creating or editing a project while viewing another project's workflow never overwrites
        // the Space's default active workflow.
        const merged = baseWorkflow
          ? {
              ...baseWorkflow,
              projects: next.projects ?? baseWorkflow.projects ?? [],
              savedViews: next.savedViews ?? baseWorkflow.savedViews ?? [],
            }
          : next;
        await rpc.boards.updateWorkflow({ workflow: merged });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queries.boards.get.key() }),
          queryClient.invalidateQueries({ queryKey: ticketsOptions.queryKey }),
        ]);
        toast.success(successMessage);
      } catch (err) {
        toast.error(errorText(err));
      }
    },
    [baseWorkflow, queryClient, queries.boards.get, ticketsOptions.queryKey],
  );

  const activeProjectId = scope.kind === "project" && scope.id !== "__none__" ? scope.id : null;

  const boardBackUrl = useMemo(() => {
    const qs = applyScopeToParams(new URLSearchParams(), scope).toString();
    return qs ? `/app/board?${qs}` : "/app/board";
  }, [scope]);

  const sidebarNode = workSidebarOpen ? (
    <BoardWorkSidebar
      tickets={allTickets}
      activeTicketRef={ticketRef}
      scope={scope}
      onSelectScope={(next) => {
        setScopeState(next);
        if (next.kind === "builtin" && next.id === "backlog" && prefs.hiddenStatuses.includes("backlog")) {
          updatePrefs({
            ...prefs,
            hiddenStatuses: prefs.hiddenStatuses.filter((s) => s !== "backlog"),
          });
        }
        if (ticketRef) {
          const nextQs = applyScopeToParams(params, next).toString();
          navigate(nextQs ? `/app/board?${nextQs}` : "/app/board");
        } else {
          setParams((prev) => applyScopeToParams(prev, next), { replace: true });
        }
      }}
      onOpenTicket={(target) => navigate(`/app/board/${target.ref}`)}
      onNewTicket={() =>
        setCreateDefaults({
          status: scope.kind === "builtin" && scope.id === "backlog" ? "backlog" : "todo",
          ...(activeProjectId ? { projectId: activeProjectId } : {}),
        })
      }
      onCollapse={() => toggleWorkSidebar(false)}
      currentFilters={filters}
      onPersistWorkflow={handlePersistWorkflow}
    />
  ) : null;

  const createModalNode =
    createDefaults !== null ? (
      <CreateTicketModal
        open
        onOpenChange={(open) => {
          if (!open) setCreateDefaults(null);
        }}
        bots={bots}
        tickets={allTickets}
        defaults={createDefaults}
        submitting={busy}
        onSubmit={(payload) => void handleCreateTicket(payload)}
      />
    ) : null;

  // Full-Page Issue Detail route (`/app/board/RAK-1`)
  if (ticketRef) {
    const target = allTickets.find(
      (item) =>
        item.ref.toLowerCase() === ticketRef.toLowerCase() || item.id === ticketRef,
    );
    if (ticketsQuery.isPending && !target) {
      return (
        <div className="flex h-full items-center justify-center">
          <Spinner />
        </div>
      );
    }
    if (!target) {
      return (
        <BoardWorkflowProvider workflow={effectiveWorkflow}>
          <div className="flex h-full min-w-0 overflow-hidden bg-background text-foreground">
            {sidebarNode}
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-[14px] text-muted-foreground">未找到工单 {ticketRef}</p>
              <Link to="/app/board" className={buttonVariants({ variant: "secondary", size: "sm" })}>
                返回看板
              </Link>
            </div>
            {createModalNode}
            <BoardSettingsOverlay />
          </div>
        </BoardWorkflowProvider>
      );
    }
    const detailWorkflow = baseWorkflow
      ? resolveTicketWorkflow(baseWorkflow, target.projectId)
      : effectiveWorkflow;
    return (
      <BoardWorkflowProvider workflow={detailWorkflow}>
        <div className="flex h-full min-w-0 overflow-hidden bg-background text-foreground">
          {sidebarNode}
          <div className="min-w-0 flex-1 overflow-hidden">
            <TicketDetailView
              ticket={target}
              allTickets={allTickets}
              bots={bots}
              mode="page"
              onBack={() => navigate(boardBackUrl)}
              onOpenTicket={(next) => navigate(`/app/board/${next.ref}`)}
              onUpdateTicket={(patch) => void handleUpdateTicket(patch)}
              onDeleteTicket={(id) => void handleDeleteTicket(id)}
              onCreateSubIssue={handleCreateSubIssue}
              onExpandSidebar={!workSidebarOpen ? () => toggleWorkSidebar(true) : undefined}
            />
          </div>
          {createModalNode}
          <BoardSettingsOverlay />
        </div>
      </BoardWorkflowProvider>
    );
  }

  const peekTicket = peekTicketId ? allTickets.find((item) => item.id === peekTicketId) : null;
  const loadFailed = ticketsQuery.error ?? botsQuery.error;
  const error = streamError || (loadFailed ? errorText(loadFailed) : "");
  const headerTitle = scopeTitle(
    scope,
    baseWorkflow?.projects ?? [],
    baseWorkflow?.savedViews ?? [],
  );

  const sharedViewProps = {
    tickets: filteredTickets,
    allTickets,
    bots,
    prefs,
    selectedIds,
    onToggleSelect: handleToggleSelect,
    onSelectMany: setSelectedIds,
    onOpenTicket: (ticket: Ticket, peek = false) => {
      if (peek) setPeekTicketId(ticket.id);
      else navigate(`/app/board/${ticket.ref}`);
    },
    onUpdateTicket: (patch: TicketPatch) => void handleUpdateTicket(patch),
    onQuickCreate: (defaults: {
      status?: TicketStatus;
      assigneeBotId?: string | null;
      parentTicketId?: string | null;
    }) =>
      setCreateDefaults({
        ...defaults,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
      }),
    onHideStatus: (status: TicketStatus) =>
      updatePrefs({ ...prefs, hiddenStatuses: [...prefs.hiddenStatuses, status] }),
    onHoverCard: (id: string | null) => {
      hoveredCardRef.current = id;
    },
  };

  return (
    <BoardWorkflowProvider workflow={effectiveWorkflow}>
      <div className="flex h-full min-w-0 overflow-hidden bg-background text-foreground">
        {sidebarNode}
        <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden">
          <BoardHeader
            boardName={headerTitle || boardQuery.data?.name || t`Board`}
            tickets={scopedTickets}
            bots={bots}
            filters={filters}
            onFiltersChange={setFilters}
            prefs={prefs}
            onPrefsChange={updatePrefs}
            onNewTicket={() =>
              setCreateDefaults({
                status: scope.kind === "builtin" && scope.id === "backlog" ? "backlog" : "todo",
                ...(activeProjectId ? { projectId: activeProjectId } : {}),
              })
            }
            leftSlot={
              <>
                {desktopBridge() ? (
                  <WindowChrome className={rail ? "md:hidden" : undefined} />
                ) : null}
                {!workSidebarOpen ? (
                  <button
                    type="button"
                    title="展开工作侧栏"
                    aria-label="展开工作侧栏"
                    onClick={() => toggleWorkSidebar(true)}
                    className="app-no-drag hidden size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground md:inline-flex"
                  >
                    <PanelLeftOpen className="size-4" />
                  </button>
                ) : null}
                <IconTooltip label={t`Back`}>
                  <Link
                    to="/app"
                    aria-label={t`Back`}
                    className={buttonVariants({
                      variant: "ghost",
                      size: "icon",
                      className: `app-no-drag size-7 text-muted-foreground ${rail ? "md:hidden" : ""}`,
                    })}
                  >
                    <ChevronLeft className="size-4" />
                  </Link>
                </IconTooltip>
              </>
            }
          />

      <FilterChipsBar filters={filters} bots={bots} onChange={setFilters} />

      {error ? (
        <p role="alert" className="border-b bg-destructive/5 px-4 py-2 text-[13px] text-destructive">
          {error}
        </p>
      ) : null}

      <main className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        {ticketsQuery.isPending ? (
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        ) : prefs.viewMode === "list" ? (
          <div className="rk-scroll h-full overflow-y-auto">
            <MulticaListView {...sharedViewProps} />
          </div>
        ) : prefs.viewMode === "table" ? (
          <MulticaTableView {...sharedViewProps} />
        ) : prefs.viewMode === "swimlane" ? (
          <MulticaSwimlaneView {...sharedViewProps} />
        ) : (
          <MulticaBoardView {...sharedViewProps} />
        )}
      </main>

      {/* Fixed-Bottom Multica Batch Action Toolbar */}
      <BatchActionToolbar
        selectedIds={selectedIds}
        bots={bots}
        busy={busy}
        onBatchUpdate={(patch) => void handleBatchUpdate(patch)}
        onBatchDelete={() => void handleBatchDelete()}
        onClear={() => setSelectedIds([])}
      />

      {/* Floating 520px Right Multica Issue Peek Panel (Space / Eye icon / Shift+Click) */}
      {peekTicket ? (
        <div
          className="fixed top-3 right-3 bottom-3 z-40 w-[520px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border bg-background"
          style={{ boxShadow: "var(--mc-floating-shadow)" }}
        >
          <TicketDetailView
            ticket={peekTicket}
            allTickets={allTickets}
            bots={bots}
            mode="peek"
            onBack={() => setPeekTicketId(null)}
            onExpandFull={() => {
              setPeekTicketId(null);
              navigate(`/app/board/${peekTicket.ref}`);
            }}
            onOpenTicket={(next) => setPeekTicketId(next.id)}
            onUpdateTicket={(patch) => void handleUpdateTicket(patch)}
            onDeleteTicket={(id) => void handleDeleteTicket(id)}
            onCreateSubIssue={handleCreateSubIssue}
          />
        </div>
      ) : null}

        {/* Create Ticket Modal */}
        {createModalNode}
        <BoardSettingsOverlay />
        </div>
      </div>
    </BoardWorkflowProvider>
  );
}
