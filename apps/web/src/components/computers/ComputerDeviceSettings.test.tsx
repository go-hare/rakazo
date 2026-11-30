// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createCloudSandboxMachine,
  listDaemonMachines,
  probeDaemonMachine,
  revokeDaemonMachine,
  sleepDaemonMachine,
  wakeDaemonMachine,
} from "../../lib/daemon-machines";
import { rpc } from "../../lib/query/rpc";
import { ComputerDeviceSettings } from "./ComputerDeviceSettings";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button {...props} />,
}));
vi.mock("../../lib/daemon-machines", () => ({
  createCloudSandboxMachine: vi.fn(),
  listDaemonMachines: vi.fn(),
  probeDaemonMachine: vi.fn(async () => undefined),
  refreshDaemonMachinesCache: vi.fn(async () => ({ machines: [], pins: {} })),
  revokeDaemonMachine: vi.fn(),
  sleepDaemonMachine: vi.fn(async () => undefined),
  wakeDaemonMachine: vi.fn(async () => ({ online: true })),
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { bots: { list: vi.fn(async () => []), update: vi.fn() } },
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const laptop = { id: "m1", name: "Laptop", kind: "local" as const, online: true, cwd: "" };

it("lists a connected daemon and supports creating a cloud sandbox", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({ machines: [laptop], pins: {} });
  vi.mocked(createCloudSandboxMachine).mockResolvedValue({
    id: "c1",
    name: "Cloud Sandbox 1",
    kind: "cloud",
    online: true,
    cwd: "/workspace",
  });
  await act(async () => root.render(<ComputerDeviceSettings />));
  expect(host.textContent).toContain("Laptop");
  expect(host.textContent).toContain("本机");
  expect(host.textContent).toContain("Connected");
  expect(host.textContent).toContain("rakazo-daemon login");
  expect(host.querySelectorAll("form")).toHaveLength(0);
  expect(host.querySelectorAll("select")).toHaveLength(0);

  const createBtn = host.querySelector<HTMLButtonElement>('[data-testid="create-cloud-sandbox-btn"]');
  expect(createBtn).not.toBeNull();
  await act(async () => {
    createBtn?.click();
  });
  expect(createCloudSandboxMachine).toHaveBeenCalledTimes(1);
});

it("displays discovered CLI runtime cards, clickable bound bot links, and cloud sleep/wake", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({
    machines: [
      {
        ...laptop,
        agents: [
          { id: "antigravity", version: "1.4.12", command: "agy" },
          { id: "opencode", version: "1.2.20", command: "opencode" },
        ],
      },
      {
        id: "c1",
        name: "Cloud Sandbox 1",
        kind: "cloud",
        status: "sleeping",
        online: false,
        cwd: "/workspace",
      },
    ],
    pins: { "bot-1": { machineId: "m1", cwd: "/work/shared", agent: "opencode" } },
  });
  vi.mocked(rpc.bots.list).mockResolvedValue([{ id: "bot-1", name: "Scout" }] as Awaited<
    ReturnType<typeof rpc.bots.list>
  >);
  const onOpenBot = vi.fn();
  await act(async () => root.render(<ComputerDeviceSettings onOpenBot={onOpenBot} />));

  const runtimesGrid = host.querySelector('[data-testid="machine-runtimes-m1"]');
  expect(runtimesGrid).not.toBeNull();
  expect(runtimesGrid?.textContent).toContain("antigravity");
  expect(runtimesGrid?.textContent).toContain("opencode");
  expect(host.textContent).toContain("云沙箱");
  expect(host.textContent).toContain("休眠中");

  const botButton = Array.from(runtimesGrid?.querySelectorAll("button") ?? []).find((button) =>
    button.textContent?.includes("Scout"),
  );
  await act(async () => {
    botButton?.click();
  });
  expect(onOpenBot).toHaveBeenCalledWith("bot-1");

  const wakeButton = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("唤醒"),
  );
  await act(async () => {
    wakeButton?.click();
  });
  expect(wakeDaemonMachine).toHaveBeenCalledWith("c1");

  const reprobeButton = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("重新探测"),
  );
  await act(async () => {
    reprobeButton?.click();
  });
  expect(probeDaemonMachine).toHaveBeenCalledWith("m1");
  expect(sleepDaemonMachine).not.toHaveBeenCalled();
});

it("removes a connected computer", async () => {
  vi.mocked(listDaemonMachines)
    .mockResolvedValueOnce({
      machines: [laptop],
      pins: { "bot-1": { machineId: "m1", cwd: "/work/scout", agent: "claude" } },
    })
    .mockResolvedValueOnce({
      machines: [],
      pins: { "bot-1": { machineId: "m1", cwd: "/work/scout", agent: "claude" } },
    });
  vi.mocked(rpc.bots.list).mockResolvedValue([{ id: "bot-1", name: "Scout" }] as Awaited<
    ReturnType<typeof rpc.bots.list>
  >);
  vi.mocked(revokeDaemonMachine).mockResolvedValue();

  await act(async () => root.render(<ComputerDeviceSettings />));
  const removeButton = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Laptop"]');
  await act(async () => {
    removeButton?.click();
  });
  expect(revokeDaemonMachine).toHaveBeenCalledWith("m1");
  expect(host.textContent).not.toContain("Laptop");
});
