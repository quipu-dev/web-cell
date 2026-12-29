import { describe, expect, it } from "vitest";
import { historyItems } from "./history.js";
import type { SessionRecord } from "./session.js";

let seq = 0;
function rec(type: string, data: Record<string, unknown> = {}, time = 1000 + seq): SessionRecord {
  seq += 1;
  return { type, seq, time, data };
}

describe("history projection", () => {
  it("projects prompt, turns, messages, tools, usage and notices", () => {
    const records = [
      rec("session/prompt", { text: "system prompt" }),
      rec("turn/start", { turnId: "t1", text: "hi" }),
      rec("message/user", { text: "hi" }),
      rec("message/assistant", { text: "working", reasoning: "thinking", toolCalls: [{ id: "c1", name: "read", arguments: {} }] }),
      rec("tool/call", { name: "read", arguments: { path: "a" }, toolCallId: "c1" }),
      rec("tool/result", { name: "read", ok: true, preview: "content", toolCallId: "c1" }),
      rec("usage", { input: 10, output: 2, total: 12, model: "m1" }),
      rec("turn/assistant", { text: "working" }),
      rec("message/notice", { text: "note" }),
      rec("turn/end", { turnId: "t1", status: "done" })
    ];
    const items = historyItems(records);
    expect(items.map((item) => item.kind)).toEqual([
      "context",
      "turn",
      "user",
      "thinking",
      "assistant",
      "tool",
      "tool",
      "usage",
      "notice",
      "turn"
    ]);
    expect(items[0]).toMatchObject({ block: "system_prompt", mode: "load", text: "system prompt" });
    expect(items[2]).toMatchObject({ kind: "user", text: "hi" });
    // `message/assistant` text is not repeated by a duplicate `turn/assistant`.
    expect(items.filter((item) => item.kind === "assistant")).toHaveLength(1);
    expect(items[5]).toMatchObject({ phase: "call", name: "read", toolCallId: "c1" });
    expect(items[6]).toMatchObject({ phase: "result", ok: true, preview: "content", toolCallId: "c1" });
    expect(items[7]).toMatchObject({ input: 10, output: 2, total: 12, model: "m1" });
    expect(items.at(-1)).toMatchObject({ event: "end", status: "done" });
  });

  it("maps stored image references to the shell's ToolImage shape", () => {
    const id = `sha256:${"a".repeat(64)}`;
    const ref = { id, mediaType: "image/png", bytes: 12, width: 2, height: 3 };
    const records = [
      rec("message/user", { text: "look", images: [ref] }),
      rec("tool/call", { name: "shot", arguments: {}, toolCallId: "c1" }),
      rec("tool/result", { name: "shot", ok: true, preview: "ok", toolCallId: "c1", image: ref, sourcePath: "a.png" })
    ];
    const items = historyItems(records);
    expect(items[0]).toMatchObject({ kind: "user", text: "look", images: [{ id, mediaType: "image/png", width: 2, height: 3 }] });
    expect(items[2]).toMatchObject({
      phase: "result",
      image: { id, mediaType: "image/png", width: 2, height: 3 },
      sourcePath: "a.png"
    });
  });

  it("places steering sentences at the request that carried them", () => {
    const start = rec("turn/start", { turnId: "t1", text: "start" });
    const prompt = rec("message/user", { text: "start" });
    const request1 = rec("turn/request", { turnId: "t1", seqs: [] });
    const first = rec("message/assistant", { text: "first" });
    const steerRead = rec("message/user", { text: "steer read", steer: true });
    const request2 = rec("turn/request", { turnId: "t1", seqs: [steerRead.seq] });
    const second = rec("message/assistant", { text: "second" });
    const steerUnread = rec("message/user", { text: "steer unread", steer: true });
    const end = rec("turn/end", { turnId: "t1", status: "done" });
    const records = [start, prompt, request1, first, steerRead, request2, second, steerUnread, end];
    const items = historyItems(records);
    const texts = items.map((item) => (item.kind === "user" || item.kind === "assistant" ? `${item.kind}:${item.text}` : item.kind));
    expect(texts).toEqual([
      "turn",
      "user:start",
      "assistant:first",
      "user:steer read",
      "assistant:second",
      "user:steer unread",
      "turn"
    ]);
    const carried = items.find((item) => item.kind === "user" && item.text === "steer read");
    expect(carried).toMatchObject({ steered: true, read: true, seq: steerRead.seq });
    const unread = items.find((item) => item.kind === "user" && item.text === "steer unread");
    expect(unread).toMatchObject({ steered: true, read: false });
  });

  it("keeps steering sentences in place when the log has no turn/request records", () => {
    const records = [rec("message/user", { text: "a" }), rec("message/user", { text: "b", steer: true })];
    const items = historyItems(records);
    expect(items[1]).toMatchObject({ kind: "user", text: "b", steered: true });
    expect(items[1]).not.toHaveProperty("read");
  });

  it("shows streaming drafts until a finished message owns them", () => {
    const records = [
      rec("turn/start", { turnId: "t1", text: "go" }),
      rec("message/user", { text: "go" }),
      rec("assistant/partial", { runId: "r1", draftId: "r1:0", text: "hel", thinking: "pon" }),
      rec("assistant/partial", { runId: "r1", draftId: "r1:0", text: "lo", thinking: "" })
    ];
    const draftItems = historyItems(records);
    expect(draftItems.filter((item) => item.kind === "thinking")).toHaveLength(1);
    expect(draftItems.find((item) => item.kind === "thinking")).toMatchObject({ text: "pon" });
    const draft = draftItems.find((item) => item.kind === "assistant");
    expect(draft).toMatchObject({ text: "hello", draft: true });
    expect(draft).not.toHaveProperty("resumed");

    const finished = historyItems([
      ...records,
      rec("message/assistant", { text: "hello", reasoning: "pon", draftId: "r1:0" })
    ]);
    const answers = finished.filter((item) => item.kind === "assistant");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ text: "hello" });
    expect(answers[0]).not.toHaveProperty("draft");
  });

  it("does not open an answer bubble for a draft with no text yet", () => {
    const items = historyItems([
      rec("turn/start", { turnId: "t1", text: "go" }),
      rec("assistant/partial", { runId: "r1", draftId: "r1:0", text: "", thinking: "deep thought" })
    ]);
    expect(items.some((item) => item.kind === "thinking")).toBe(true);
    expect(items.some((item) => item.kind === "assistant")).toBe(false);
  });

  it("marks drafts written after a resume", () => {
    const items = historyItems([
      rec("turn/start", { turnId: "t1", text: "go" }),
      rec("turn/interrupt", { turnId: "t1", reason: "crash" }),
      rec("turn/resume", { turnId: "t1", mode: "auto", reason: "crash" }),
      rec("assistant/partial", { runId: "r2", draftId: "r2:0", text: "continued", thinking: "" })
    ]);
    expect(items.find((item) => item.kind === "assistant")).toMatchObject({ text: "continued", draft: true, resumed: true });
    expect(items.some((item) => item.kind === "turn" && item.event === "interrupt" && item.reason === "crash")).toBe(true);
    expect(items.some((item) => item.kind === "turn" && item.event === "resume")).toBe(true);
  });
});
