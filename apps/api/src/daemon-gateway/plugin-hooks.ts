import { randomUUID } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { TicketChangeNotifier } from "@rakazo/adapters";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { executeDaemonTeamToolForRun } from "../daemon-team.js";
import type { TeamPluginHookTool } from "./types.js";

export const RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID = "rakazo-builtin";

/**
 * Built-in Rakazo team & board tools advertised to `team` Go Daemon via `Task.PluginHookTools`.
 * The daemon mounts these in its local MCP HTTP server (`multica-plugins` / `rakazo-tools`)
 * and forwards every `tools/call` to `POST /api/daemon/tasks/:taskId/plugin-hooks`.
 */
export const RAKAZO_PLUGIN_HOOK_TOOLS: readonly TeamPluginHookTool[] = [
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "list_fleet",
    name: "list_fleet",
    description: "List bots and groups in the current Rakazo space so you know who to message or assign tickets to.",
    input_schema: { type: "object", properties: {} },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "message_bot",
    name: "message_bot",
    description: "Send a direct message to another bot in the space.",
    input_schema: {
      type: "object",
      properties: {
        bot_id: { type: "string", description: "Target bot ID from list_fleet" },
        confirm_name: { type: "string", description: "Exact target bot name" },
        message: { type: "string", description: "Message content" },
        intent: {
          type: "string",
          enum: ["request", "result", "question", "status", "fyi"],
        },
      },
      required: ["message"],
    },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "handoff_to_bot",
    name: "handoff_to_bot",
    description: "Hand off the current group conversation turn to another bot in the same group.",
    input_schema: {
      type: "object",
      properties: {
        bot_id: { type: "string" },
        confirm_name: { type: "string" },
        message: { type: "string" },
      },
      required: ["message"],
    },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "board_tickets",
    name: "board_tickets",
    description: "List tickets on the space board, optionally filtered by status, ownerBotId, or projectId.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string" },
        ownerBotId: { type: "string" },
        projectId: { type: "string" },
        cursor: { type: "string" },
      },
    },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "ticket_get",
    name: "ticket_get",
    description: "Fetch full details and comment history for a board ticket by ref (e.g. RAK-12) or id.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Ticket reference (e.g. RAK-12) or ticket ID" },
      },
      required: ["ref"],
    },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "ticket_create",
    name: "ticket_create",
    description: "Create a new ticket on the board. Tickets created from chat dispatch asynchronously in their own isolated thread.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        status: { type: "string" },
        priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
        ownerBotId: { type: "string" },
        projectId: { type: "string" },
        parentRef: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
      },
      required: ["title"],
    },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "ticket_update",
    name: "ticket_update",
    description: "Update a board ticket's status, assignee, title, description, priority, labels, or project.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Ticket reference (e.g. RAK-12) or ID" },
        status: { type: "string" },
        ownerBotId: { type: ["string", "null"] },
        title: { type: "string" },
        description: { type: ["string", "null"] },
        priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
        projectId: { type: ["string", "null"] },
        labels: { type: "array", items: { type: "string" } },
      },
      required: ["ref"],
    },
  },
  {
    installation_id: RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID,
    hook_key: "ticket_comment",
    name: "ticket_comment",
    description: "Post a progress update or review comment on a board ticket.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Ticket reference (e.g. RAK-12) or ID" },
        body: { type: "string", description: "Comment markdown body" },
      },
      required: ["ref", "body"],
    },
  },
];

export async function invokeRakazoPluginHook(deps: {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify">;
  jobs?: JobPublisher;
  onTicketChange?: TicketChangeNotifier;
  onTicketToolCalled?: (runId: string, tool: "ticket_update" | "ticket_comment") => void;
  runId: string;
  installationId: string;
  hookKey: string;
  input: Record<string, unknown>;
}): Promise<{ status: "ok" | "error"; output?: unknown; error?: string }> {
  if (deps.installationId !== RAKAZO_BUILTIN_PLUGIN_INSTALLATION_ID) {
    return {
      status: "error",
      error: `Unknown plugin installation: ${deps.installationId}`,
    };
  }
  const result = await executeDaemonTeamToolForRun({
    prisma: deps.prisma,
    events: deps.events,
    jobs: deps.jobs,
    onTicketChange: deps.onTicketChange,
    onTicketToolCalled: (tool) => deps.onTicketToolCalled?.(deps.runId, tool),
    runId: deps.runId,
    tool: deps.hookKey,
    args: deps.input,
    deliveryKey: randomUUID(),
  });
  if (!result.ok) {
    return { status: "error", error: result.error };
  }
  try {
    return { status: "ok", output: JSON.parse(result.text) };
  } catch {
    return { status: "ok", output: { text: result.text } };
  }
}
