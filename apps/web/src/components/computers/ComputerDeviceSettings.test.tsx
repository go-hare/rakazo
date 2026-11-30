// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  listDaemonMachines,
  pinDaemonMachine,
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
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  OptionSelect: ({
    value,
    options,
    disabled,
    onValueChange,
    "aria-label": ariaLabel,
  }: {
    value: string | null;
    options: ReadonlyArray<{ value: string; label: string }>;
    disabled?: boolean;
    onValueChange: (value: string) => void;
    "aria-label"?: string;
  }) => (
    <select
      aria-label={ariaLabel}
      disabled={disabled}
      value={value ?? ""}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock("../../lib/daemon-machines", () => ({
  DAEMON_PERMISSION_OPTIONS: [
    { value: "default", label: "每次询问" },
    { value: "acceptEdits", label: "自动编辑" },
    { value: "bypassPermissions", label: "全自动免审批" },
    { value: "plan", label: "只读计划" },
  ],
  listDaemonMachines: vi.fn(),
  pinDaemonMachine: vi.fn(),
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

async function changeSelect(select: HTMLSelectElement | null | undefined, value: string) {
  if (!select) return;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("lists a connected daemon and does not offer the old computer command", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({ machines: [laptop], pins: {} });
  await act(async () => root.render(<ComputerDeviceSettings />));
  expect(host.textContent).toContain("Laptop");
  expect(host.textContent).toContain("Connected");
  expect(host.textContent).toContain("rakazo-daemon login");
  expect(host.textContent).not.toContain("host-computer");
  expect(host.textContent).not.toContain("Most recently connected");
});

it("switches a pinned bot back to the server", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({
    machines: [laptop],
    pins: { "bot-1": { machineId: "m1", cwd: "/work/scout", agent: "claude" } },
  });
  vi.mocked(rpc.bots.list).mockResolvedValue([{ id: "bot-1", name: "Scout" }] as Awaited<
    ReturnType<typeof rpc.bots.list>
  >);
  vi.mocked(pinDaemonMachine).mockResolvedValue();
  await act(async () => root.render(<ComputerDeviceSettings />));
  await changeSelect(host.querySelector("select"), "");
  await act(async () => host.querySelector("form")?.requestSubmit());
  expect(pinDaemonMachine).toHaveBeenCalledWith("bot-1", "", "/work/scout", "claude", "default");
});

it("pins a bot to a machine and directory", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({ machines: [laptop], pins: {} });
  vi.mocked(rpc.bots.list).mockResolvedValue([{ id: "bot-1", name: "Scout" }] as Awaited<
    ReturnType<typeof rpc.bots.list>
  >);
  vi.mocked(pinDaemonMachine).mockResolvedValue();
  await act(async () => root.render(<ComputerDeviceSettings />));
  const select = host.querySelector("select");
  const input = host.querySelector("input");
  expect(select?.getAttribute("aria-label")).toBe("Scout runs on");
  await changeSelect(select, "m1");
  if (input) input.value = "/work/scout";
  await act(async () => host.querySelector("form")?.requestSubmit());
  expect(pinDaemonMachine).toHaveBeenCalledWith("bot-1", "m1", "/work/scout", "claude", "default");
});

it("displays discovered CLIs from a connected daemon and lets bots pin any supported agent", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({
    machines: [
      {
        ...laptop,
        agents: [
          { id: "antigravity", version: "1.4.12" },
          { id: "opencode", version: "1.2.20" },
        ],
      },
    ],
    pins: { "bot-1": { machineId: "m1", cwd: "/work/shared", agent: "opencode" } },
  });
  vi.mocked(rpc.bots.list).mockResolvedValue([{ id: "bot-1", name: "Scout" }] as Awaited<
    ReturnType<typeof rpc.bots.list>
  >);
  vi.mocked(pinDaemonMachine).mockResolvedValue();
  await act(async () => root.render(<ComputerDeviceSettings />));
  const runtimesGrid = host.querySelector('[data-testid="machine-runtimes-m1"]');
  expect(runtimesGrid).not.toBeNull();
  expect(runtimesGrid?.textContent).toContain("antigravity");
  expect(runtimesGrid?.textContent).toContain("1.4.12");
  expect(runtimesGrid?.textContent).toContain("opencode");
  expect(runtimesGrid?.textContent).toContain("1.2.20");
  expect(runtimesGrid?.textContent).toContain("Scout");
  const selects = host.querySelectorAll("select");
  expect(selects[1]?.textContent).toContain("antigravity (1.4.12)");
  expect(selects[1]?.textContent).toContain("opencode (1.2.20)");
  await changeSelect(selects[1], "antigravity");
  await changeSelect(selects[2], "bypassPermissions");
  await act(async () => host.querySelector("form")?.requestSubmit());
  expect(pinDaemonMachine).toHaveBeenCalledWith(
    "bot-1",
    "m1",
    "/work/shared",
    "antigravity",
    "bypassPermissions",
  );
  const reprobeButton = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("重新探测"),
  );
  expect(reprobeButton).not.toBeUndefined();
  await act(async () => {
    reprobeButton?.click();
  });
  expect(probeDaemonMachine).toHaveBeenCalledWith("m1");
});

it("removes a connected computer and still lets a bot pinned to it switch back to Server", async () => {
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
  vi.mocked(pinDaemonMachine).mockResolvedValue();

  await act(async () => root.render(<ComputerDeviceSettings />));
  const removeButton = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Laptop"]');
  expect(removeButton).not.toBeNull();
  await act(async () => {
    removeButton?.click();
  });
  expect(revokeDaemonMachine).toHaveBeenCalledWith("m1");
  // Even after removing the last machine, the pinned bot stays visible so the user can move it to Server.
  const select = host.querySelector("select");
  expect(select?.value).toBe("");
  await act(async () => host.querySelector("form")?.requestSubmit());
  expect(pinDaemonMachine).toHaveBeenCalledWith("bot-1", "", "/work/scout", "claude", "default");
});
