import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createMachines, isSupportedDaemonAgent } from "./daemon-machines-hub.js";

const store = vi.hoisted(() => ({
  issue: vi.fn(async () => ({ id: "machine", userId: "user", name: "computer", token: "secret" })),
  authenticate: vi.fn(async (_token: string) => ({
    id: "machine",
    userId: "user",
    name: "computer",
  })),
  acquireConnection: vi.fn(async () => [] as string[]),
  renewConnection: vi.fn(async () => true),
  holdConnectionForGrace: vi.fn(async () => true),
  reattachConnection: vi.fn(async () => [] as string[]),
  claimNext: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  ack: vi.fn(async () => true),
  reject: vi.fn(async () => true),
  finishTurn: vi.fn(async () => true),
  pin: vi.fn(async () => true),
  unpin: vi.fn(async () => true),
  pinned: vi.fn(async () => null),
  list: vi.fn(
    async (): Promise<Array<{ id: string; name: string; leaseExpiresAt: Date | null }>> => [],
  ),
  assignments: vi.fn(
    async (): Promise<
      Array<{ botId: string; machineId: string; cwd: string; agent: string | null }>
    > => [],
  ),
  expiredConnections: vi.fn(async (): Promise<Array<{ id: string; connectionId: string }>> => []),
  machinesWithFailedTurns: vi.fn(async (): Promise<Array<{ machineId: string }>> => []),
  releaseConnection: vi.fn(async (_id: string, _connectionId: string, _expired?: boolean) => []),
  failedTurns: vi.fn(async (_machineId: string): Promise<string[]> => []),
  settleFailedTurn: vi.fn(async (_machineId: string, _turnId: string) => {}),
}));
const { MockRunHistoryWriteError } = vi.hoisted(() => ({
  MockRunHistoryWriteError: class MockRunHistoryWriteError extends Error {
    constructor() {
      super("Run cannot write thread history");
      this.name = "RunHistoryWriteError";
    }
  },
}));

vi.mock("@rakazo/db", () => ({
  createDaemonMachineStore: () => store,
  expireLiveDaemonAsks: vi.fn(async () => {}),
  expireOverdueLiveDaemonAsks: vi.fn(async () => {}),
  runAsSystem: async <T>(_reason: string, fn: () => Promise<T>) => fn(),
  RunHistoryWriteError: MockRunHistoryWriteError,
}));

