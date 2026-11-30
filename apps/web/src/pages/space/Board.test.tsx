// @vitest-environment jsdom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import { toast } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  boards: {
    get: vi.fn(),
    subscribe: vi.fn(),
  },
  bots: { list: vi.fn() },
  tickets: {
    list: vi.fn(),
    update: vi.fn(),
    move: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    batchUpdate: vi.fn(),
    batchDelete: vi.fn(),
    run: vi.fn(),
    stop: vi.fn(),
    runs: vi.fn(),
    threadMessages: vi.fn(),
    answer: vi.fn(),
    comment: vi.fn(),
    comments: vi.fn(),
  },
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../lib/locale/relative-time", () => ({ formatRelativeTime: () => "5m ago" }));
vi.mock("../../components/WindowChrome", () => ({ WindowChrome: () => null }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + String(values[index] ?? ""), "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/chat-ui/web", () => ({
  AskCard: () => null,
  ChatMarkdown: ({ children }: { children?: ReactNode }) => (
    <div data-testid="chat-markdown">{children}</div>
  ),
  StepGroup: () => null,
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const actual = await importOriginal<typeof UiWeb>();
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    BotAvatar: ({ name }: { name?: string }) => <span data-testid="bot-avatar">{name ?? ""}</span>,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    Dialog: ({
      open,
      children,
      onOpenChange,
    }: {
      open?: boolean;
      children?: ReactNode;
      onOpenChange: (open: boolean) => void;
    }) =>
      open === false ? null : (
        <div>
          {children}
          <button type="button" aria-label="Close" onClick={() => onOpenChange(false)} />
        </div>
      ),
    DialogContent: Container,
    DialogHeader: Container,
    DialogTitle: Container,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    toast: { error: vi.fn(), success: vi.fn() },
  };
});

import { BoardPage } from "./Board";

/** Query results reach components on a timer, real or fake. */
async function settle() {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await flush();
  });
}

function bot(id: string, name: string) {
  return { id, name };
}

function ticket(
  title: string,
  id: string,
  status = "todo",
  ref = "RAK-1",
  assigneeBotId: string | null = null,
  description: string | null = null,
) {
  return {
    id,
    boardId: "board-1",
    spaceId: "space-1",
    number: 1,
    ref,
    title,
    description,
    status,
    priority: "normal",
    permissionMode: null,
    position: 1000,
    dueDate: null,
    labels: [],
    parentTicketId: null,
    threadId: null,
    assigneeBotId,
    createdByBotId: null,
    createdByUserId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
  };
}

let client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Math, "random").mockReturnValue(0);
  window.localStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.boards.get.mockResolvedValue({
    id: "board-1",
    spaceId: "space-1",
    name: "Board",
    ticketPrefix: "RAK",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  api.tickets.runs.mockResolvedValue([]);
  api.tickets.threadMessages.mockResolvedValue([]);
  api.tickets.comments.mockResolvedValue([]);
  api.tickets.move.mockImplementation((input) => api.tickets.update(input));
});

async function renderBoard(
  stream?: AsyncIterable<{ ticketId?: string }>,
  refusal?: unknown,
  entry = "/app/board",
) {
  api.boards.subscribe.mockReset();
  api.boards.subscribe.mockResolvedValue(
    stream ?? {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
    },
  );
  if (refusal) api.boards.subscribe.mockRejectedValueOnce(refusal);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/app/board" element={<BoardPage />} />
            <Route path="/app/board/:ticketRef" element={<BoardPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
  return {
    container,
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function liveStream() {
  let pending: Deferred<IteratorResult<{ ticketId?: string }>> | undefined;
  return {
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pending = deferred();
          return pending.promise;
        },
      }),
    },
    event: (ticketId: string) => pending?.resolve({ done: false, value: { ticketId } }),
    end: () => pending?.resolve({ done: true, value: undefined }),
    error: () => pending?.reject(new Error("Disconnected")),
  };
}

it.each(["/app/board", "/app/board?view=table"])(
  "shows loading until the first ticket list resolves on %s",
  async (entry) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
    const firstList = deferred<{ tickets: ReturnType<typeof ticket>[] }>();
    api.tickets.list.mockReset().mockReturnValue(firstList.promise);
    const page = await renderBoard(undefined, undefined, entry);
    try {
      expect(page.container.querySelector('[role="status"][aria-label="Loading"]')).not.toBeNull();

      await act(async () => firstList.resolve({ tickets: [] }));
      await settle();
      expect(page.container.querySelector('[data-slot="spinner"]')).toBeNull();
      expect(page.container.textContent).toContain("To do");
    } finally {
      await page.cleanup();
      vi.unstubAllGlobals();
    }
  },
);

