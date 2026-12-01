import * as z from "zod";
import { Id } from "../ids.js";
import { MessageBlock } from "../threads/message-blocks.js";

export const TICKET_STATUSES = [
  "backlog",
  "todo",
  "doing",
  "review",
  "blocked",
  "done",
  "closed",
] as const;
export type BuiltinTicketStatus = (typeof TICKET_STATUSES)[number];
export const TicketStatusKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(
    /^[a-z][a-z0-9_-]*$/,
    "Status key must start with a lowercase letter and contain only lowercase letters, digits, underscores, or hyphens",
  );
export const TicketStatusSchema = TicketStatusKeySchema;
export type TicketStatus = z.infer<typeof TicketStatusSchema>;

export const BOARD_STATUS_CATEGORIES = ["unstarted", "started", "done", "closed"] as const;
export const BoardStatusCategorySchema = z.enum(BOARD_STATUS_CATEGORIES);
export type BoardStatusCategory = z.infer<typeof BoardStatusCategorySchema>;

export const BOARD_STATUS_ICONS = [
  "dotted",
  "circle",
  "half",
  "three_quarters",
  "check",
  "slash",
  "cross",
] as const;
export const BoardStatusIconSchema = z.enum(BOARD_STATUS_ICONS);
export type BoardStatusIcon = z.infer<typeof BoardStatusIconSchema>;

export const BoardStatusConfigSchema = z.object({
  key: TicketStatusKeySchema,
  name: z.string().trim().min(1).max(40),
  description: z.string().max(240).default(""),
  category: BoardStatusCategorySchema,
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#6b7280"),
  icon: BoardStatusIconSchema,
  isSystem: z.boolean().default(false),
});
export type BoardStatusConfig = z.infer<typeof BoardStatusConfigSchema>;

export const BoardWorkflowHandlerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({ type: z.literal("bot"), botId: Id }),
]);
export type BoardWorkflowHandler = z.infer<typeof BoardWorkflowHandlerSchema>;

export const BoardWorkflowStepSchema = z.object({
  statusKey: TicketStatusKeySchema,
  handler: BoardWorkflowHandlerSchema.default({ type: "none" }),
  instructions: z.string().max(4000).default(""),
  nextStatusKey: TicketStatusKeySchema.nullable().optional(),
  backStatusKey: TicketStatusKeySchema.nullable().optional(),
});
export type BoardWorkflowStep = z.infer<typeof BoardWorkflowStepSchema>;

export const BoardLabelConfigSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(40),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#3b82f6"),
  description: z.string().max(200).default(""),
});
export type BoardLabelConfig = z.infer<typeof BoardLabelConfigSchema>;

export const BOARD_PROPERTY_TYPES = [
  "text",
  "number",
  "select",
  "date",
  "checkbox",
  "url",
] as const;
export const BoardPropertyTypeSchema = z.enum(BOARD_PROPERTY_TYPES);
export type BoardPropertyType = z.infer<typeof BoardPropertyTypeSchema>;

export const BoardPropertyOptionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(60),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#6b7280"),
});
export type BoardPropertyOption = z.infer<typeof BoardPropertyOptionSchema>;

export const BoardPropertyDefSchema = z.object({
  id: z.string().trim().min(1).max(64),
  key: TicketStatusKeySchema,
  name: z.string().trim().min(1).max(60),
  type: BoardPropertyTypeSchema,
  description: z.string().max(200).default(""),
  options: z.array(BoardPropertyOptionSchema).max(30).default([]),
});
export type BoardPropertyDef = z.infer<typeof BoardPropertyDefSchema>;

export const BoardQuickActionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  description: z.string().max(200).default(""),
  prompt: z.string().trim().min(1).max(4000),
  targetBotId: Id.nullable().optional(),
  setStatus: TicketStatusKeySchema.nullable().optional(),
});
export type BoardQuickAction = z.infer<typeof BoardQuickActionSchema>;

export const TicketCustomPropertyValueSchema = z.union([
  z.string().max(2000),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type TicketCustomPropertyValue = z.infer<typeof TicketCustomPropertyValueSchema>;
export const TicketCustomPropertiesSchema = z.record(z.string(), TicketCustomPropertyValueSchema);
export type TicketCustomProperties = z.infer<typeof TicketCustomPropertiesSchema>;

export const BoardWorkflowDefinitionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300).default(""),
  isDefault: z.boolean().default(false),
  steps: z.array(BoardWorkflowStepSchema).min(3).max(30),
});
export type BoardWorkflowDefinition = z.infer<typeof BoardWorkflowDefinitionSchema>;

export const BoardProjectConfigSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  description: z.string().max(240).default(""),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#6b7280"),
  workflowId: z.string().trim().min(1).max(64).nullable().optional(),
  cwd: z.string().trim().max(500).nullable().optional(),
  repoUrl: z.string().trim().max(500).nullable().optional(),
});
export type BoardProjectConfig = z.infer<typeof BoardProjectConfigSchema>;