describe("daemon machine hub", () => {
  it("routes registration and binding through the shared store", async () => {
    const hub = createMachines({} as PrismaClient, vi.fn(), vi.fn());
    expect((await hub.issue("computer", "user")).id).toBe("machine");
    expect(await hub.pin("bot", "machine", "/work", undefined, "user")).toBe(true);
    expect(store.pin).toHaveBeenCalledWith("user", "bot", "machine", "/work", undefined, undefined);
    await hub.unpin("bot", "user");
    expect(store.unpin).toHaveBeenCalledWith("user", "bot");
  });

  it("settles failed turns even when onFailedTurn throws RunHistoryWriteError", async () => {
    vi.useFakeTimers();
    store.expiredConnections.mockResolvedValue([]);
    store.machinesWithFailedTurns.mockResolvedValue([{ machineId: "machine" }]);
    store.failedTurns.mockResolvedValue(["stale-turn"]);
    store.settleFailedTurn.mockClear();

    const onFailed = vi.fn(async () => {
      throw new MockRunHistoryWriteError();
    });
    createMachines({} as PrismaClient, vi.fn(), onFailed);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onFailed).toHaveBeenCalledWith("machine", "stale-turn");
    expect(store.settleFailedTurn).toHaveBeenCalledWith("machine", "stale-turn");
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("keeps recovering other machines and turns while work hangs or fails", async () => {
    vi.useFakeTimers();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    store.expiredConnections.mockResolvedValue([
      { id: "blocked", connectionId: "old" },
      { id: "other", connectionId: "old" },
    ]);
    store.releaseConnection.mockImplementation(async (id) => {
      if (id === "blocked") await blocked;
      return [];
    });
    store.machinesWithFailedTurns.mockResolvedValue([
      { machineId: "blocked" },
      { machineId: "other" },
    ]);
    store.failedTurns.mockImplementation(async (id) =>
      id === "blocked" ? ["slow", "bad", "good"] : ["other"],
    );
    const onFailed = vi.fn(async (_machineId: string, turnId: string) => {
      if (turnId === "slow") await blocked;
      if (turnId === "bad") throw new Error("failed turn");
    });
    try {
      createMachines({} as PrismaClient, vi.fn(), onFailed);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.releaseConnection).toHaveBeenCalledWith("other", "old", true);
      expect(store.settleFailedTurn).toHaveBeenCalledWith("blocked", "good");
      expect(store.settleFailedTurn).toHaveBeenCalledWith("other", "other");
      expect(store.settleFailedTurn).not.toHaveBeenCalledWith("blocked", "bad");
      store.machinesWithFailedTurns.mockResolvedValue([
        { machineId: "new" },
        { machineId: "blocked" },
      ]);
      store.failedTurns.mockImplementation(async (id) =>
        id === "blocked" ? ["slow", "bad"] : ["new"],
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.settleFailedTurn).toHaveBeenCalledWith("new", "new");
      expect(
        onFailed.mock.calls.filter(([id, turn]) => id === "blocked" && turn === "bad"),
      ).toHaveLength(2);
      expect(
        onFailed.mock.calls.filter(([id, turn]) => id === "blocked" && turn === "slow"),
      ).toHaveLength(1);
      expect(store.releaseConnection.mock.calls.filter(([id]) => id === "blocked")).toHaveLength(1);
      unblock();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.settleFailedTurn).toHaveBeenCalledWith("blocked", "slow");
    } finally {
      unblock();
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.clearAllMocks();
    }
  });

  it("escapes closing script tags in login data", () => {
    const hub = createMachines({} as PrismaClient, vi.fn(), vi.fn());
    const page = hub.loginPage("http://127.0.0.1:1234/", "</script><script>alert(1)</script>");
    expect(page.match(/<\/script>/g)).toHaveLength(1);
    expect(page).toContain("\\u003c/script>");
  });

  it("reports discovered agents, preserves running turns across grace reconnect, and sends done_ack", async () => {
    const token = "a".repeat(64);
    const receivedFrames: Array<Record<string, unknown>> = [];
    const onFailed = vi.fn(async () => {});
    const prisma = {
      run: {
        findFirst: vi.fn(async () => ({
          id: "run-1",
          spaceId: "space-1",
          botId: "bot-1",
          leaseFence: 3,
          attempts: [{ id: "att-1", fence: 3 }],
        })),
      },
    } as unknown as PrismaClient;

    store.list.mockResolvedValue([
      { id: "machine", name: "MacBook", leaseExpiresAt: new Date(Date.now() + 30_000) },
    ]);
    store.assignments.mockResolvedValue([
      { botId: "bot-1", machineId: "machine", cwd: "/work/shared", agent: "opencode" },
    ]);
    store.claimNext.mockResolvedValueOnce({
      id: "11111111-1111-1111-1111-111111111111",
      machineId: "machine",
      spaceId: "space-1",
      threadId: "thread-1",
      turnId: "turn-1",
      type: "turn",
      payload: {
        botId: "bot-1",
        threadId: "thread-1",
        turnId: "turn-1",
        text: "hi",
        cwd: "/work/shared",
        agent: "opencode",
      },
    });
    store.claimNext.mockResolvedValue(null);

    const hub = createMachines(
      prisma,
      async (frame) => {
        receivedFrames.push(frame);
      },
      onFailed,
    );
    const httpServer = createServer();
    httpServer.on("upgrade", (req, socket, head) => hub.accept(req, socket as never, head));
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const openSocket = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/machines/connect`, {
          headers: { authorization: `Bearer ${token}` },
        });
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });

    const waitForMessage = (ws: WebSocket, predicate: (msg: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const handler = (raw: WebSocket.RawData) => {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (predicate(msg)) {
            ws.off("message", handler);
            resolve(msg);
          }
        };
        ws.on("message", handler);
      });

    try {
      expect(isSupportedDaemonAgent("opencode")).toBe(true);
      expect(isSupportedDaemonAgent("antigravity")).toBe(true);
      expect(isSupportedDaemonAgent("not-an-agent")).toBe(false);

      // 1. First connection sends hello with discovered agents and receives turn-1.
      const ws1 = await openSocket();
      const turnReceived = waitForMessage(ws1, (m) => m.type === "turn");
      ws1.send(
        JSON.stringify({
          type: "hello",
          name: "MacBook",
          protocolVersion: 2,
          agents: [
            { id: "opencode", version: "1.2.20" },
            { id: "antigravity", version: "1.4.12" },
            { id: "invalid-agent", version: "0.0.1" },
          ],
        }),
      );
      const turnMsg = await turnReceived;
      expect(turnMsg.turnId).toBe("turn-1");

      const machines = await hub.list("user");
      expect(machines[0]?.agents).toEqual([
        { id: "opencode", version: "1.2.20" },
        { id: "antigravity", version: "1.4.12" },
      ]);

      // 2. Drop ws1 mid-turn: server holds turn in grace instead of failing it.
      const closed1 = new Promise<void>((resolve) => ws1.once("close", () => resolve()));
      ws1.close();
      await closed1;
      await new Promise((r) => setTimeout(r, 30));
      expect(store.holdConnectionForGrace).toHaveBeenCalled();
      expect(onFailed).not.toHaveBeenCalled();

      // 3. Reconnect with activeTurnIds: ["turn-1"], replay delta + done, receive done_ack.
      const ws2 = await openSocket();
      const heartbeat2 = waitForMessage(ws2, (m) => m.type === "lease_heartbeat");
      ws2.send(
        JSON.stringify({
          type: "hello",
          name: "MacBook",
          protocolVersion: 2,
          agents: [{ id: "opencode", version: "1.2.20" }],
          activeTurnIds: ["turn-1"],
        }),
      );
      await heartbeat2;
      expect(store.reattachConnection).toHaveBeenCalledWith(
        "machine",
        expect.any(String),
        expect.any(String),
        30_000,
        ["turn-1"],
      );

      const doneAck = waitForMessage(ws2, (m) => m.type === "done_ack");
      ws2.send(
        JSON.stringify({ type: "delta", threadId: "thread-1", turnId: "turn-1", text: "done!" }),
      );
      ws2.send(JSON.stringify({ type: "done", threadId: "thread-1", turnId: "turn-1", ok: true }));
      const ackMsg = await doneAck;
      expect(ackMsg.turnId).toBe("turn-1");
      expect(onFailed).not.toHaveBeenCalled();
      expect(receivedFrames.some((f) => f.type === "done" && f.runId === "run-1")).toBe(true);

      // 4. Dynamic agent re-probe frame updates machine's discovered agents without reconnecting.
      ws2.send(
        JSON.stringify({
          type: "agents",
          agents: [
            { id: "opencode", version: "1.2.20" },
            { id: "claude", version: "2.1.280" },
          ],
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
      const updatedMachines = await hub.list("user");
      expect(updatedMachines[0]?.agents).toEqual([
        { id: "opencode", version: "1.2.20" },
        { id: "claude", version: "2.1.280" },
      ]);

      ws2.close();
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      vi.clearAllMocks();
    }
  });
});
