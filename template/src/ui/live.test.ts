import { describe, expect, it } from "vitest";
import type { Item } from "../shell/types.js";
import { groupTurns } from "../shell/transcript.js";
import { applyChatEvent, mergeHistory } from "./live.js";

const kinds = (items: Item[]): string[] =>
  items.map((item) => {
    if (item.kind === "thinking") return `thinking:${item.text}`;
    if (item.kind === "assistant") return `assistant:${item.text}`;
    return item.kind;
  });

describe("live chat events", () => {
  it("keeps interleaved thought and answer chunks in one message", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "thinking", text: "先想" }, 2);
    items = applyChatEvent(items, { type: "text", text: "有" }, 3);
    items = applyChatEvent(items, { type: "thinking", text: "再想" }, 4);
    items = applyChatEvent(items, { type: "text", text: "继续" }, 5);
    expect(kinds(items)).toEqual(["user", "thinking:先想再想", "assistant:有继续"]);
    const [turn] = groupTurns(items, true);
    expect(turn?.pieces.map((piece) => (piece.kind === "row" ? `row:${piece.row.kind}` : piece.kind))).toEqual([
      "row:thinking",
      "answer"
    ]);
  });

  it("places a late thought before the answer of the same message", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "text", text: "有" }, 2);
    items = applyChatEvent(items, { type: "thinking", text: "再想" }, 3);
    expect(kinds(items)).toEqual(["user", "thinking:再想", "assistant:有"]);
    items = applyChatEvent(items, { type: "text", text: "继续" }, 4);
    expect(kinds(items)).toEqual(["user", "thinking:再想", "assistant:有继续"]);
  });

  it("starts a new message after a tool event", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "thinking", text: "第一条" }, 2);
    items = applyChatEvent(items, { type: "text", text: "先说" }, 3);
    items = applyChatEvent(items, { type: "tool", phase: "call", name: "js", arguments: {} }, 4);
    items = applyChatEvent(items, { type: "tool", phase: "result", name: "js", ok: true, preview: "ok" }, 5);
    items = applyChatEvent(items, { type: "thinking", text: "第二条" }, 6);
    items = applyChatEvent(items, { type: "text", text: "后说" }, 7);
    expect(kinds(items).slice(1)).toEqual([
      "thinking:第一条",
      "assistant:先说",
      "tool",
      "tool",
      "thinking:第二条",
      "assistant:后说"
    ]);
  });

  it("places an interjection at the request boundary, not inside the old request", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "thinking", text: "旧请求的思考" }, 2);
    items = applyChatEvent(items, { type: "steer", seq: 5, text: "顺便改标题", time: 3 }, 4);
    items = applyChatEvent(items, { type: "thinking", text: "新请求的思考" }, 5);
    const [turn] = groupTurns(items, true);
    expect(turn?.pieces.map((piece) => (piece.kind === "row" ? `row:${piece.row.kind}` : piece.kind))).toEqual([
      "row:thinking",
      "said",
      "row:thinking"
    ]);
  });

  it("does not turn a delivered sentence into a boundary on a thought", () => {
    const pending: Item = {
      kind: "user",
      seq: 7,
      text: "还没被请求带走",
      steered: true,
      read: false,
      time: 2
    };
    const items: Item[] = [{ kind: "user", text: "开始", time: 1 }, pending];
    const next = applyChatEvent(items, { type: "thinking", text: "仍然来自旧请求" }, 3);
    expect(next.find((item) => item.kind === "user" && item.seq === 7)).toMatchObject({ read: false });
    expect(groupTurns(next, true)[0]?.unread).toEqual([{ text: "还没被请求带走", time: 2 }]);
  });

  it("shows a carried sentence once even if the event repeats", () => {
    let items: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    items = applyChatEvent(items, { type: "steer", seq: 9, text: "只出现一次", time: 2 }, 3);
    items = applyChatEvent(items, { type: "steer", seq: 9, text: "只出现一次", time: 2 }, 4);
    expect(items.filter((item) => item.kind === "user" && item.seq === 9)).toHaveLength(1);
  });

  it("merges a delta onto the prefix the page already has, keeping the head whole", () => {
    const prompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "元规则", mode: "load" };
    const user: Item = { kind: "user", text: "改页脚", time: 1 };
    const answer: Item = { kind: "assistant", text: "改好了", time: 2 };
    const next = mergeHistory([prompt, user], 1, { head: [prompt], prefix: 1, items: [answer] });
    expect(next).toEqual([prompt, user, answer]);
  });

  it("replaces everything after the prefix, so live rows that drifted are gone", () => {
    const prompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "元规则", mode: "load" };
    const user: Item = { kind: "user", text: "跑一下", time: 1 };
    const live: Item[] = [prompt, user, { kind: "tool", phase: "output", name: "js", text: "tick", time: 2 }];
    const projected: Item[] = [
      { kind: "tool", phase: "call", name: "js", arguments: {}, time: 2 },
      { kind: "tool", phase: "result", name: "js", ok: true, preview: "tick", time: 3 }
    ];
    const next = mergeHistory(live, 1, { head: [prompt], prefix: 1, items: projected });
    expect(next).toEqual([prompt, user, ...projected]);
  });

  it("takes the head whole, so a new prompt snapshot never shifts the prefix", () => {
    const oldPrompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "旧", mode: "load" };
    const newPrompt: Item = { kind: "context", block: "system_prompt", label: "系统提示词", text: "新", mode: "load" };
    const user: Item = { kind: "user", text: "嗨", time: 1 };
    const next = mergeHistory([oldPrompt, user], 1, { head: [newPrompt], prefix: 1, items: [] });
    expect(next).toEqual([newPrompt, user]);
  });
});