export interface ResolvedProjectExecutionTarget {
  cwd: string;
  repoUrl?: string;
  source: "project_cwd" | "project_repo" | "bot_fallback";
  projectId?: string;
  projectName?: string;
}

function sanitizeProjectWorkspaceSlug(project: Pick<BoardProjectConfig, "id" | "name">): string {
  const fromName = project.name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const fromId = project.id
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return fromName || fromId || "project";
}

function isCloudWorkspacePath(value: string): boolean {
  return value === "/workspace" || value.startsWith("/workspace/");
}

/**
 * Resolves the effective working directory (and optional auto-clone Git repo URL)
 * for a ticket run:
 * - Local machine: prefers `project.cwd` (with optional `project.repoUrl` for auto-clone),
 *   falling back to the Bot's default `fallbackCwd`.
 * - Cloud sandbox: prefers `project.cwd` when it lives under `/workspace`, otherwise derives
 *   `/workspace/<slug>` when `project.repoUrl` is configured, falling back to `fallbackCwd || "/workspace"`.
 */
export function resolveProjectExecutionTarget(input: {
  project?: BoardProjectConfig | null;
  machineKind?: string | null;
  fallbackCwd: string;
}): ResolvedProjectExecutionTarget {
  const isCloud = input.machineKind === "cloud";
  const fallback = input.fallbackCwd.trim() || (isCloud ? "/workspace" : "");
  const project = input.project;
  if (!project) {
    return { cwd: fallback, source: "bot_fallback" };
  }

  const projectCwd = project.cwd?.trim() || "";
  const projectRepoUrl = project.repoUrl?.trim() || "";

  if (isCloud) {
    if (projectCwd && isCloudWorkspacePath(projectCwd)) {
      return {
        cwd: projectCwd,
        ...(projectRepoUrl ? { repoUrl: projectRepoUrl } : {}),
        source: "project_cwd",
        projectId: project.id,
        projectName: project.name,
      };
    }
    if (projectRepoUrl) {
      return {
        cwd: `/workspace/${sanitizeProjectWorkspaceSlug(project)}`,
        repoUrl: projectRepoUrl,
        source: "project_repo",
        projectId: project.id,
        projectName: project.name,
      };
    }
    return {
      cwd: fallback,
      source: "bot_fallback",
      projectId: project.id,
      projectName: project.name,
    };
  }

  if (projectCwd) {
    return {
      cwd: projectCwd,
      ...(projectRepoUrl ? { repoUrl: projectRepoUrl } : {}),
      source: "project_cwd",
      projectId: project.id,
      projectName: project.name,
    };
  }

  return {
    cwd: fallback,
    source: "bot_fallback",
    projectId: project.id,
    projectName: project.name,
  };
}

export const BoardSavedViewConfigSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  statuses: z.array(TicketStatusKeySchema).default([]),
  priorities: z.array(z.enum(["low", "normal", "high", "urgent"])).default([]),
  assigneeIds: z.array(z.string()).default([]),
  labels: z.array(z.string()).default([]),
  projectIds: z.array(z.string()).default([]),
  customProperties: z.record(z.string(), z.string()).default({}),
  runningOnly: z.boolean().default(false),
});
export type BoardSavedViewConfig = z.infer<typeof BoardSavedViewConfigSchema>;

export const BoardWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(80).default("默认工作流"),
  description: z.string().max(300).default(""),
  statuses: z.array(BoardStatusConfigSchema).min(3).max(40),
  steps: z.array(BoardWorkflowStepSchema).min(3).max(30),
  activeWorkflowId: z.string().trim().min(1).max(64).optional(),
  workflows: z.array(BoardWorkflowDefinitionSchema).max(20).optional(),
  labelsCatalog: z.array(BoardLabelConfigSchema).max(100).optional(),
  properties: z.array(BoardPropertyDefSchema).max(30).optional(),
  quickActions: z.array(BoardQuickActionSchema).max(30).optional(),
  projects: z.array(BoardProjectConfigSchema).max(50).optional(),
  savedViews: z.array(BoardSavedViewConfigSchema).max(30).optional(),
});
export type BoardWorkflow = z.infer<typeof BoardWorkflowSchema>;

export const DEFAULT_BOARD_STATUSES: readonly BoardStatusConfig[] = [
  {
    key: "backlog",
    name: "Backlog",
    description: "暂存想法，不自动触发 Bot",
    category: "unstarted",
    color: "#9ca3af",
    icon: "dotted",
    isSystem: true,
  },
  {
    key: "todo",
    name: "待办",
    description: "就绪待处理",
    category: "unstarted",
    color: "#6b7280",
    icon: "circle",
    isSystem: true,
  },
  {
    key: "doing",
    name: "进行中",
    description: "正在开发或执行",
    category: "started",
    color: "#eab308",
    icon: "half",
    isSystem: true,
  },
  {
    key: "review",
    name: "审核中",
    description: "等待验收或审查",
    category: "started",
    color: "#22c55e",
    icon: "three_quarters",
    isSystem: true,
  },
  {
    key: "blocked",
    name: "已阻塞",
    description: "因外部原因暂时阻塞",
    category: "started",
    color: "#ef4444",
    icon: "slash",
    isSystem: true,
  },
  {
    key: "done",
    name: "完成",
    description: "已完成交付",
    category: "done",
    color: "#3b82f6",
    icon: "check",
    isSystem: true,
  },
  {
    key: "closed",
    name: "已取消",
    description: "已关闭或取消",
    category: "closed",
    color: "#71717a",
    icon: "cross",
    isSystem: true,
  },
];

