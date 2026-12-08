import type { MessageBlock } from "@rakazo/contracts";

export type ToolStepBlock = Extract<MessageBlock, { kind: "steps" }>;
export type ToolStepItem = ToolStepBlock["steps"][number];

export interface DaemonToolRecord {
  rawTool: string;
  label: string;
  phase: "started" | "completed";
  ok?: boolean;
  summary?: string;
  input?: string;
  output?: string;
}

const MAX_SUMMARY_CHARS = 96;
const MAX_INPUT_CHARS = 4000;
const MAX_OUTPUT_CHARS = 6000;

const RAKAZO_BUILTIN_TOOL_LABELS: Record<string, string> = {
  list_fleet: "List fleet",
  message_bot: "Message bot",
  handoff_to_bot: "Handoff to bot",
  board_tickets: "Board tickets",
  ticket_get: "Get ticket",
  ticket_create: "Create ticket",
  ticket_update: "Update ticket",
  ticket_comment: "Comment on ticket",
};

const INTERNAL_MCP_SERVERS = new Set(["rakazo", "multica-plugins", "multica_plugins"]);

const SENSITIVE_KEY_RE =
  /(?:^|_|-)(?:token|secret|password|passwd|api_?key|access_?key|private_?key|authorization|cookie|credential)(?:$|_|-)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|mul|mdt|mat)_[A-Za-z0-9_-]{12,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

function humanizeSegment(raw: string): string {
  const spaced = raw.replace(/[_-]+/g, " ").trim();
  if (!spaced) return raw;
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Normalizes a raw CLI or MCP tool name into a clean human-readable label.
 * Strips internal MCP prefixes (`mcp__rakazo__*`, `mcp__multica-plugins__*`)
 * while preserving concise external server namespaces (`github · list issues`).
 */
export function formatDaemonToolName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Tool";

  const mcpMatch = /^mcp__([^_](?:.*?[^_])?)__(.+)$/.exec(trimmed);
  if (mcpMatch) {
    const server = mcpMatch[1]!.trim();
    const tool = mcpMatch[2]!.trim();
    const known = RAKAZO_BUILTIN_TOOL_LABELS[tool];
    if (known) return known;
    if (INTERNAL_MCP_SERVERS.has(server.toLowerCase())) {
      return humanizeSegment(tool);
    }
    return `${server} · ${humanizeSegment(tool)}`;
  }

  const known = RAKAZO_BUILTIN_TOOL_LABELS[trimmed];
  if (known) return known;

  return trimmed;
}

function collapseSingleLine(value: string, maxChars = MAX_SUMMARY_CHARS): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

function shortenPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized) return "";
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 3) return normalized;
  return `…/${segments.slice(-3).join("/")}`;
}

function stringField(input: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function redactText(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function redactObject(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 40).map((item) => redactObject(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redactObject(val, depth + 1);
    }
    return out;
  }
  return value;
}

function truncateText(text: string, maxChars: number, alreadyTruncated = false): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return "";
  if (trimmed.length > maxChars) {
    return `${trimmed.slice(0, maxChars).trimEnd()}\n… (truncated)`;
  }
  if (alreadyTruncated) {
    return `${trimmed}\n… (truncated)`;
  }
  return trimmed;
}

/**
 * Extracts a compact one-line summary of what a tool call is operating on
 * (shell command, file path, search pattern, ticket ref, URL, etc.).
 */
