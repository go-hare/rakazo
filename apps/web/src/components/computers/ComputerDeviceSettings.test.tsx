// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  listDaemonMachines,
  probeDaemonMachine,
  revokeDaemonMachine,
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
  listDaemonMachines: vi.fn(),
  probeDaemonMachine: vi.fn(async () => undefined),
  refreshDaemonMachinesCache: vi.fn(async () => ({ machines: [], pins: {} })),
  revokeDaemonMachine: vi.fn(),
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

const laptop = { id: "m1", name: "Laptop", online: true, cwd: "" };

it("lists a connected daemon and does not offer the old computer command", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({ machines: [laptop], pins: {} });
  await act(async () => root.render(<ComputerDeviceSettings />));
  expect(host.textContent).toContain("Laptop");
  expect(host.textContent).toContain("Connected");
  expect(host.textContent).toContain("rakazo-daemon login");
  expect(host.textContent).not.toContain("host-computer");
  expect(host.textContent).not.toContain("Most recently connected");
  expect(host.querySelectorAll("form")).toHaveLength(0);
  expect(host.querySelectorAll("select")).toHaveLength(0);
});

it("displays discovered CLI runtime cards, clickable bound bot links, and reprobe action", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({
    machines: [
      {
        ...laptop,
        agents: [
          { id: "antigravity", version: "1.4.12", command: "agy" },
          { id: "opencode", version: "1.2.20", command: "opencode" },
        ],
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
  expect(runtimesGrid?.textContent).toContain("1.4.12");
  expect(runtimesGrid?.textContent).toContain("opencode");
  expect(runtimesGrid?.textContent).toContain("1.2.20");
  expect(runtimesGrid?.textContent).toContain("暂未绑定 Bot");
  expect(host.querySelectorAll("form")).toHaveLength(0);

  const botButton = Array.from(runtimesGrid?.querySelectorAll("button") ?? []).find((button) =>
    button.textContent?.includes("Scout"),
  );
  expect(botButton).not.toBeUndefined();
  await act(async () => {
    botButton?.click();
  });
  expect(onOpenBot).toHaveBeenCalledWith("bot-1");

  const reprobeButton = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("重新探测"),
  );
  expect(reprobeButton).not.toBeUndefined();
  await act(async () => {
    reprobeButton?.click();
  });
  expect(probeDaemonMachine).toHaveBeenCalledWith("m1");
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
  expect(removeButton).not.toBeNull();
  await act(async () => {
    removeButton?.click();
  });
  expect(revokeDaemonMachine).toHaveBeenCalledWith("m1");
  expect(host.textContent).not.toContain("Laptop");
});