const DEFAULT_WORKFLOW_STEPS: readonly BoardWorkflowStep[] = DEFAULT_BOARD_STATUSES.map((s) => ({
  statusKey: s.key,
  handler: { type: "none" as const },
  instructions: "",
  nextStatusKey: null,
  backStatusKey: null,
}));

export const DEFAULT_BOARD_WORKFLOW_DEF: BoardWorkflowDefinition = {
  id: "default",
  name: "默认工作流",
  description: "标准 7 列看板流程，支持随时自定义列顺序与每列自动交接 Bot。",
  isDefault: true,
  steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s, handler: { ...s.handler } })),
};

export const DEFAULT_BOARD_WORKFLOW: BoardWorkflow = {
  name: DEFAULT_BOARD_WORKFLOW_DEF.name,
  description: DEFAULT_BOARD_WORKFLOW_DEF.description,
  statuses: DEFAULT_BOARD_STATUSES.map((s) => ({ ...s })),
  steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s, handler: { ...s.handler } })),
  activeWorkflowId: "default",
  workflows: [
    {
      ...DEFAULT_BOARD_WORKFLOW_DEF,
      steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s, handler: { ...s.handler } })),
    },
  ],
  labelsCatalog: [],
  properties: [],
  quickActions: [],
  projects: [],
  savedViews: [],
};

export const WORKFLOW_FIXED_STATUSES = new Set<string>([
  "backlog",
  "todo",
  "blocked",
  "done",
  "closed",
]);

export function statusAcceptsWorkflowHandoff(
  statusKey: string,
  workflow?: { statuses: readonly BoardStatusConfig[] } | null,
): boolean {
  if (statusKey === "backlog" || statusKey === "blocked" || statusKey === "done" || statusKey === "closed") {
    return false;
  }
  if (workflow) {
    const entry = workflow.statuses.find((s) => s.key === statusKey);
    if (entry && (entry.category === "done" || entry.category === "closed")) return false;
  }
  return true;
}

export function normalizeWorkflowSteps(
  rawSteps: readonly BoardWorkflowStep[],
  statuses: readonly BoardStatusConfig[],
): BoardWorkflowStep[] {
  const statusMap = new Map(statuses.map((s) => [s.key, s]));
  const stepMap = new Map<string, BoardWorkflowStep>();
  const middleOrder: string[] = [];
  let includeBacklog = false;
  let includeBlocked = false;
  for (const step of rawSteps) {
    if (!statusMap.has(step.statusKey) || stepMap.has(step.statusKey)) continue;
    stepMap.set(step.statusKey, {
      statusKey: step.statusKey,
      handler:
        step.handler.type === "bot"
          ? { type: "bot", botId: step.handler.botId }
          : { type: "none" },
      instructions: step.instructions ?? "",
      nextStatusKey: step.nextStatusKey ?? null,
      backStatusKey: step.backStatusKey ?? null,
    });
    if (step.statusKey === "backlog") includeBacklog = true;
    else if (step.statusKey === "blocked") includeBlocked = true;
    else if (!WORKFLOW_FIXED_STATUSES.has(step.statusKey)) middleOrder.push(step.statusKey);
  }

  const makeStep = (key: string): BoardWorkflowStep =>
    stepMap.get(key) ?? {
      statusKey: key,
      handler: { type: "none" },
      instructions: "",
      nextStatusKey: null,
      backStatusKey: null,
    };

  const orderedKeys = [
    ...(includeBacklog ? ["backlog"] : []),
    "todo",
    ...middleOrder,
    ...(includeBlocked ? ["blocked"] : []),
    "done",
    "closed",
  ];
  const validStepSet = new Set(orderedKeys);
  return orderedKeys.map((key) => {
    const step = makeStep(key);
    const accepts = statusAcceptsWorkflowHandoff(key, { statuses });
    return {
      statusKey: key,
      handler: accepts ? step.handler : ({ type: "none" } as const),
      instructions: accepts ? step.instructions : "",
      nextStatusKey:
        accepts &&
        step.nextStatusKey &&
        validStepSet.has(step.nextStatusKey) &&
        step.nextStatusKey !== key
          ? step.nextStatusKey
          : null,
      backStatusKey:
        accepts &&
        step.backStatusKey &&
        validStepSet.has(step.backStatusKey) &&
        step.backStatusKey !== key
          ? step.backStatusKey
          : null,
    };
  });
}

