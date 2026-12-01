// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createCloudSandboxMachine,
  getCloudSandboxLogs,
  listCloudSandboxProviders,
  listDaemonMachines,
  probeDaemonMachine,
  recreateDaemonMachine,
  revokeDaemonMachine,
  setDaemonMachineSharing,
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
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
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
  createCloudSandboxMachine: vi.fn(),
  getCloudSandboxLogs: vi.fn(async () => "[daemon] connected to server"),
  listCloudSandboxProviders: vi.fn(async () => [
    {
      id: "docker",
      label: "Docker（本机 / 自托管）",
      description: "Docker Engine",
      available: true,
      supportsGui: true,
      guiAvailable: true,
      isDefault: true,
    },
    {
      id: "e2b",
      label: "E2B Serverless 云沙箱",
      description: "E2B",
      available: false,
      reason: "未配置 E2B_API_KEY",
      supportsGui: true,
      guiAvailable: false,
      isDefault: false,
    },
  ]),
  listDaemonMachines: vi.fn(),
  probeDaemonMachine: vi.fn(async () => undefined),
  recreateDaemonMachine: vi.fn(async () => ({ ok: true, online: true })),
  refreshDaemonMachinesCache: vi.fn(async () => ({ machines: [], pins: {} })),
  revokeDaemonMachine: vi.fn(),
  setDaemonMachineSharing: vi.fn(async (_id: string, spaceId: string | null) => ({
    ok: true,
    spaceId,
  })),
  sleepDaemonMachine: vi.fn(async () => undefined),
  wakeDaemonMachine: vi.fn(async () => ({ online: true })),
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: { bots: { list: vi.fn(async () => []), update: vi.fn() } },
  selectedSpaceId: vi.fn(() => "space-1"),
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

it("lists providers and creates a GUI cloud computer via selected driver", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({ machines: [laptop], pins: {} });
  vi.mocked(createCloudSandboxMachine).mockResolvedValue({
    id: "c1",
    name: "Cloud Computer 1",
    kind: "cloud",
    sandboxProvider: "docker",
    guiEnabled: true,
    guiUrl: "http://127.0.0.1:59001/vnc.html",
    online: true,
    cwd: "/workspace",
  });
  await act(async () => root.render(<ComputerDeviceSettings />));
  expect(listCloudSandboxProviders).toHaveBeenCalled();
  expect(host.textContent).toContain("Laptop");
  expect(host.textContent).toContain("本机");

  const guiToggle = host.querySelector<HTMLButtonElement>('[data-testid="cloud-gui-toggle"]');
  expect(guiToggle).not.toBeNull();
  await act(async () => {
    guiToggle?.click();
  });

  const createBtn = host.querySelector<HTMLButtonElement>('[data-testid="create-cloud-sandbox-btn"]');
  expect(createBtn?.textContent).toContain("创建云电脑");
  await act(async () => {
    createBtn?.click();
  });
  expect(createCloudSandboxMachine).toHaveBeenCalledWith({ provider: "docker", gui: true });
});