it("does not show loading after the first ticket list fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockRejectedValue(new Error("Tickets unavailable"));
  const page = await renderBoard();
  try {
    expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Tickets unavailable",
    );
    expect(page.container.querySelector('[data-slot="spinner"]')).toBeNull();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("renders custom workflow columns and handoff badges from board.workflow", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Chief")]);
  api.boards.get.mockResolvedValue({
    id: "board-1",
    spaceId: "space-1",
    name: "Engineering",
    ticketPrefix: "RAK",
    workflow: {
      name: "研发交付",
      description: "",
      statuses: [
        { key: "backlog", name: "Backlog", description: "", category: "unstarted", color: "#9ca3af", icon: "dotted", isSystem: true },
        { key: "todo", name: "待办", description: "", category: "unstarted", color: "#6b7280", icon: "circle", isSystem: true },
        { key: "doing", name: "进行中", description: "", category: "started", color: "#eab308", icon: "half", isSystem: true },
        { key: "qa", name: "QA 测试", description: "", category: "started", color: "#8b5cf6", icon: "three_quarters", isSystem: false },
        { key: "done", name: "完成", description: "", category: "done", color: "#3b82f6", icon: "check", isSystem: true },
        { key: "closed", name: "已取消", description: "", category: "closed", color: "#71717a", icon: "cross", isSystem: true },
      ],
      steps: [
        { statusKey: "todo", handler: { type: "none" }, instructions: "" },
        { statusKey: "doing", handler: { type: "none" }, instructions: "" },
        { statusKey: "qa", handler: { type: "bot", botId: "bot-1" }, instructions: "Run QA" },
        { statusKey: "done", handler: { type: "none" }, instructions: "" },
        { statusKey: "closed", handler: { type: "none" }, instructions: "" },
      ],
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Verify checkout", "ticket-1", "qa", "RAK-1", "bot-1")],
  });
  const page = await renderBoard();
  try {
    const headings = Array.from(page.container.querySelectorAll("h2")).map((n) => n.textContent);
    expect(headings).toEqual(["To do", "In progress", "QA 测试", "Done"]);
    const qaSection = page.container.querySelector('section[aria-label="QA 测试"]');
    expect(qaSection?.textContent).toContain("Chief");
    expect(qaSection?.textContent).toContain("Verify checkout");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("moves a dragged ticket to another column and rolls back on failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1")],
  });
  const moving = deferred();
  api.tickets.update.mockReset().mockReturnValue(moving.promise);
  const page = await renderBoard();
  try {
    const card = () => page.container.querySelector('[data-testid="board-card-ticket-1"]')!;
    const done = page.container.querySelector('section[aria-label="Done"]')!;
    const todo = page.container.querySelector('section[aria-label="To do"]')!;
    const data = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "move",
      dropEffect: "move",
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type),
    };
    const dragEvent = (type: string) =>
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer });

    await act(async () => card().dispatchEvent(dragEvent("dragstart")));
    await act(async () => done.dispatchEvent(dragEvent("dragover")));
    await act(async () => done.dispatchEvent(dragEvent("drop")));
    expect(api.tickets.update).toHaveBeenCalledExactlyOnceWith({
      id: "ticket-1",
      status: "done",
    });
    expect(done.contains(card())).toBe(true);

    await act(async () => moving.reject(new TypeError("Failed to fetch")));
    await settle();
    expect(todo.contains(card())).toBe(true);
    expect(toast.error).toHaveBeenCalled();
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("creates a ticket through the create modal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({ tickets: [] });
  api.tickets.create.mockResolvedValue(ticket("Launch", "ticket-2", "todo", "RAK-2", "bot-1"));
  const page = await renderBoard();
  try {
    await act(async () =>
      Array.from(page.container.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("新建工单"))!
        .click(),
    );
    const input = page.container.querySelector<HTMLInputElement>('input[placeholder="工单标题..."]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Launch",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      page.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(api.tickets.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Launch",
        status: "todo",
        assigneeBotId: "bot-1",
        priority: "normal",
      }),
    );
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("renders issue detail route with description and comments", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockResolvedValue({
    tickets: [ticket("Ship", "ticket-1", "todo", "RAK-1", "bot-1", "Details")],
  });
  api.tickets.comments.mockResolvedValue([
    {
      id: "comment-1",
      ticketId: "ticket-1",
      body: "Ready",
      authorBotId: null,
      authorUserId: "user-1",
      authorName: "Board tester",
      createdAt: "2026-10-10T10:00:00Z",
      updatedAt: "2026-10-10T10:00:00Z",
    },
  ]);
  const page = await renderBoard(undefined, undefined, "/app/board/RAK-1");
  try {
    await settle();
    expect(page.container.textContent).toContain("RAK-1");
    expect(page.container.textContent).toContain("Details");
    expect(page.container.textContent).toContain("Ready");
    expect(page.container.textContent).toContain("Board tester");
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("closes the subscription before retrying a failed ticket refresh", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list
    .mockReset()
    .mockResolvedValueOnce({ tickets: [] })
    .mockRejectedValueOnce(new Error("Refresh failed"))
    .mockResolvedValue({ tickets: [ticket("After retry", "ticket-1")] });
  const next = vi.fn(() => new Promise<IteratorResult<{ ticketId?: string }>>(() => {}));
  const page = await renderBoard({ [Symbol.asyncIterator]: () => ({ next }) });
  try {
    const firstSignal = api.boards.subscribe.mock.calls[0]![1].signal as AbortSignal;
    expect(firstSignal.aborted).toBe(true);
    expect(next).not.toHaveBeenCalled();
    expect(api.boards.subscribe).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(api.boards.subscribe).toHaveBeenCalledTimes(2);
    const retrySignal = api.boards.subscribe.mock.calls[1]![1].signal as AbortSignal;
    expect(retrySignal).not.toBe(firstSignal);
    expect(retrySignal.aborted).toBe(false);
    expect(page.container.textContent).toContain("After retry");

    await page.cleanup();
    expect(retrySignal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(api.boards.subscribe).toHaveBeenCalledTimes(2);
  } finally {
    if (page.container.isConnected) await page.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["end", "error"] as const)(
  "reconnects after subscription %s and stops on unmount",
  async (failure) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
    api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
    const live = liveStream();
    const page = await renderBoard(live.stream);
    try {
      const reconnected = liveStream();
      api.boards.subscribe.mockResolvedValue(reconnected.stream);
      await act(async () => live[failure]());
      const calls = api.tickets.list.mock.calls.length;
      api.tickets.list.mockResolvedValue({ tickets: [ticket("After reconnect", "ticket-1")] });
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      await settle();
      expect(api.boards.subscribe).toHaveBeenCalledTimes(2);
      expect(api.tickets.list).toHaveBeenCalledTimes(calls + 1);
      await act(async () => {
        await vi.waitFor(() => expect(page.container.textContent).toContain("After reconnect"));
      });
      await act(async () => reconnected.end());
      await page.cleanup();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(api.boards.subscribe).toHaveBeenCalledTimes(2);
      expect(api.boards.subscribe.mock.calls[1]![1].signal.aborted).toBe(true);
    } finally {
      if (page.container.isConnected) await page.cleanup();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  [403, 1],
  [404, 1],
  [503, 2],
])("after a %i subscribing, reconnect attempts total %i", async (status, attempts) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.bots.list.mockResolvedValue([]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [] });
  const page = await renderBoard(undefined, Object.assign(new Error("Refused"), { status }));
  try {
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(api.boards.subscribe).toHaveBeenCalledTimes(attempts);
  } finally {
    await page.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("renders the back control as a plain link", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([]);
  api.tickets.list.mockResolvedValue({ tickets: [] });
  const page = await renderBoard();
  try {
    const back = page.container.querySelector('a[href="/app"]');
    if (!back) throw new Error("Missing back link");
    expect(back.hasAttribute("type")).toBe(false);
    expect(back.hasAttribute("role")).toBe(false);
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});

it("reopens with cached tickets and refreshes them in the background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.bots.list.mockResolvedValue([bot("bot-1", "Helper")]);
  api.tickets.list.mockReset().mockResolvedValue({ tickets: [ticket("Cached", "ticket-1")] });
  const first = await renderBoard();
  expect(first.container.textContent).toContain("Cached");
  await first.cleanup();
  await client.invalidateQueries();

  let finish: Deferred<{ tickets: ReturnType<typeof ticket>[] }> | undefined;
  api.tickets.list.mockImplementation(() => {
    finish = deferred();
    return finish.promise;
  });
  const page = await renderBoard();
  try {
    expect(page.container.textContent).toContain("Cached");
    expect(page.container.querySelector('[data-slot="spinner"]')).toBeNull();
    await act(async () => finish?.resolve({ tickets: [ticket("Fresh", "ticket-1")] }));
    await act(async () => {
      await vi.waitFor(() => expect(page.container.textContent).toContain("Fresh"));
    });
  } finally {
    await page.cleanup();
    vi.unstubAllGlobals();
  }
});