/** Ensures built-in statuses exist, deduplicates workflows/keys, and syncs top-level active steps. */
export function normalizeBoardWorkflow(raw: unknown): BoardWorkflow {
  const parsed = BoardWorkflowSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ...DEFAULT_BOARD_WORKFLOW,
      statuses: DEFAULT_BOARD_STATUSES.map((s) => ({ ...s })),
      steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s, handler: { ...s.handler } })),
      activeWorkflowId: "default",
      workflows: [
        {
          ...DEFAULT_BOARD_WORKFLOW_DEF,
          steps: DEFAULT_WORKFLOW_STEPS.map((s) => ({ ...s, handler: { ...s.handler } })),
        },
      ],
    };
  }
  const input = parsed.data;
  const statusMap = new Map<string, BoardStatusConfig>();
  for (const s of input.statuses) {
    if (!statusMap.has(s.key)) {
      statusMap.set(s.key, { ...s });
    }
  }
  for (const builtin of DEFAULT_BOARD_STATUSES) {
    const existing = statusMap.get(builtin.key);
    if (!existing) {
      statusMap.set(builtin.key, { ...builtin });
    } else {
      statusMap.set(builtin.key, {
        ...existing,
        category: builtin.category,
        isSystem: true,
      });
    }
  }
  const statuses = Array.from(statusMap.values());

  const workflowMap = new Map<string, BoardWorkflowDefinition>();
  if (input.workflows && input.workflows.length > 0) {
    for (const wf of input.workflows) {
      if (workflowMap.has(wf.id)) continue;
      workflowMap.set(wf.id, {
        id: wf.id,
        name: wf.name.trim() || "未命名工作流",
        description: wf.description ?? "",
        isDefault: wf.id === "default" || wf.isDefault,
        steps: normalizeWorkflowSteps(wf.steps, statuses),
      });
    }
  } else {
    // Legacy single-workflow upgrade: preserve customized workflow alongside the built-in default.
    const legacySteps = normalizeWorkflowSteps(input.steps, statuses);
    const isLegacyCustom =
      input.name !== DEFAULT_BOARD_WORKFLOW_DEF.name ||
      legacySteps.some((s) => s.handler.type === "bot") ||
      legacySteps.map((s) => s.statusKey).join(",") !==
        DEFAULT_WORKFLOW_STEPS.map((s) => s.statusKey).join(",");
    workflowMap.set("default", {
      ...DEFAULT_BOARD_WORKFLOW_DEF,
      steps: isLegacyCustom
        ? normalizeWorkflowSteps(DEFAULT_WORKFLOW_STEPS, statuses)
        : legacySteps,
    });
    if (isLegacyCustom) {
      workflowMap.set("custom-1", {
        id: "custom-1",
        name: input.name || "自定义工作流",
        description: input.description ?? "",
        isDefault: false,
        steps: legacySteps,
      });
    }
  }

  if (!workflowMap.has("default")) {
    workflowMap.set("default", {
      ...DEFAULT_BOARD_WORKFLOW_DEF,
      steps: normalizeWorkflowSteps(DEFAULT_WORKFLOW_STEPS, statuses),
    });
  }

  // Put default first, then custom workflows in saved order.
  const defaultDef = workflowMap.get("default")!;
  const workflows: BoardWorkflowDefinition[] = [
    { ...defaultDef, isDefault: true },
    ...Array.from(workflowMap.values())
      .filter((w) => w.id !== "default")
      .map((w) => ({ ...w, isDefault: false })),
  ];

  const requestedActive = input.activeWorkflowId;
  const active =
    (requestedActive ? workflows.find((w) => w.id === requestedActive) : undefined) ??
    (!input.workflows?.length && workflows.length > 1 ? workflows[1]! : workflows[0]!);

  return {
    name: active.name,
    description: active.description,
    statuses,
    steps: active.steps,
    activeWorkflowId: active.id,
    workflows,
    labelsCatalog: input.labelsCatalog ?? [],
    properties: input.properties ?? [],
    quickActions: input.quickActions ?? [],
    projects: (input.projects ?? []).map((p) => {
      const cleanCwd = p.cwd?.trim() || undefined;
      const cleanRepoUrl = p.repoUrl?.trim() || undefined;
      const { cwd: _ignoredCwd, repoUrl: _ignoredRepoUrl, ...rest } = p;
      return {
        ...rest,
        ...(cleanCwd ? { cwd: cleanCwd } : {}),
        ...(cleanRepoUrl ? { repoUrl: cleanRepoUrl } : {}),
      };
    }),
    savedViews: input.savedViews ?? [],
  };
}

export function resolveTicketWorkflow(
  workflow: BoardWorkflow,
  projectId?: string | null,
): BoardWorkflow {
  if (!projectId) return workflow;
  const project = (workflow.projects ?? []).find((p) => p.id === projectId);
  if (!project?.workflowId) return workflow;
  const matched = (workflow.workflows ?? []).find((w) => w.id === project.workflowId);
  if (!matched) return workflow;
  return {
    ...workflow,
    name: matched.name,
    description: matched.description,
    steps: matched.steps,
    activeWorkflowId: matched.id,
  };
}

