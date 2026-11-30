import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ListedBot } from "@rakazo/contracts";
import { BOT_INSTRUCTIONS_MAX_LENGTH } from "@rakazo/contracts";
import { Button, Disclosure, Textarea } from "@rakazo/ui-web";
import { Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web/components/ui/popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, FileCode2, History, Sparkles } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { BOT_ROLE_TEMPLATES } from "../../../lib/daemon-machines";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";

type Change =
  | { kind: "edit"; nextInstructions?: string }
  | { kind: "restore"; versionId: string }
  | { kind: "reload" };

export function InstructionSettings({ bot }: { bot: ListedBot }) {
  const { i18n, t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const detailOptions = queries.bots.get.queryOptions({ input: { botId: bot.id } });
  const { data: detail, refetch } = useQuery(detailOptions);
  const history = detail?.instructionHistory;
  const lastRosterInstructions = useRef(bot.instructions);
  useEffect(() => {
    if (lastRosterInstructions.current === bot.instructions) return;
    lastRosterInstructions.current = bot.instructions;
    void refetch();
  }, [bot.instructions, refetch]);
  const id = useId();
  const [previousBot, setPreviousBot] = useState(bot);
  const [current, setCurrent] = useState(bot);
  const [baseline, setBaseline] = useState(bot.instructions);
  const [instructions, setInstructions] = useState(bot.instructions);
  const [conflict, setConflict] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  if (bot !== previousBot) {
    setPreviousBot(bot);
    if (instructions === baseline) {
      setInstructions(bot.instructions);
      setBaseline(bot.instructions);
    }
    setCurrent(bot);
  }
  const change = useSave({
    save: (input: Change, rpc) =>
      input.kind === "restore"
        ? rpc.bots.restoreInstructions({
            botId: bot.id,
            versionId: input.versionId,
            expectedInstructions: current.instructions,
          })
        : input.kind === "reload"
          ? rpc.bots.get({ botId: bot.id })
          : rpc.bots.update({
              botId: bot.id,
              instructions: input.nextInstructions ?? instructions,
              expectedInstructions: baseline,
            }),
    stale: (input) => (input.kind === "reload" ? [] : [queries.bots.list.key()]),
    onSaved: async (updated) => {
      await queryClient.cancelQueries({ queryKey: detailOptions.queryKey });
      queryClient.setQueryData(detailOptions.queryKey, updated);
      setConflict(false);
      setCurrent(updated);
      setInstructions(updated.instructions);
      setBaseline(updated.instructions);
    },
    onFailed: (error) => {
      if (error instanceof ORPCError && error.code === "CONFLICT") setConflict(true);
    },
  });
  const pending = change.pending;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 pe-1">
        <label
          htmlFor={`${id}-instructions`}
          className="inline-flex items-center gap-1.5 text-label font-medium text-muted-foreground"
        >
          <Trans>Instructions</Trans>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-normal text-muted-foreground">
            AGENT.md
          </span>
        </label>
        <div className="flex items-center gap-0.5">
          <Popover open={templateMenuOpen} onOpenChange={setTemplateMenuOpen}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="角色模板"
                  title="套用角色模板"
                  disabled={pending}
                />
              }
            >
              <Sparkles className="size-3.5 text-muted-foreground" />
            </PopoverTrigger>
            <PopoverContent align="end" className="w-60 space-y-1 p-1.5">
              <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                套用 AGENT.md 角色模板
              </div>
              {BOT_ROLE_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => {
                    setInstructions(tpl.instructions);
                    setTemplateMenuOpen(false);
                    setPreviewMode(false);
                    if (!conflict && tpl.instructions !== current.instructions) {
                      change.run({ kind: "edit", nextInstructions: tpl.instructions });
                    }
                  }}
                  className="flex w-full flex-col rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
                >
                  <span className="text-[12px] font-medium text-foreground">{tpl.label}</span>
                  <span className="text-[11px] text-muted-foreground">{tpl.description}</span>
                </button>
              ))}
            </PopoverContent>
          </Popover>
          {instructions.trim() ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={previewMode ? "编辑 AGENT.md" : "预览 AGENT.md"}
              title={previewMode ? "切换编辑" : "Markdown 预览"}
              onClick={() => setPreviewMode((v) => !v)}
            >
              {previewMode ? (
                <FileCode2 className="size-3.5 text-muted-foreground" />
              ) : (
                <Eye className="size-3.5 text-muted-foreground" />
              )}
            </Button>
          ) : null}
          {history?.length ? (
            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t`Instruction history`}
                    title={t`Instruction history`}
                  />
                }
              >
                <History className="size-4 text-muted-foreground" />
              </PopoverTrigger>
              <PopoverContent
                align="end"
                className="max-h-96 overflow-y-auto"
                aria-label={t`Instruction history`}
              >
                {history.map((version) => (
                  <div key={version.id} className="mt-2 text-body">
                    <Disclosure
                      summary={
                        <span className="inline-flex flex-wrap gap-x-2">
                          <span>
                            {new Date(version.createdAt).toLocaleString(i18n.locale || "en")}
                          </span>
                          <span className="text-muted-foreground">{version.reason}</span>
                        </span>
                      }
                    >
                      <pre className="whitespace-pre-wrap">{version.instructions}</pre>
                    </Disclosure>
                    <Button
                      variant="outline"
                      disabled={pending}
                      onClick={() => change.run({ kind: "restore", versionId: version.id })}
                    >
                      <Trans>Restore</Trans>
                    </Button>
                  </div>
                ))}
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
      </div>
      {previewMode ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => setPreviewMode(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter") setPreviewMode(false);
          }}
          className="min-h-20 max-h-80 cursor-text overflow-y-auto rounded-lg border bg-muted/25 px-3 py-2 text-[12.5px] leading-relaxed"
        >
          <ChatMarkdown>{instructions}</ChatMarkdown>
        </div>
      ) : (
        <Textarea
          id={`${id}-instructions`}
          className="min-h-20 max-h-96 resize-none field-sizing-content"
          placeholder="编写此 Bot 的 AGENT.md 角色定位、编码规范与协作规则..."
          value={instructions}
          maxLength={BOT_INSTRUCTIONS_MAX_LENGTH}
          disabled={pending}
          onChange={(event) => setInstructions(event.target.value)}
          onBlur={() => {
            if (!conflict && instructions !== current.instructions) change.run({ kind: "edit" });
          }}
        />
      )}
      {change.error ? (
        <p className="text-body text-destructive">{errorText(change.error)}</p>
      ) : null}
      {conflict ? (
        <Button variant="outline" disabled={pending} onClick={() => change.run({ kind: "reload" })}>
          <Trans>Reload</Trans>
        </Button>
      ) : null}
    </div>
  );
}