it("displays runtime cards, GUI desktop viewer button, clickable bot links, and cloud sleep/wake", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({
    machines: [
      {
        ...laptop,
        agents: [
          { id: "antigravity", version: "1.4.12", command: "agy" },
          { id: "opencode", version: "1.19.6", command: "opencode" },
        ],
      },
      {
        id: "c1",
        name: "Cloud Computer 1",
        kind: "cloud",
        sandboxProvider: "docker",
        guiEnabled: true,
        guiUrl: "http://127.0.0.1:59001/vnc.html?autoconnect=true",
        status: "running",
        online: true,
        cwd: "/workspace",
      },
      {
        id: "c2",
        name: "Cloud Sandbox 2",
        kind: "cloud",
        sandboxProvider: "e2b",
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

  const openGuiBtn = host.querySelector<HTMLButtonElement>('[data-testid="open-gui-c1"]');
  expect(openGuiBtn).not.toBeNull();
  await act(async () => {
    openGuiBtn?.click();
  });
  expect(host.textContent).toContain("Cloud Computer 1 · 云电脑桌面");

  const logsBtn = host.querySelector<HTMLButtonElement>('[data-testid="logs-c1"]');
  expect(logsBtn).not.toBeNull();
  await act(async () => {
    logsBtn?.click();
  });
  expect(getCloudSandboxLogs).toHaveBeenCalledWith("c1", 200);
  expect(host.textContent).toContain("[daemon] connected to server");

  const botButton = Array.from(
    host.querySelector('[data-testid="machine-runtimes-m1"]')?.querySelectorAll("button") ?? [],
  ).find((button) => button.textContent?.includes("Scout"));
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
  expect(wakeDaemonMachine).toHaveBeenCalledWith("c2");

  const sleepButton = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("休眠"),
  );
  await act(async () => {
    sleepButton?.click();
  });
  expect(sleepDaemonMachine).toHaveBeenCalledWith("c1");

  const recreateButton = host.querySelector<HTMLButtonElement>('[data-testid="recreate-c1"]');
  expect(recreateButton?.textContent).toContain("升级重建");
  await act(async () => {
    recreateButton?.click();
  });
  expect(recreateDaemonMachine).toHaveBeenCalledWith("c1");

  const reprobeButton = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("重新探测"),
  );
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
  await act(async () => {
    removeButton?.click();
  });
  expect(revokeDaemonMachine).toHaveBeenCalledWith("m1");
  expect(host.textContent).not.toContain("Laptop");
});

it("toggles space sharing for an owned machine", async () => {
  vi.mocked(listDaemonMachines)
    .mockResolvedValueOnce({
      machines: [{ ...laptop, isOwner: true, shared: false, spaceId: null }],
      pins: {},
    })
    .mockResolvedValueOnce({
      machines: [{ ...laptop, isOwner: true, shared: true, spaceId: "space-1" }],
      pins: {},
    });

  await act(async () => root.render(<ComputerDeviceSettings spaceId="space-1" />));
  const shareButton = host.querySelector<HTMLButtonElement>('[data-testid="share-m1"]');
  expect(shareButton?.textContent).toContain("共享给空间");
  expect(host.querySelector('[data-testid="shared-badge-m1"]')).toBeNull();

  await act(async () => {
    shareButton?.click();
  });
  expect(setDaemonMachineSharing).toHaveBeenCalledWith("m1", "space-1");
  expect(host.querySelector('[data-testid="shared-badge-m1"]')?.textContent).toContain("空间共享");
  expect(host.querySelector('[data-testid="share-m1"]')?.textContent).toContain("取消共享");
});

it("hides owner-only controls for a teammate viewing a space-shared cloud computer while keeping logs and desktop access", async () => {
  vi.mocked(listDaemonMachines).mockResolvedValue({
    machines: [
      {
        id: "c-shared",
        name: "Team GUI Box",
        kind: "cloud",
        sandboxProvider: "docker",
        guiEnabled: true,
        guiUrl: "/api/machines/c-shared/gui/vnc.html",
        status: "running",
        online: true,
        cwd: "/workspace",
        spaceId: "space-1",
        shared: true,
        isOwner: false,
      },
    ],
    pins: {},
  });

  await act(async () => root.render(<ComputerDeviceSettings spaceId="space-1" />));
  expect(host.querySelector('[data-testid="shared-badge-c-shared"]')?.textContent).toContain("空间共享");
  expect(host.querySelector('[data-testid="open-gui-c-shared"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="logs-c-shared"]')).not.toBeNull();
  // Owner-only destructive / sharing actions must be hidden for teammates
  expect(host.querySelector('[data-testid="share-c-shared"]')).toBeNull();
  expect(host.querySelector('[data-testid="recreate-c-shared"]')).toBeNull();
  expect(host.querySelector('button[aria-label="Remove Team GUI Box"]')).toBeNull();
});