export function extractDaemonToolSummary(
  rawTool: string,
  input?: Record<string, unknown> | null,
): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;

  const baseName = rawTool.replace(/^mcp__[^_](?:.*?[^_])?__/, "").toLowerCase();

  if (
    baseName === "bash" ||
    baseName === "powershell" ||
    baseName === "shell" ||
    baseName === "exec_command" ||
    baseName === "run_command" ||
    baseName === "terminal"
  ) {
    const cmd = stringField(input, ["command", "cmd", "script"]);
    const desc = stringField(input, ["description"]);
    const chosen = cmd || desc;
    return chosen ? collapseSingleLine(redactText(chosen)) : undefined;
  }

  if (
    baseName === "read" ||
    baseName === "write" ||
    baseName === "edit" ||
    baseName === "multiedit" ||
    baseName === "notebookedit" ||
    baseName === "view_file" ||
    baseName === "read_file"
  ) {
    const filePath = stringField(input, ["file_path", "path", "notebook_path", "target_file"]);
    return filePath ? collapseSingleLine(shortenPath(filePath)) : undefined;
  }

  if (baseName === "grep" || baseName === "ripgrep" || baseName === "glob" || baseName === "find_files") {
    const pattern = stringField(input, ["pattern", "query", "glob"]);
    const targetPath = stringField(input, ["path", "directory"]);
    if (pattern && targetPath) {
      return collapseSingleLine(`${pattern} (${shortenPath(targetPath)})`);
    }
    if (pattern) return collapseSingleLine(pattern);
    if (targetPath) return collapseSingleLine(shortenPath(targetPath));
    return undefined;
  }

  if (baseName === "webfetch" || baseName === "websearch" || baseName === "web_search") {
    const target = stringField(input, ["url", "query"]);
    return target ? collapseSingleLine(redactText(target)) : undefined;
  }

  if (baseName === "skill") {
    const skill = stringField(input, ["skill", "name"]);
    return skill ? collapseSingleLine(skill) : undefined;
  }

  if (baseName === "toolsearch") {
    const query = stringField(input, ["query"]);
    return query ? collapseSingleLine(query) : undefined;
  }

  if (baseName === "agent" || baseName === "task" || baseName === "subagent") {
    const desc = stringField(input, ["description", "prompt"]);
    return desc ? collapseSingleLine(desc) : undefined;
  }

  if (baseName === "ticket_get" || baseName === "ticket_comment" || baseName === "ticket_update") {
    const ref = stringField(input, ["ref", "ticketId", "ticket_id", "id"]);
    const status = stringField(input, ["status"]);
    if (ref && status) return collapseSingleLine(`${ref} → ${status}`);
    if (ref) return collapseSingleLine(ref);
    return status ? collapseSingleLine(status) : undefined;
  }

  if (baseName === "ticket_create") {
    const title = stringField(input, ["title"]);
    return title ? collapseSingleLine(title) : undefined;
  }

  if (baseName === "message_bot" || baseName === "handoff_to_bot") {
    const target = stringField(input, ["confirm_name", "bot_id"]);
    return target ? collapseSingleLine(target) : undefined;
  }

  const fallback = stringField(input, [
    "command",
    "file_path",
    "path",
    "pattern",
    "query",
    "url",
    "ref",
    "title",
    "name",
    "description",
  ]);
  return fallback ? collapseSingleLine(redactText(fallback)) : undefined;
}

/**
 * Formats tool input into a bounded, redacted preview string for expandable UI inspection.
 */
export function formatDaemonToolInput(
  rawTool: string,
  input?: Record<string, unknown> | null,
): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const keys = Object.keys(input);
  if (keys.length === 0) return undefined;

  const baseName = rawTool.replace(/^mcp__[^_](?:.*?[^_])?__/, "").toLowerCase();
  if (
    (baseName === "bash" ||
      baseName === "powershell" ||
      baseName === "shell" ||
      baseName === "exec_command") &&
    typeof input.command === "string" &&
    input.command.trim()
  ) {
    const cmd = redactText(input.command.trim());
    const desc = typeof input.description === "string" ? input.description.trim() : "";
    const text = desc && desc !== cmd ? `# ${desc}\n${cmd}` : cmd;
    return truncateText(text, MAX_INPUT_CHARS);
  }

  try {
    const scrubbed = redactObject(input);
    const json = JSON.stringify(scrubbed, null, 2);
    return truncateText(json, MAX_INPUT_CHARS);
  } catch {
    return undefined;
  }
}

/**
 * Formats tool output into a bounded, redacted preview string for expandable UI inspection.
 */
export function formatDaemonToolOutput(
  output?: string | null,
  truncated = false,
): string | undefined {
  if (typeof output !== "string") return undefined;
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  return truncateText(redactText(trimmed), MAX_OUTPUT_CHARS, truncated);
}

/**
 * Converts tracked daemon tool invocations into clean `ToolStepItem[]`.
 * Consecutive identical steps that carry no summary/input/output collapse into `count: N`;
 * steps with distinct summaries or inspectable payloads stay as individual rows.
 */
export function buildDaemonToolSteps(tools: Iterable<DaemonToolRecord>): ToolStepItem[] {
  const out: ToolStepItem[] = [];

  for (const tool of tools) {
    const status: ToolStepItem["status"] =
      tool.phase === "started"
        ? "running"
        : tool.ok === false
          ? "failed"
          : "succeeded";

    const hasDetail = Boolean(tool.summary || tool.input || tool.output);
    const prev = out.at(-1);

    if (
      !hasDetail &&
      prev &&
      !prev.summary &&
      !prev.input &&
      !prev.output &&
      !prev.note &&
      prev.label === tool.label &&
      prev.status === status
    ) {
      prev.count += 1;
      if (status === "succeeded") {
        prev.outcomes = { ...(prev.outcomes ?? {}), succeeded: (prev.outcomes?.succeeded ?? 0) + 1 };
      } else if (status === "failed") {
        prev.outcomes = { ...(prev.outcomes ?? {}), failed: (prev.outcomes?.failed ?? 0) + 1 };
      }
      continue;
    }

    const step: ToolStepItem = {
      label: tool.label,
      count: 1,
      status,
      ...(tool.summary ? { summary: tool.summary } : {}),
      ...(tool.input ? { input: tool.input } : {}),
      ...(tool.output ? { output: tool.output } : {}),
      ...(status === "succeeded"
        ? { outcomes: { succeeded: 1 } }
        : status === "failed"
          ? { outcomes: { failed: 1 } }
          : {}),
    };
    out.push(step);
  }

  return out;
}