/** `done` is finished-but-open for review; `closed` is terminal, so both stamp completion. */
export function isTicketCompletedStatus(
  status: TicketStatus,
  workflow?: BoardWorkflow | null,
): boolean {
  if (workflow) {
    const entry = workflow.statuses.find((s) => s.key === status);
    if (entry) return entry.category === "done" || entry.category === "closed";
  }
  return status === "done" || status === "closed";
}

export function resolveWorkflowNextStatusKey(
  workflow: BoardWorkflow,
  statusKey: string,
): string | null {
  const idx = workflow.steps.findIndex((s) => s.statusKey === statusKey);
  if (idx < 0) return null;
  const step = workflow.steps[idx];
  if (!step) return null;
  if (step.nextStatusKey && workflow.steps.some((s) => s.statusKey === step.nextStatusKey)) {
    return step.nextStatusKey;
  }
  if (isTicketCompletedStatus(statusKey, workflow)) return null;
  for (let i = idx + 1; i < workflow.steps.length; i += 1) {
    const candidate = workflow.steps[i];
    if (!candidate || candidate.statusKey === "blocked") continue;
    const entry = workflow.statuses.find((s) => s.key === candidate.statusKey);
    if (entry?.category === "closed") continue;
    return candidate.statusKey;
  }
  return null;
}

export function buildWorkflowHandoffPrompt(input: {
  ref: string;
  title: string;
  workflow: BoardWorkflow;
  step: BoardWorkflowStep;
  isNewTicket?: boolean;
}): string {
  const statusOf = (key: string) => input.workflow.statuses.find((s) => s.key === key);
  const currentMeta = statusOf(input.step.statusKey);
  const stageLabel = currentMeta ? `${currentMeta.name} (${currentMeta.key})` : input.step.statusKey;
  const lines: string[] = [
    input.isNewTicket
      ? `Ticket ${input.ref} ("${input.title}") was created in stage "${stageLabel}" and handed off to you.`
      : `Ticket ${input.ref} ("${input.title}") moved to stage "${stageLabel}" and was handed off to you.`,
  ];
  if (input.step.instructions.trim()) {
    lines.push("", "Stage instructions:", input.step.instructions.trim());
  }
  const nextKey = resolveWorkflowNextStatusKey(input.workflow, input.step.statusKey);
  const backKey = input.step.backStatusKey ?? null;
  const hasBlocked = input.workflow.steps.some((s) => s.statusKey === "blocked");
  const transitionLines: string[] = [];
  if (nextKey) {
    const nextMeta = statusOf(nextKey);
    transitionLines.push(
      `- When this stage is complete, update the ticket status to "${nextKey}" (${nextMeta?.name ?? nextKey}) via ticket_update.`,
    );
  }
  if (backKey) {
    const backMeta = statusOf(backKey);
    transitionLines.push(
      `- If the work needs changes or rework, comment clearly and send it back to "${backKey}" (${backMeta?.name ?? backKey}) via ticket_update.`,
    );
  }
  if (hasBlocked && input.step.statusKey !== "blocked") {
    transitionLines.push(
      `- If blocked by external dependencies, set status to "blocked" and explain why in a comment.`,
    );
  }
  if (transitionLines.length > 0) {
    lines.push("", "Workflow transitions:", ...transitionLines);
  }
  lines.push(
    "",
    "Read the full ticket description and comment history with ticket_get before acting, post concise updates with ticket_comment, and move the status with ticket_update when done.",
  );
  return lines.join("\n");
}

export interface BoardWorkflowTemplate {
  id: "default" | "engineering" | "content" | "triage";
  name: string;
  summary: string;
  build: (existingStatuses?: readonly BoardStatusConfig[]) => BoardWorkflow;
}

function buildTemplateWorkflow(
  name: string,
  description: string,
  customStatuses: readonly BoardStatusConfig[],
  stepKeys: readonly string[],
  existingStatuses?: readonly BoardStatusConfig[],
  defaultInstructions?: Record<string, { instructions: string; backStatusKey?: string }>,
): BoardWorkflow {
  const map = new Map<string, BoardStatusConfig>();
  for (const s of DEFAULT_BOARD_STATUSES) map.set(s.key, { ...s });
  for (const s of existingStatuses ?? []) {
    if (!map.has(s.key)) map.set(s.key, { ...s });
  }
  for (const s of customStatuses) map.set(s.key, { ...s });
  return normalizeBoardWorkflow({
    name,
    description,
    statuses: Array.from(map.values()),
    steps: stepKeys.map((statusKey) => ({
      statusKey,
      handler: { type: "none" as const },
      instructions: defaultInstructions?.[statusKey]?.instructions ?? "",
      nextStatusKey: null,
      backStatusKey: defaultInstructions?.[statusKey]?.backStatusKey ?? null,
    })),
  });
}

