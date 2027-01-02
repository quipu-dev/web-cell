import { describe, expect, it } from "vitest";
import type { SessionRecord } from "./session.js";
import {
  MAX_AUTO_RESUME,
  canResume,
  danglingCalls,
  interruptionReason,
  isOpen,
  isResumable,
  lastTurn,
  resumeCount
} from "./turn.js";

let seq = 0;
function record(type: string, data: Record<string, unknown> = {}): SessionRecord {
  seq += 1;
  return { type, seq, time: seq, data };
}

describe("turn lifecycle", () => {
  it("counts continuations per mode and bounds automatic resume", () => {
    const records = [
      record("turn/start", { turnId: "t1", text: "写" }),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "crash" }),
      record("turn/resume", { turnId: "t1", mode: "auto", reason: "crash" }),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "crash" }),
      record("turn/resume", { turnId: "t1", mode: "auto", reason: "crash" })
    ];
    const turn = lastTurn(records);
    expect(turn?.autoResumes).toBe(MAX_AUTO_RESUME);
    expect(canResume(turn, "auto")).toMatchObject({ ok: false, limit: MAX_AUTO_RESUME });
    expect(canResume(turn, "manual")).toEqual({ ok: true });
    expect(canResume(turn, "reload")).toEqual({ ok: true });
    expect(resumeCount(turn!, "auto")).toBe(MAX_AUTO_RESUME);
    // A continuation reopens the turn.
    expect(isOpen(turn)).toBe(true);
    expect(isResumable(turn)).toBe(true);
  });

  it("keeps a reload and a manual continuation unbounded", () => {
    const records = [record("turn/start", { turnId: "t1", text: "写" })];
    for (let i = 0; i < 9; i += 1) {
      records.push(record("turn/end", { turnId: "t1", status: "interrupted", reason: "reload" }));
      records.push(record("turn/resume", { turnId: "t1", mode: i < 5 ? "reload" : "manual", reason: "reload" }));
    }
    const turn = lastTurn(records);
    expect(turn?.reloadResumes).toBe(5);
    expect(turn?.manualResumes).toBe(4);
    expect(canResume(turn, "reload")).toEqual({ ok: true });
    expect(canResume(turn, "manual")).toEqual({ ok: true });
  });

  it("names the interruption reason for a manual continue", () => {
    const base = record("turn/start", { turnId: "t1", text: "写" });
    const stopped = lastTurn([
      base,
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "user" })
    ]);
    expect(interruptionReason(stopped!, "manual")).toBe("user");
    const limit = lastTurn([
      base,
      record("turn/resume", { turnId: "t1", mode: "auto", reason: "crash" }),
      record("turn/resume", { turnId: "t1", mode: "auto", reason: "crash" }),
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "crash" })
    ]);
    expect(interruptionReason(limit!, "manual")).toBe("limit");
    const errored = lastTurn([
      base,
      record("turn/end", { turnId: "t1", status: "interrupted", reason: "error" })
    ]);
    expect(interruptionReason(errored!, "manual")).toBe("error");
  });

  it("lists tool calls the last turn dispatched without a result", () => {
    const records = [
      record("turn/start", { turnId: "t1", text: "跑" }),
      record("tool/call", { name: "js", arguments: {}, toolCallId: "c1" }),
      record("tool/call", { name: "js", arguments: {}, toolCallId: "c2" }),
      record("tool/result", { name: "js", ok: true, preview: "ok", toolCallId: "c1" })
    ];
    expect(danglingCalls(records)).toEqual([{ name: "js", toolCallId: "c2" }]);
  });
});
