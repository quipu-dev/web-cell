import { describe, expect, it } from "vitest";
import { historyDelta, historyItems, type HistoryDelta } from "./history.js";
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

function at(seq: number, type: string, data: Record<string, unknown> = {}): SessionRecord {
  return { type, seq, time: 1000 + seq, data };
}

function merge(previous: ReturnType<typeof historyItems>, previousHeadLength: number, delta: HistoryDelta) {
  return [...delta.head, ...previous.slice(previousHeadLength).slice(0, delta.prefix), ...delta.items];
}

describe("history delta", () => {
  const firstTurn: SessionRecord[] = [
    at(1, "turn/start", { turnId: "t1" }),
    at(2, "message/user", { text: "改页脚" }),
    at(3, "tool/call", { toolCallId: "a1", name: "read", arguments: { path: "a" } }),
    at(4, "tool/result", { toolCallId: "a1", name: "read", ok: true, preview: "x" }),
    at(5, "message/tool", { toolCallId: "c1", name: "read", text: "x" }),
    at(6, "message/assistant", { text: "改好了" }),
    at(7, "turn/end", { turnId: "t1", status: "done" })
  ];

  it("returns the whole body when no cursor is given", () => {
    const delta = historyDelta(firstTurn);
    expect(delta.prefix).toBe(0);
    expect(delta.head).toEqual([]);
    expect(delta.items).toEqual(historyItems(firstTurn));
    expect(delta.cursor).toBe(7);
  });

  it("reuses everything up to a completed turn and sends only the tail", () => {
    const records: SessionRecord[] = [
      ...firstTurn,
      at(8, "turn/start", { turnId: "t2" }),
      at(9, "message/user", { text: "再改标题" }),
      at(10, "message/assistant", { text: "改好了" }),
      at(11, "turn/end", { turnId: "t2", status: "done" })
    ];
    const before = historyDelta(records.slice(0, 7));
    const delta = historyDelta(records, before.cursor);
    expect(delta.prefix).toBe(before.items.length);
    expect(delta.items.length).toBeGreaterThan(0);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
  });

  it("stops at the last completed turn when the cursor is mid-turn", () => {
    const records: SessionRecord[] = [
      ...firstTurn,
      at(8, "turn/start", { turnId: "t2" }),
      at(9, "message/user", { text: "再改标题" }),
      at(10, "assistant/partial", { draftId: "r:0", text: "先看", thinking: "想" })
    ];
    const before = historyDelta(records.slice(0, 7));
    const delta = historyDelta(records, before.cursor);
    expect(delta.prefix).toBe(before.items.length);
    expect(delta.cursor).toBe(10);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
  });

  it("replaces the whole body when no turn has completed yet", () => {
    const records = [at(1, "turn/start", { turnId: "t1" }), at(2, "message/user", { text: "嗨" })];
    const delta = historyDelta(records, 2);
    expect(delta.prefix).toBe(0);
    expect(delta.items).toEqual(historyItems(records));
  });

  it("does not reuse a boundary where a result is still waiting for its message", () => {
    const records = [
      at(1, "turn/start", { turnId: "t1" }),
      at(2, "message/user", { text: "跑一下" }),
      at(3, "tool/call", { name: "js", arguments: {} }),
      at(4, "tool/result", { name: "js", ok: true, preview: "a" }),
      at(5, "turn/end", { turnId: "t1", status: "done" }),
      at(6, "message/tool", { toolCallId: "c1", name: "js", text: "a" })
    ];
    const delta = historyDelta(records, 5);
    expect(delta.prefix).toBe(0);
    expect(delta.items).toEqual(historyItems(records));
  });

  it("keeps the prompt in the head, so a new snapshot never shifts the prefix", () => {
    const records = [
      ...firstTurn,
      at(8, "session/prompt", { text: "元规则" }),
      at(9, "turn/start", { turnId: "t2" }),
      at(10, "message/user", { text: "下一轮" })
    ];
    const before = historyDelta(records.slice(0, 7));
    expect(before.head).toEqual([]);
    const delta = historyDelta(records, before.cursor);
    expect(delta.head).toHaveLength(1);
    expect(delta.head[0]).toMatchObject({ block: "system_prompt", text: "元规则" });
    expect(delta.prefix).toBe(before.items.length);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
  });

  it("keeps a steering sentence placed at a later request in the tail", () => {
    const records = [
      ...firstTurn,
      at(8, "turn/start", { turnId: "t2" }),
      at(9, "message/user", { text: "下一轮" }),
      at(10, "message/user", { text: "顺便", steer: true, turnId: "t2" }),
      at(11, "turn/request", { turnId: "t2", seqs: [10] }),
      at(12, "turn/end", { turnId: "t2", status: "done" })
    ];
    const before = historyDelta(records.slice(0, 7));
    const delta = historyDelta(records, before.cursor);
    expect(delta.prefix).toBe(before.items.length);
    expect(merge([...before.head, ...before.items], before.head.length, delta)).toEqual(historyItems(records));
    const steered = delta.items.find((item) => item.kind === "user" && item.steered === true);
    expect(steered).toMatchObject({ text: "顺便", read: true });
  });
});
