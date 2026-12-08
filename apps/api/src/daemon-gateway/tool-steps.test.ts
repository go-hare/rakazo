import { describe, expect, it } from "vitest";
import {
  buildDaemonToolSteps,
  extractDaemonToolSummary,
  formatDaemonToolInput,
  formatDaemonToolName,
  formatDaemonToolOutput,
} from "./tool-steps.js";

describe("daemon tool step formatting", () => {
  it("strips internal MCP prefixes and formats built-in and third-party MCP tools cleanly", () => {
    expect(formatDaemonToolName("mcp__rakazo__list_fleet")).toBe("List fleet");
    expect(formatDaemonToolName("mcp__multica-plugins__ticket_comment")).toBe("Comment on ticket");
    expect(formatDaemonToolName("mcp__multica-plugins__custom_action")).toBe("Custom action");
    expect(formatDaemonToolName("mcp__github__list_pull_requests")).toBe(
      "github · List pull requests",
    );
    expect(formatDaemonToolName("PowerShell")).toBe("PowerShell");
    expect(formatDaemonToolName("Bash")).toBe("Bash");
  });

  it("extracts concise summaries for shell, file, search, and ticket tools", () => {
    expect(extractDaemonToolSummary("PowerShell", { command: "git status --short" })).toBe(
      "git status --short",
    );
    expect(
      extractDaemonToolSummary("Read", {
        file_path: "/Users/apple/work-py/bots/rakazo/apps/api/src/app.ts",
      }),
    ).toBe("…/api/src/app.ts");
    expect(
      extractDaemonToolSummary("Grep", {
        pattern: "dispatchRun",
        path: "apps/api/src",
      }),
    ).toBe("dispatchRun (apps/api/src)");
    expect(
      extractDaemonToolSummary("mcp__multica-plugins__ticket_update", {
        ref: "RAK-14",
        status: "review",
      }),
    ).toBe("RAK-14 → review");
  });

  it("redacts secrets in input and output previews and bounds length", () => {
    const input = formatDaemonToolInput("WebFetch", {
      url: "https://example.com",
      api_key: "secret-should-hide",
      header: "Bearer abcdefghijklmnopqrstuvwxyz",
    });
    expect(input).toContain('"[REDACTED]"');
    expect(input).not.toContain("secret-should-hide");
    expect(input).not.toContain("abcdefghijklmnopqrstuvwxyz");

    const output = formatDaemonToolOutput("token=mul_1234567890abcdef", true);
    expect(output).toContain("[REDACTED]");
    expect(output).toContain("… (truncated)");
    expect(output).not.toContain("mul_1234567890abcdef");
  });

  it("merges consecutive detail-less identical steps while keeping inspectable steps distinct", () => {
    const steps = buildDaemonToolSteps([
      { rawTool: "PowerShell", label: "PowerShell", phase: "completed", ok: true },
      { rawTool: "PowerShell", label: "PowerShell", phase: "completed", ok: true },
      {
        rawTool: "Bash",
        label: "Bash",
        phase: "completed",
        ok: true,
        summary: "git status",
        input: "git status",
        output: "On branch main",
      },
      {
        rawTool: "Bash",
        label: "Bash",
        phase: "completed",
        ok: false,
        summary: "pnpm test",
        input: "pnpm test",
        output: "Error: 1 test failed",
      },
    ]);

    expect(steps).toEqual([
      { label: "PowerShell", count: 2, status: "succeeded", outcomes: { succeeded: 2 } },
      {
        label: "Bash",
        count: 1,
        status: "succeeded",
        summary: "git status",
        input: "git status",
        output: "On branch main",
        outcomes: { succeeded: 1 },
      },
      {
        label: "Bash",
        count: 1,
        status: "failed",
        summary: "pnpm test",
        input: "pnpm test",
        output: "Error: 1 test failed",
        outcomes: { failed: 1 },
      },
    ]);
  });
});