export const BOARD_WORKFLOW_TEMPLATES: readonly BoardWorkflowTemplate[] = [
  {
    id: "default",
    name: "默认工作流",
    summary: "Backlog → 待办 → 进行中 → 审核中 → 已阻塞 → 完成 → 已取消",
    build: (existing) =>
      buildTemplateWorkflow(
        "默认工作流",
        "标准 7 列看板流程，可按需调整列顺序或为每列配置交接 Bot。",
        [],
        ["backlog", "todo", "doing", "review", "blocked", "done", "closed"],
        existing,
      ),
  },
  {
    id: "engineering",
    name: "研发交付",
    summary: "开发 → 审查 → QA 测试，适合代码实现、Code Review 与测试验收",
    build: (existing) =>
      buildTemplateWorkflow(
        "研发交付",
        "需求经由开发、代码审查与 QA 验证后交付完成。",
        [
          {
            key: "qa",
            name: "QA 测试",
            description: "执行集成测试与回归验证",
            category: "started",
            color: "#8b5cf6",
            icon: "three_quarters",
            isSystem: false,
          },
        ],
        ["backlog", "todo", "doing", "review", "qa", "blocked", "done", "closed"],
        existing,
        {
          doing: { instructions: "完成代码实现与单元测试，自测通过后提交审查。" },
          review: {
            instructions: "检查实现质量、边界条件与安全性；通过后交给 QA，需修改时写明原因退回进行中。",
            backStatusKey: "doing",
          },
          qa: {
            instructions: "验证核心场景与回归用例；全部通过后移至完成，发现问题退回进行中。",
            backStatusKey: "doing",
          },
        },
      ),
  },
  {
    id: "content",
    name: "内容生产",
    summary: "起草 → 审校 → 待发布，适合文档、文章与营销内容协作",
    build: (existing) =>
      buildTemplateWorkflow(
        "内容生产",
        "内容从起草、编辑审校到待发布上线的协作流水线。",
        [
          {
            key: "drafting",
            name: "起草中",
            description: "撰写初稿内容",
            category: "started",
            color: "#f59e0b",
            icon: "half",
            isSystem: false,
          },
          {
            key: "editing",
            name: "审校中",
            description: "校对事实、结构与表达",
            category: "started",
            color: "#10b981",
            icon: "three_quarters",
            isSystem: false,
          },
          {
            key: "ready_to_publish",
            name: "待发布",
            description: "定稿等待排版与发布",
            category: "started",
            color: "#06b6d4",
            icon: "three_quarters",
            isSystem: false,
          },
        ],
        ["backlog", "todo", "drafting", "editing", "ready_to_publish", "done", "closed"],
        existing,
        {
          drafting: { instructions: "根据需求完成初稿并补充必要参考资料。" },
          editing: {
            instructions: "审核逻辑、事实与行文风格；需重写时写明批注退回起草中。",
            backStatusKey: "drafting",
          },
        },
      ),
  },
  {
    id: "triage",
    name: "社区与工单维护",
    summary: "分类排查 → 处理中 → 等待回复，适合问题分诊与客户支持",
    build: (existing) =>
      buildTemplateWorkflow(
        "社区与工单维护",
        "对反馈先分诊定位，再处理跟进或等待用户补充信息。",
        [
          {
            key: "triaging",
            name: "分类排查",
            description: "复现问题、补充标签与优先级",
            category: "started",
            color: "#ec4899",
            icon: "circle",
            isSystem: false,
          },
          {
            key: "waiting_reply",
            name: "等待回复",
            description: "已回复并等待进一步确认",
            category: "started",
            color: "#6366f1",
            icon: "three_quarters",
            isSystem: false,
          },
        ],
        ["backlog", "todo", "triaging", "doing", "waiting_reply", "blocked", "done", "closed"],
        existing,
        {
          triaging: { instructions: "核对复现步骤、补充严重级别，明确根因后转入处理中。" },
        },
      ),
  },
];

export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const TicketPrioritySchema = z.enum(TICKET_PRIORITIES);
export type TicketPriority = z.infer<typeof TicketPrioritySchema>;
const DEFAULT_TICKET_PRIORITY: TicketPriority = "normal";

export const TICKET_PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
] as const;
export const TicketPermissionModeSchema = z.enum(TICKET_PERMISSION_MODES);
export type TicketPermissionMode = z.infer<typeof TicketPermissionModeSchema>;

export const TICKET_TITLE_MAX_LENGTH = 200;
export const TICKET_DESCRIPTION_MAX_LENGTH = 20_000;
const TICKET_PREFIX_MAX_LENGTH = 12;
// Ticket numbers are stored as PostgreSQL Int values.
const TICKET_NUMBER_MAX = 2_147_483_647;
export const TICKET_COMMENT_MAX_LENGTH = 10_000;

