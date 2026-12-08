import { Plural, Trans } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { formatCompactDuration } from "@rakazo/core";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@rakazo/ui-web/components/ui/collapsible";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Fragment } from "react";
import { toolStepCount } from "../../lib/chat/tool-activity-view";

type ToolStep = Extract<ThreadMessage["blocks"][number], { kind: "steps" }>["steps"][number];

/** While a run is live, only the most recent steps are listed so a long run does not push the chat down. */
export const LIVE_TOOL_STEP_WINDOW = 6;

function stepVisualStatus(step: ToolStep, isCurrent: boolean): "running" | "failed" | "succeeded" {
  if (step.status === "running" || (!step.status && isCurrent)) return "running";
  if (step.status === "failed") return "failed";
  if (!step.status && step.outcomes?.failed && !step.outcomes.succeeded) return "failed";
  return "succeeded";
}

function StepRowContent({
  step,
  status,
  expandable,
}: {
  step: ToolStep;
  status: "running" | "failed" | "succeeded";
  expandable: boolean;
}) {
  const fullTitle = step.summary ? `${step.label}: ${step.summary}` : step.label;
  const iconClass =
    status === "running"
      ? "text-warning motion-safe:animate-[rkPulse_1.2s_ease-in-out_infinite]"
      : status === "failed"
        ? "text-destructive"
        : "text-success";
  const iconChar = status === "running" ? "◷" : status === "failed" ? "✗" : "✓";
  const labelClass =
    status === "running"
      ? "text-foreground"
      : status === "failed"
        ? "text-destructive/90"
        : "text-muted-foreground";

  return (
    <>
      <span className={`shrink-0 text-label ${iconClass}`}>{iconChar}</span>
      <span className={`min-w-0 flex-1 truncate text-body-sm ${labelClass}`} title={fullTitle}>
        {step.label}
        {step.count > 1 ? ` ×${step.count}` : ""}
        {step.summary ? (
          <span className="ms-1.5 font-mono text-[12px] text-muted-foreground/75">
            {step.summary}
          </span>
        ) : null}
      </span>
      {expandable ? (
        <ChevronRight
          aria-hidden
          size={12}
          strokeWidth={1.8}
          className="shrink-0 text-muted-foreground/60 transition-transform duration-150 group-data-panel-open/step:rotate-90 motion-reduce:transition-none"
        />
      ) : null}
    </>
  );
}

export function ToolSteps({
  steps,
  currentIndex,
  limit,
}: {
  steps: readonly ToolStep[];
  currentIndex?: number;
  /** Show only the last `limit` steps, with a count of the earlier ones above them. */
  limit?: number;
}) {
  const hidden = limit !== undefined && steps.length > limit ? steps.length - limit : 0;
  const shown = hidden > 0 ? steps.slice(hidden) : steps;
  return (
    <div className="space-y-0.5" data-testid="tool-rows">
      {hidden > 0 ? (
        <div className="text-label leading-5 text-muted-foreground" data-testid="tool-rows-hidden">
          <Plural value={hidden} one="+# earlier step" other="+# earlier steps" />
        </div>
      ) : null}
      {shown.map((step, offset) => {
        const index = hidden + offset;
        const isCurrent = index === currentIndex;
        const status = stepVisualStatus(step, isCurrent);
        const hasDetail = Boolean(step.input || step.output);
        return (
          <Fragment key={index}>
            {step.note ? (
              <div className="py-1 text-body-sm text-foreground/75" data-testid="tool-step-note">
                <ChatMarkdown>{step.note}</ChatMarkdown>
              </div>
            ) : null}
            {hasDetail ? (
              <Collapsible
                defaultOpen={false}
                data-testid="tool-step-card"
                className="group/step"
              >
                <CollapsibleTrigger className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-start leading-5 outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring">
                  <StepRowContent step={step} status={status} expandable />
                </CollapsibleTrigger>
                <CollapsibleContent hiddenUntilFound>
                  <div
                    data-testid="tool-step-detail"
                    className={`mt-1 mb-1.5 ms-4 space-y-2 rounded-md border px-2.5 py-2 text-xs ${
                      status === "failed"
                        ? "border-destructive/35 bg-destructive/[0.04]"
                        : "border-border/70 bg-foreground/[0.025]"
                    }`}
                  >
                    {step.input ? (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">
                          <Trans>Input</Trans>
                        </div>
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground/85">
                          {step.input}
                        </pre>
                      </div>
                    ) : null}
                    {step.output ? (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">
                          <Trans>Output</Trans>
                        </div>
                        <pre
                          className={`max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed ${
                            status === "failed" ? "text-destructive" : "text-foreground/80"
                          }`}
                        >
                          {step.output}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            ) : (
              <div className="flex min-w-0 items-center gap-2 leading-5">
                <StepRowContent step={step} status={status} expandable={false} />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * The tool-activity card. It starts open while the run is live and folds when the run
 * ends. The keyed default keeps manual toggles until the run changes phase.
 */
export function ToolActivityDisclosure({
  live,
  stepCount,
  durationMs,
  children,
}: {
  live: boolean;
  stepCount: number;
  durationMs?: number;
  children: ReactNode;
}) {
  const duration = formatCompactDuration(durationMs);
  const toolCount = stepCount;
  return (
    <Collapsible
      key={live ? "working" : "actions"}
      defaultOpen={live}
      data-testid="tool-activity"
      data-live={live || undefined}
      className="group"
    >
      <CollapsibleTrigger
        className={`flex min-h-6 w-fit cursor-pointer list-none items-center gap-1 rounded-md py-0.5 pe-1.5 text-body-sm font-medium outline-none hover:text-foreground/75 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
          live ? "text-foreground/75" : "text-muted-foreground"
        }`}
      >
        <ChevronRight
          aria-hidden
          size={14}
          strokeWidth={1.8}
          className="transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        <span className="flex items-center gap-2">
          <span>{live ? <Trans>Working…</Trans> : <Trans>Done</Trans>}</span>
          <span>
            <Plural value={toolCount} one="# tool" other="# tools" />
          </span>
          {!live && duration ? <span>{duration}</span> : null}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent hiddenUntilFound>
        <div className="ms-[7px] mt-0.5 border-s border-border ps-3">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * A tools-only message: a plain muted line between messages, not a chat bubble.
 */
export function StandaloneToolActivity({
  live,
  steps,
  stepCount,
  durationMs,
}: {
  live: boolean;
  steps: readonly ToolStep[];
  stepCount: number;
  durationMs?: number;
}) {
  return (
    <div className="flex justify-start" dir="ltr" data-testid="tool-activity-line">
      <div className="max-w-full min-w-0 ps-1">
        <ToolActivityDisclosure live={live} stepCount={stepCount} durationMs={durationMs}>
          <ToolSteps
            steps={steps}
            currentIndex={live ? steps.length - 1 : undefined}
            limit={live ? LIVE_TOOL_STEP_WINDOW : undefined}
          />
        </ToolActivityDisclosure>
      </div>
    </div>
  );
}

/** A bot message whose only visible blocks are tool cards: one slim line per card, no bubble. */
export function ToolOnlyNarration({
  blocks,
  live,
}: {
  blocks: readonly ThreadMessage["blocks"][number][];
  live: boolean;
}) {
  return (
    <>
      {blocks.map((block, i) =>
        block.kind === "steps" ? (
          <StandaloneToolActivity
            key={i}
            live={live}
            steps={block.steps}
            stepCount={toolStepCount(block.steps)}
            durationMs={block.durationMs}
          />
        ) : null,
      )}
    </>
  );
}
