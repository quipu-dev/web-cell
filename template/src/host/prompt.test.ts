import { describe, expect, it } from "vitest";
import { buildSystemPrompt, frozenPromptText } from "./prompt.js";
import type { SessionRecord } from "./session.js";

let seq = 0;
function record(type: string, data: Record<string, unknown>): SessionRecord {
  seq += 1;
  return { type, seq, time: seq, data };
}

describe("frozen system prompt", () => {
  it("reads the newest stored snapshot, not the build's current text", () => {
    const records = [record("session/prompt", { text: "第一版" }), record("session/prompt", { text: "第二版" })];
    expect(frozenPromptText(records)).toBe("第二版");
    expect(frozenPromptText(records)).not.toBe(buildSystemPrompt());
  });

  it("treats a missing or empty snapshot as absent", () => {
    expect(frozenPromptText([])).toBeUndefined();
    expect(frozenPromptText([record("session/prompt", { text: "" })])).toBeUndefined();
  });
});