const TicketPrefixSchema = z
  .string()
  .trim()
  .min(1)
  .max(TICKET_PREFIX_MAX_LENGTH)
  .regex(
    /^[A-Za-z][A-Za-z0-9]*$/,
    "Prefix must start with a letter and contain only letters and digits",
  );

export function ticketRef(prefix: string, number: number): string {
  return `${prefix}-${number}`;
}

export function parseTicketRef(
  value: string,
  expectedPrefix?: string,
): { prefix: string; number: number } | null {
  const match = /^([A-Za-z][A-Za-z0-9]*)-([1-9][0-9]*)$/.exec(value.trim());
  if (!match) return null;
  const [, rawPrefix, rawNumber] = match;
  if (!rawPrefix || !rawNumber) return null;
  const prefix = rawPrefix.toUpperCase();
  if (expectedPrefix !== undefined && prefix !== expectedPrefix.trim().toUpperCase()) return null;
  const number = Number(rawNumber);
  if (number > TICKET_NUMBER_MAX) return null;
  return { prefix, number };
}

export const BoardSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string(),
  ticketPrefix: z.string(),
  workflow: BoardWorkflowSchema.default(DEFAULT_BOARD_WORKFLOW),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Board = z.infer<typeof BoardSchema>;

export const UpdateBoardWorkflowInput = z.object({
  boardId: Id.optional(),
  workflow: BoardWorkflowSchema,
  statusMapping: z.record(z.string(), TicketStatusKeySchema).optional(),
});
export type UpdateBoardWorkflowInput = z.infer<typeof UpdateBoardWorkflowInput>;

export const UpdateBoardWorkflowOutput = z.object({
  board: BoardSchema,
  migratedCount: z.number().int().nonnegative(),
});
export type UpdateBoardWorkflowOutput = z.infer<typeof UpdateBoardWorkflowOutput>;

export const BoardStatusCountsOutput = z.object({
  counts: z.record(z.string(), z.number().int().nonnegative()),
});
export type BoardStatusCountsOutput = z.infer<typeof BoardStatusCountsOutput>;

export const RenameBoardInput = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    ticketPrefix: TicketPrefixSchema.optional(),
  })
  .refine((value) => value.name !== undefined || value.ticketPrefix !== undefined, {
    message: "Provide a name or ticketPrefix",
  });
export type RenameBoardInput = z.infer<typeof RenameBoardInput>;

