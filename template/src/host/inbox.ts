/**
 * A session's unread steering sentences.
 *
 * Delivery writes the log first: the transcript, another page and the next
 * projection all see the message whether or not a model request is in flight.
 * A sentence is *read* only when a `turn/request` record lists its seq. The
 * host therefore needs no in-memory queue that a hot replacement could lose:
 * the pending set is derived from the log, bounded by the run's baseline (the
 * last record the run's history covered).
 */
import type { SessionRecord } from "./session.js";

/** The seqs some request carried, or an empty set when the log has no request records yet. */
export function readSeqsOf(records: readonly SessionRecord[]): Set<number> {
  const listed = new Set<number>();
  for (const record of records) {
    if (record.type !== "turn/request") continue;
    const seqs = record.data.seqs;
    if (!Array.isArray(seqs)) continue;
    for (const seq of seqs) {
      if (typeof seq === "number") listed.add(seq);
    }
  }
  return listed;
}

/**
 * Steering sentences this run has not carried yet: written after the history
 * baseline and not listed by any request. A sentence an earlier, stopped turn
 * never carried is at or below the next run's baseline, so it stays in its
 * delivery position instead of being replayed at a request boundary.
 */
export function pendingSteers(records: readonly SessionRecord[], baseline: number): SessionRecord[] {
  const read = readSeqsOf(records);
  return records.filter(
    (record) =>
      record.type === "message/user" &&
      record.data.steer === true &&
      record.seq > baseline &&
      !read.has(record.seq)
  );
}
