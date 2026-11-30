import type {
  BoardLabelConfig,
  BoardProjectConfig,
  BoardPropertyDef,
  BoardQuickAction,
  BoardSavedViewConfig,
  BoardStatusConfig,
  BoardWorkflow,
  BoardWorkflowStep,
} from "@rakazo/contracts";
import {
  DEFAULT_BOARD_STATUSES,
  DEFAULT_BOARD_WORKFLOW,
  isTicketCompletedStatus,
  normalizeBoardWorkflow,
} from "@rakazo/contracts";
import { createContext, useContext, useMemo } from "react";
import { useTicketStatusLabels } from "../ticket-status";

export interface BoardWorkflowContextValue {
  workflow: BoardWorkflow;
  steps: readonly BoardWorkflowStep[];
  columnKeys: readonly string[];
  statusByKey: ReadonlyMap<string, BoardStatusConfig>;
  stepByKey: ReadonlyMap<string, BoardWorkflowStep>;
  labelsCatalog: readonly BoardLabelConfig[];
  labelColor: (name: string) => string | null;
  properties: readonly BoardPropertyDef[];
  quickActions: readonly BoardQuickAction[];
  projects: readonly BoardProjectConfig[];
  savedViews: readonly BoardSavedViewConfig[];
  statusLabel: (statusKey: string) => string;
  statusMeta: (statusKey: string) => BoardStatusConfig;
  isCompleted: (statusKey: string) => boolean;
  handlerBotId: (statusKey: string) => string | null;
}

const DEFAULT_META_BY_KEY = new Map<string, BoardStatusConfig>(
  DEFAULT_BOARD_STATUSES.map((s) => [s.key, s]),
);

const BoardWorkflowContext = createContext<BoardWorkflow | null>(null);

export function BoardWorkflowProvider({
  workflow,
  children,
}: {
  workflow?: BoardWorkflow | null;
  children: React.ReactNode;
}) {
  const normalized = useMemo(
    () => (workflow ? normalizeBoardWorkflow(workflow) : DEFAULT_BOARD_WORKFLOW),
    [workflow],
  );
  return <BoardWorkflowContext.Provider value={normalized}>{children}</BoardWorkflowContext.Provider>;
}

export function useBoardWorkflow(): BoardWorkflowContextValue {
  const workflow = useContext(BoardWorkflowContext) ?? DEFAULT_BOARD_WORKFLOW;
  const builtinLabels = useTicketStatusLabels();

  return useMemo(() => {
    const statusByKey = new Map<string, BoardStatusConfig>();
    for (const s of workflow.statuses) {
      statusByKey.set(s.key, s);
    }
    const stepByKey = new Map<string, BoardWorkflowStep>();
    for (const step of workflow.steps) {
      stepByKey.set(step.statusKey, step);
    }
    const columnKeys = workflow.steps.map((s) => s.statusKey);

    const statusMeta = (statusKey: string): BoardStatusConfig => {
      const found = statusByKey.get(statusKey) ?? DEFAULT_META_BY_KEY.get(statusKey);
      if (found) return found;
      return {
        key: statusKey,
        name: statusKey,
        description: "",
        category: "started",
        color: "#6b7280",
        icon: "circle",
        isSystem: false,
      };
    };

    const statusLabel = (statusKey: string): string => {
      const found = statusByKey.get(statusKey);
      const builtinDefault = DEFAULT_META_BY_KEY.get(statusKey);
      if (found) {
        // If a system status still keeps its default name, respect the localized Lingui label.
        if (found.isSystem && builtinDefault && found.name === builtinDefault.name) {
          return builtinLabels[statusKey] ?? found.name;
        }
        return found.name;
      }
      return builtinLabels[statusKey] ?? statusKey;
    };

    const isCompleted = (statusKey: string) => isTicketCompletedStatus(statusKey, workflow);

    const handlerBotId = (statusKey: string): string | null => {
      const step = stepByKey.get(statusKey);
      return step?.handler.type === "bot" ? step.handler.botId : null;
    };

    const labelsCatalog = workflow.labelsCatalog ?? [];
    const labelColorMap = new Map(
      labelsCatalog.map((l) => [l.name.trim().toLowerCase(), l.color]),
    );
    const labelColor = (name: string): string | null =>
      labelColorMap.get(name.trim().toLowerCase()) ?? null;

    return {
      workflow,
      steps: workflow.steps,
      columnKeys,
      statusByKey,
      stepByKey,
      labelsCatalog,
      labelColor,
      properties: workflow.properties ?? [],
      quickActions: workflow.quickActions ?? [],
      projects: workflow.projects ?? [],
      savedViews: workflow.savedViews ?? [],
      statusLabel,
      statusMeta,
      isCompleted,
      handlerBotId,
    };
  }, [workflow, builtinLabels]);
}
