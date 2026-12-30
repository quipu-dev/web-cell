/**
 * The same model message, reached two ways: a reload projects the session log
 * through `historyItems`; a live turn folds the same chunks through the page's
 * event reducer. Both must end at one thinking row followed by one answer,
 * even when the provider interleaved thought and answer deltas.
 */
import { describe, expect, it } from "vitest";
import { historyItems } from "../../template/src/host/history.js";
import type { SessionRecord } from "../../template/src/host/session.js";
import { groupTurns } from "../../template/src/shell/transcript.js";
import { applyChatEvent } from "../../template/src/ui/live.js";
import type { Item } from "../../template/src/shell/types.js";

let seq = 0;
function record(type: string, data: Record<string, unknown>, time = 1000 + seq): SessionRecord {
  seq += 1;
  return { type, seq, time, data };
}

const shape = (items: Item[]) => {
  const [turn] = groupTurns(items, false);
  return { status: turn?.status, pieces: turn?.pieces ?? [] };
};

describe("history and live projections agree", () => {
  it("shows interleaved thought/answer chunks as one thinking row and one answer", () => {
    seq = 0;
    const records = [
      record("turn/start", { turnId: "t1", text: "开始" }),
      record("message/user", { text: "开始" }),
      record("message/assistant", { text: "有继续", reasoning: "先想再想" }),
      record("turn/end", { turnId: "t1", status: "done" })
    ];
    const fromHistory = shape(historyItems(records));

    let live: Item[] = [{ kind: "user", text: "开始", time: 1 }];
    live = applyChatEvent(live, { type: "thinking", text: "先想" }, 2);
    live = applyChatEvent(live, { type: "text", text: "有" }, 3);
    live = applyChatEvent(live, { type: "thinking", text: "再想" }, 4);
    live = applyChatEvent(live, { type: "text", text: "继续" }, 5);
    const fromLive = shape(live);

    const rowsOf = (items: Item[]) =>
      shape(items).pieces.map((piece) => {
        if (piece.kind === "row") return `row:${piece.row.kind}:${"text" in piece.row ? piece.row.text : ""}`;
        if (piece.kind === "answer") return `answer:${piece.block.text}`;
        return piece.kind;
      });
    expect(rowsOf(historyItems(records))).toEqual(["row:thinking:先想再想", "answer:有继续"]);
    expect(rowsOf(live)).toEqual(["row:thinking:先想再想", "answer:有继续"]);
    expect(fromHistory.pieces.map((piece) => piece.kind)).toEqual(fromLive.pieces.map((piece) => piece.kind));
  });

  it("keeps tool calls and results paired when the history is regrouped", () => {
    seq = 0;
    const records = [
      record("turn/start", { turnId: "t1", text: "查两处" }),
      record("message/user", { text: "查两处" }),
      record("message/assistant", {
        text: "",
        toolCalls: [
          { id: "c1", name: "js", arguments: { code: "one" } },
          { id: "c2", name: "js", arguments: { code: "two" } }
        ]
      }),
      record("tool/call", { toolCallId: "c1", name: "js", arguments: { code: "one" } }),
      record("tool/call", { toolCallId: "c2", name: "js", arguments: { code: "two" } }),
      record("tool/result", { toolCallId: "c1", name: "js", ok: true, preview: "one-ok" }),
      record("tool/result", { toolCallId: "c2", name: "js", ok: true, preview: "two-ok" }),
      record("message/tool", { toolCallId: "c1", name: "js", text: "one-ok" }),
      record("message/tool", { toolCallId: "c2", name: "js", text: "two-ok" }),
      record("turn/end", { turnId: "t1", status: "done" })
    ];
    const [turn] = groupTurns(historyItems(records), false);
    const tools = (turn?.pieces ?? []).flatMap((piece) =>
      piece.kind === "row" && piece.row.kind === "tool"
        ? [[piece.row.toolCallId, piece.row.ok, piece.row.preview, piece.row.summary]]
        : []
    );
    expect(tools).toEqual([
      ["c1", true, "one-ok", "one"],
      ["c2", true, "two-ok", "two"]
    ]);
  });
});
