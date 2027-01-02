/**
 * A turn's life in the record stream.
 *
 * `turn/start` opens it, `turn/resume` counts a continuation, `turn/interrupt`
 * says why it stopped early, and `turn/end` closes it. A turn without
 * `turn/end` was cut off by the page going away; a turn ending with
 * `status: "interrupted"` can be continued. Automatic continuation after a
 * crash is bounded per turn, so a crash loop cannot continue forever; a hot
 * replacement hands the turn to the next generation without spending that
 * budget, and a reader's explicit continuation is never capped.
 */
import type { SessionRecord } from "./session.js";

/** How many times one turn may be continued automatically after an unexpected interruption. */
export const MAX_AUTO_RESUME = 2;

/** Why a turn is being continued. */
export type ResumeMode = "auto" | "manual" | "reload";

/** What the log says interrupted the turn, when that is known. */
export type ResumeReason = "crash" | "reload" | "user" | "error" | "limit" | "unknown";

export type TurnEnd = { status: string; reason?: string };

export type TurnState = {
  turnId: string;
  /** The prompt this turn answers; a resume replays it. */
  text: string;
  startedAt: number;
  /** Every continuation so far, whatever its mode. */
  attempts: number;
  /** Automatic continuations after an unexpected interruption. */
  autoResumes: number;
  /** Continuations caused by a hot replacement. */
  reloadResumes: number;
  /** Continuations the reader asked for. */
  manualResumes: number;
  /** Undefined while the turn is still open. */
  end?: TurnEnd;
  /** Why the turn was interrupted, when an interrupt record exists. */
  interrupted?: string;
};

function resumeModeOf(value: unknown): ResumeMode {
  return value === "manual" || value === "reload" ? value : "auto";
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The most recent turn in the log, open or closed. */
export function lastTurn(records: readonly SessionRecord[]): TurnState | undefined {
  let turn: TurnState | undefined;
  for (const record of records) {
    switch (record.type) {
      case "turn/start": {
        const turnId = string(record.data.turnId);
        if (turnId === "") break;
        turn = {
          turnId,
          text: string(record.data.text),
          startedAt: record.time,
          attempts: 0,
          autoResumes: 0,
          reloadResumes: 0,
          manualResumes: 0
        };
        break;
      }
      case "turn/resume": {
        if (turn === undefined || string(record.data.turnId) !== turn.turnId) break;
        turn.attempts += 1;
        const mode = resumeModeOf(record.data.mode);
        if (mode === "manual") turn.manualResumes += 1;
        else if (mode === "reload") turn.reloadResumes += 1;
        else turn.autoResumes += 1;
        // A continuation reopens the turn. Without this, a second crash in a
        // resumed run still looked like the old closed turn.
        turn.end = undefined;
        break;
      }
      case "turn/interrupt": {
        if (turn !== undefined && string(record.data.turnId) === turn.turnId) {
          turn.interrupted = string(record.data.reason) || "unknown";
        }
        break;
      }
      case "turn/end": {
        if (turn !== undefined && string(record.data.turnId) === turn.turnId) {
          const status = string(record.data.status) || "done";
          const reason = string(record.data.reason);
          turn.end = { status, ...(reason === "" ? {} : { reason }) };
        }
        break;
      }
      default:
        break;
    }
  }
  return turn;
}

/** What a call that never got a result says in the log. */
export const INTERRUPTED_RESULT = "（这次工具调用没有结果：回合在执行中被中断。它可能已经生效，也可能没有。）";

/** Tool calls the last turn dispatched and never finished. */
export function danglingCalls(records: readonly SessionRecord[]): Array<{ toolCallId?: string; name: string }> {
  let start = -1;
  for (const [index, record] of records.entries()) {
    if (record.type === "turn/start") start = index;
  }
  if (start === -1) return [];
  const open: Array<{ toolCallId?: string; name: string }> = [];
  for (const record of records.slice(start)) {
    if (record.type === "tool/call") {
      const toolCallId = string(record.data.toolCallId);
      open.push({ name: string(record.data.name) || "tool", ...(toolCallId === "" ? {} : { toolCallId }) });
      continue;
    }
    if (record.type !== "tool/result") continue;
    const toolCallId = string(record.data.toolCallId);
    const at = toolCallId === "" ? 0 : open.findIndex((call) => call.toolCallId === toolCallId);
    if (at !== -1 && open.length > 0) open.splice(at, 1);
  }
  return open;
}

/** A turn the page left behind: started, never closed. */
export function isOpen(turn: TurnState | undefined): boolean {
  return turn !== undefined && turn.end === undefined;
}

/** A turn worth continuing: open, or closed as interrupted. */
export function isResumable(turn: TurnState | undefined): boolean {
  if (turn === undefined) return false;
  return turn.end === undefined || turn.end.status === "interrupted";
}

/** How many continuations of this mode the turn has already had. */
export function resumeCount(turn: TurnState, mode: ResumeMode): number {
  if (mode === "manual") return turn.manualResumes;
  if (mode === "reload") return turn.reloadResumes;
  return turn.autoResumes;
}

/** The per-turn ceiling for a mode, or undefined when the mode is unbounded. */
export function resumeLimit(mode: ResumeMode): number | undefined {
  if (mode === "manual" || mode === "reload") return undefined;
  return MAX_AUTO_RESUME;
}

/** Whether another continuation is allowed. Manual and reload continuations are not capped. */
export function canResume(
  turn: TurnState | undefined,
  mode: ResumeMode
): { ok: true; limit?: number } | { ok: false; limit: number } {
  const limit = resumeLimit(mode);
  if (turn === undefined) return { ok: false, limit: limit ?? 0 };
  if (limit === undefined) return { ok: true };
  return resumeCount(turn, mode) < limit ? { ok: true, limit } : { ok: false, limit };
}

/** Why the log says this turn stopped, for the continuation notice. */
export function interruptionReason(turn: TurnState, mode: ResumeMode): ResumeReason {
  if (turn.end?.reason === "user") return "user";
  // A manual resume after the automatic budget is its own case: the model should
  // know it is not simply being retried again.
  if (mode === "manual" && turn.autoResumes >= MAX_AUTO_RESUME) return "limit";
  if (turn.end?.reason === "reload") return "reload";
  if (turn.end?.reason === "crash") return "crash";
  if (turn.end?.reason === "error") return "error";
  if (turn.interrupted === "reload") return "reload";
  if (turn.interrupted === "crash") return "crash";
  return "unknown";
}
