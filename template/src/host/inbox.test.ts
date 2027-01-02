import { describe, expect, it } from "vitest";
import type { SessionRecord } from "./session.js";
import { pendingSteers, readSeqsOf } from "./inbox.js";

let seq = 0;
function record(type: string, data: Record<string, unknown> = {}): SessionRecord {
  seq += 1;
  return { type, seq, time: seq, data };
}

describe("pending steering sentences", () => {
  it("takes only steering sentences after the baseline not yet listed by a request", () => {
    const first = record("message/user", { text: "问" });
    const early = record("message/user", { text: "旧插话", steer: true });
    const listed = record("message/user", { text: "已读插话", steer: true });
    const fresh = record("message/user", { text: "新插话", steer: true });
    const records = [
      first,
      early,
      listed,
      record("turn/request", { turnId: "t1", seqs: [listed.seq] }),
      fresh
    ];
    const baseline = early.seq;
    expect(readSeqsOf(records).has(listed.seq)).toBe(true);
    expect(pendingSteers(records, baseline).map((entry) => entry.seq)).toEqual([fresh.seq]);
    expect(pendingSteers(records, 0).map((entry) => entry.seq)).toEqual([early.seq, fresh.seq]);
  });

  it("ignores ordinary user messages and reads no request as no seqs", () => {
    const prompt = record("message/user", { text: "问" });
    const steer = record("message/user", { text: "插话", steer: true });
    expect(readSeqsOf([prompt, steer]).size).toBe(0);
    expect(pendingSteers([prompt, steer], prompt.seq).map((entry) => entry.seq)).toEqual([steer.seq]);
  });
});