export const TicketCommentSchema = z.object({
  id: Id,
  ticketId: Id,
  body: z.string(),
  authorBotId: Id.nullable(),
  authorUserId: Id.nullable(),
  authorName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TicketComment = z.infer<typeof TicketCommentSchema>;

export const TicketActiveRunSchema = z.object({
  id: Id,
  botId: Id,
  status: z.string(),
  startedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type TicketActiveRun = z.infer<typeof TicketActiveRunSchema>;

export const TicketRunSchema = z.object({
  id: Id,
  botId: Id,
  botName: z.string().nullable(),
  threadId: Id,
  status: z.string(),
  trigger: z.string(),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type TicketRun = z.infer<typeof TicketRunSchema>;

export const TicketThreadMessageSchema = z.object({
  id: Id,
  seq: z.number().int(),
  role: z.string(),
  runId: Id.nullable().optional(),
  authorBotId: Id.nullable(),
  authorName: z.string().nullable(),
  blocks: z.array(MessageBlock),
  createdAt: z.string(),
});
export type TicketThreadMessage = z.infer<typeof TicketThreadMessageSchema>;

export const TicketSchema = z.object({
  id: Id,
  boardId: Id,
  spaceId: Id,
  number: z.number().int().positive(),
  ref: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: TicketStatusSchema,
  priority: TicketPrioritySchema,
  permissionMode: TicketPermissionModeSchema.nullable().default(null),
  position: z.number().default(0),
  dueDate: z.string().nullable().default(null),
  labels: z.array(z.string()).default([]),
  customProperties: TicketCustomPropertiesSchema.default({}),
  projectId: z.string().trim().min(1).max(64).nullable().default(null),
  parentTicketId: Id.nullable().default(null),
  threadId: Id.nullable().default(null),
  sourceThreadId: Id.nullable().default(null),
  worktreeBranch: z.string().nullable().default(null),
  worktreePath: z.string().nullable().default(null),
  worktreeMachineId: z.string().nullable().default(null),
  worktreeChangedFiles: z.number().int().nonnegative().nullable().default(null),
  worktreeSummary: z.string().nullable().default(null),
  assigneeBotId: Id.nullable(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  subIssueCount: z.number().int().nonnegative().optional(),
  subIssueDoneCount: z.number().int().nonnegative().optional(),
  commentCount: z.number().int().nonnegative().optional(),
  activeRun: TicketActiveRunSchema.nullable().optional(),
  latestRunStatus: z.string().nullable().optional(),
  latestRunError: z.string().nullable().optional(),
  awaitingInput: z.boolean().optional(),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const ListTicketsInput = z.object({
  boardId: Id.optional(),
  status: TicketStatusSchema.optional(),
  assigneeBotId: Id.optional(),
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  parentTicketId: Id.nullable().optional(),
  q: z.string().trim().max(200).optional(),
});
export type ListTicketsInput = z.infer<typeof ListTicketsInput>;

export const ListTicketsOutput = z.object({ tickets: z.array(TicketSchema) });
export type ListTicketsOutput = z.infer<typeof ListTicketsOutput>;

export const GetTicketInput = z
  .object({
    id: Id.optional(),
    ref: z.string().trim().min(1).max(120).optional(),
  })
  .refine((value) => Boolean(value.id) !== Boolean(value.ref), {
    message: "Provide exactly one of id or ref",
  });
export type GetTicketInput = z.infer<typeof GetTicketInput>;

const TicketLabelSchema = z.string().trim().min(1).max(40);

export const CreateTicketInput = z.object({
  boardId: Id.optional(),
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH),
  description: z.string().max(TICKET_DESCRIPTION_MAX_LENGTH).optional(),
  status: TicketStatusSchema.default("todo"),
  priority: TicketPrioritySchema.default(DEFAULT_TICKET_PRIORITY),
  permissionMode: TicketPermissionModeSchema.nullable().optional(),
  position: z.number().optional(),
  dueDate: z.string().nullable().optional(),
  labels: z.array(TicketLabelSchema).max(20).optional(),
  customProperties: TicketCustomPropertiesSchema.optional(),
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  parentTicketId: Id.nullable().optional(),
  sourceThreadId: Id.nullable().optional(),
  assigneeBotId: Id.nullable().optional(),
});
export type CreateTicketInput = z.infer<typeof CreateTicketInput>;

export const UpdateTicketInput = z.object({
  id: Id,
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH).optional(),
  description: z.string().max(TICKET_DESCRIPTION_MAX_LENGTH).nullable().optional(),
  priority: TicketPrioritySchema.nullable().optional(),
  status: TicketStatusSchema.optional(),
  permissionMode: TicketPermissionModeSchema.nullable().optional(),
  position: z.number().optional(),
  dueDate: z.string().nullable().optional(),
  labels: z.array(TicketLabelSchema).max(20).optional(),
  customProperties: TicketCustomPropertiesSchema.optional(),
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  parentTicketId: Id.nullable().optional(),
  assigneeBotId: Id.nullable().optional(),
});
export type UpdateTicketInput = z.infer<typeof UpdateTicketInput>;

export const MoveTicketInput = z.object({
  id: Id,
  status: TicketStatusSchema,
  position: z.number().optional(),
});
export type MoveTicketInput = z.infer<typeof MoveTicketInput>;

export const DeleteTicketInput = z.object({ id: Id });
export type DeleteTicketInput = z.infer<typeof DeleteTicketInput>;

export const BatchUpdateTicketsInput = z.object({
  ids: z.array(Id).min(1).max(100),
  status: TicketStatusSchema.optional(),
  priority: TicketPrioritySchema.nullable().optional(),
  assigneeBotId: Id.nullable().optional(),
  projectId: z.string().trim().min(1).max(64).nullable().optional(),
  dueDate: z.string().nullable().optional(),
  labels: z.array(TicketLabelSchema).max(20).optional(),
});
export type BatchUpdateTicketsInput = z.infer<typeof BatchUpdateTicketsInput>;

export const BatchDeleteTicketsInput = z.object({
  ids: z.array(Id).min(1).max(100),
});
export type BatchDeleteTicketsInput = z.infer<typeof BatchDeleteTicketsInput>;

export const RunTicketInput = z.object({
  id: Id,
  prompt: z.string().trim().max(TICKET_COMMENT_MAX_LENGTH).optional(),
  botId: Id.optional(),
});
export type RunTicketInput = z.infer<typeof RunTicketInput>;

export const StopTicketInput = z.object({ id: Id });
export type StopTicketInput = z.infer<typeof StopTicketInput>;

export const AnswerTicketAskInput = z.object({
  ticketId: Id,
  runId: Id,
  messageId: Id,
  answer: z.string().max(TICKET_COMMENT_MAX_LENGTH),
  dismiss: z.boolean().optional(),
});
export type AnswerTicketAskInput = z.infer<typeof AnswerTicketAskInput>;

export const TicketCommentTriggerModeSchema = z.enum(["auto", "skip", "restart"]);
export type TicketCommentTriggerMode = z.infer<typeof TicketCommentTriggerModeSchema>;

export const CommentTicketInput = z.object({
  ticketId: Id,
  body: z.string().trim().min(1).max(TICKET_COMMENT_MAX_LENGTH),
  triggerMode: TicketCommentTriggerModeSchema.optional(),
});
export type CommentTicketInput = z.infer<typeof CommentTicketInput>;

export const BoardEventSchema = z.object({
  spaceId: Id,
  boardId: Id.optional(),
  ticketId: Id.optional(),
  createdAt: z.string(),
});
export type BoardEvent = z.infer<typeof BoardEventSchema>;
