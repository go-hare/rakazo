import { NO_RESPONSE } from "@rakazo/adapters";
import { describe, expect, it } from "vitest";
import { daemonTurnCompletionBlocks } from "./daemon-run-gateway.js";

describe("daemonTurnCompletionBlocks", () => {
  it("keeps a visible fallback when a user turn answers with only the silent sentinel", () => {
    expect(daemonTurnCompletionBlocks("user", NO_RESPONSE, [{ kind: "text", text: NO_RESPONSE }])).toEqual([
      { kind: "text", text: "done." },
    ]);
  });

  it("lets a routine stay silent when the model answers with only the sentinel", () => {
    expect(daemonTurnCompletionBlocks("routine", NO_RESPONSE, [{ kind: "text", text: NO_RESPONSE }])).toEqual(
      [],
    );
  });

  it("keeps a real reply", () => {
    expect(daemonTurnCompletionBlocks("user", "你好。", [{ kind: "text", text: "你好。" }])).toEqual([
      { kind: "text", text: "你好。" },
    ]);
  });
});
