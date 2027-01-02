/**
 * Session records → provider-neutral conversation.
 *
 * The model must read the past it actually had, in the order it had it:
 *  - a steering sentence enters at the request that carried it, not where the
 *    reader typed it (the log keeps the delivery record in place);
 *  - a tool batch that was interrupted still carries every call, with a
 *    synthetic result for the ones that never reported back;
 *  - half-written assistant text stays as the last assistant message so a
 *    resume continues it instead of restarting;
 *  - reasoning produced by a different model is dropped rather than sent back.
 *
 * Sessions whose log holds no `message/*` records fall back to the turn-only
 * records older builds wrote; the result is sanitized so no call is left
 * without its result and no orphan result survives.
 */
import { imageRefList, imageRefOf, type ImageRef } from "./attachments.js";
import type { ToolCall } from "./model.js";
import type { SessionRecord } from "./session.js";

export type ConversationMessage =
  | { role: "user"; text: string; images?: ImageRef[] }
  | { role: "assistant"; text?: string; reasoning?: string; toolCalls?: ToolCall[]; model?: string }
  | { role: "tool"; toolCallId: string; name: string; text: string; image?: ImageRef; isError?: boolean };

export type ProjectionOptions = {
  /** Target model. Reasoning produced by another model is dropped. */
  model?: string;
  /** Called once with how many reasoning records were dropped. */
  onDropReasoning?: (count: number) => void;
};

/** One user message said while a turn was running; the wrapper both the live and replay path use. */
export function interjectionText(text: string): string {
  return `<softlet:interjection>\n${text}\n</softlet:interjection>`;
}

/** The half-written text the log ends on, if any. */
export function trailingDraft(records: readonly SessionRecord[]): string {
  let draft = "";
  for (const record of records) {
    switch (record.type) {
      case "assistant/partial":
        draft += string(record.data.text);
        break;
      case "turn/start":
        draft = "";
        break;
      case "turn/end":
        if (string(record.data.status) !== "interrupted") draft = "";
        break;
      case "message/assistant":
        draft = "";
        break;
      default:
        break;
    }
  }
  return draft;
}

/**
 * Where a steering message really entered the conversation.
 *
 * The delivery position stays what the transcript shows; this is what the model
 * reads. Everything the in-flight request produced is written after the
 * sentence but belongs before it in the next request.
 */
function carriedBy(records: readonly SessionRecord[]): {
  at: Map<number, SessionRecord[]>;
  carried: Set<number>;
} {
  const steers = new Map<number, SessionRecord>();
  for (const record of records) {
    if (record.type === "message/user" && record.data.steer === true) steers.set(record.seq, record);
  }
  const at = new Map<number, SessionRecord[]>();
  const carried = new Set<number>();
  for (const record of records) {
    if (record.type !== "turn/request") continue;
    const seqs = record.data.seqs;
    if (!Array.isArray(seqs)) continue;
    const taken: SessionRecord[] = [];
    for (const seq of seqs) {
      if (typeof seq !== "number" || carried.has(seq)) continue;
      const steer = steers.get(seq);
      if (steer === undefined) continue;
      carried.add(seq);
      taken.push(steer);
    }
    if (taken.length > 0) at.set(record.seq, taken);
  }
  return { at, carried };
}

/** One steering sentence as the model reads it. */
function steerMessage(record: SessionRecord): ConversationMessage | undefined {
  const text = string(record.data.text);
  const images = imageRefList(record.data.images);
  if (text === "" && images === undefined) return undefined;
  return {
    role: "user",
    text: interjectionText(text),
    ...(images === undefined ? {} : { images })
  };
}

function plainUserMessage(record: SessionRecord): ConversationMessage | undefined {
  const text = string(record.data.text);
  const images = imageRefList(record.data.images);
  if (text === "" && images === undefined) return undefined;
  return { role: "user", text, ...(images === undefined ? {} : { images }) };
}

function fromMessages(records: readonly SessionRecord[], model: string | undefined, onDrop: () => void): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  const { at: carriedAt, carried } = carriedBy(records);
  /** Text streamed since the last finished message; the turn's unfinished tail. */
  let draft = "";
  for (const record of records) {
    const carriedHere = carriedAt.get(record.seq);
    if (carriedHere !== undefined) {
      for (const steer of carriedHere) {
        const message = steerMessage(steer);
        if (message !== undefined) messages.push(message);
      }
    }
    switch (record.type) {
      case "assistant/partial":
        draft += string(record.data.text);
        break;
      case "turn/start":
        draft = "";
        break;
      case "turn/end":
        if (string(record.data.status) !== "interrupted") draft = "";
        break;
      case "message/user": {
        if (record.data.steer === true) {
          if (carried.has(record.seq)) break;
          const message = steerMessage(record);
          if (message !== undefined) messages.push(message);
          break;
        }
        const message = plainUserMessage(record);
        if (message !== undefined) messages.push(message);
        break;
      }
      case "message/assistant": {
        draft = "";
        const text = string(record.data.text);
        const reasoning = string(record.data.reasoning);
        const toolCalls = parseToolCalls(record.data.toolCalls);
        const recordedModel = string(record.data.model);
        const foreign = reasoning !== "" && model !== undefined && recordedModel !== "" && recordedModel !== model;
        if (foreign) onDrop();
        const keepReasoning = reasoning !== "" && !foreign;
        if (text === "" && !keepReasoning && toolCalls.length === 0) break;
        messages.push({
          role: "assistant",
          ...(text === "" ? {} : { text }),
          ...(keepReasoning ? { reasoning } : {}),
          ...(toolCalls.length === 0 ? {} : { toolCalls }),
          ...(recordedModel === "" ? {} : { model: recordedModel })
        });
        break;
      }
      case "message/tool": {
        const toolCallId = string(record.data.toolCallId);
        if (toolCallId === "") break;
        const isError = record.data.isError === true;
        const image = isError ? undefined : imageRefOf(record.data.image);
        messages.push({
          role: "tool",
          toolCallId,
          name: string(record.data.name) || "tool",
          text: string(record.data.text),
          ...(image === undefined ? {} : { image }),
          ...(isError ? { isError: true } : {})
        });
        break;
      }
      case "message/notice": {
        if (record.data.silent === true) break;
        const text = string(record.data.text);
        if (text !== "") {
          messages.push({
            role: "user",
            text: text.includes("<softlet:") ? text : `（运行时通知）${text}`
          });
        }
        break;
      }
      case "message/context": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "user", text });
        break;
      }
      default:
        break;
    }
  }
  // A draft the log ends on is the interrupted turn's half-written answer.
  if (draft !== "") messages.push({ role: "assistant", text: draft });
  return messages;
}

/** Old sessions: user/assistant text only; tool records have no provider ids. */
function fromLegacy(records: readonly SessionRecord[]): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const record of records) {
    switch (record.type) {
      case "turn/user": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "user", text });
        break;
      }
      case "turn/assistant": {
        const text = string(record.data.text);
        if (text !== "") messages.push({ role: "assistant", text });
        break;
      }
      case "transaction/reject": {
        const error = string(record.data.error);
        messages.push({ role: "user", text: `（运行时通知）上一轮改动未生效：${error}` });
        break;
      }
      default:
        break;
    }
  }
  return messages;
}

/** Keep tool calls whose results never landed, marked unknown; drop orphan results. */
function sanitize(messages: readonly ConversationMessage[]): ConversationMessage[] {
  const out: ConversationMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role === "tool") continue; // handled below the assistant that owns it
    if (message.role === "user") {
      out.push(message);
      continue;
    }
    const calls = message.toolCalls ?? [];
    const results: ConversationMessage[] = [];
    let cursor = index + 1;
    while (cursor < messages.length && messages[cursor]?.role === "tool") {
      results.push(messages[cursor] as ConversationMessage);
      cursor += 1;
    }
    const resultIds = new Set(results.map((result) => (result.role === "tool" ? result.toolCallId : "")));
    const keptIds = new Set(calls.map((call) => call.id));
    const keptResults = results.filter((result) => result.role === "tool" && keptIds.has(result.toolCallId));
    // Every call stays: one without a result was interrupted mid-execution.
    // The model has to know the call happened and that it may have taken
    // effect, before deciding to retry. Restore is at-most-once.
    const missing = calls
      .filter((call) => !resultIds.has(call.id))
      .map(
        (call): ConversationMessage => ({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          text: "（这次工具调用没有结果：回合在执行中被中断。它可能已经生效，也可能没有；重试前先确认。）",
          isError: true
        })
      );
    if (calls.length === 0 && (message.text === undefined || message.text === "") && (message.reasoning === undefined || message.reasoning === "")) {
      index = cursor - 1;
      continue;
    }
    out.push({
      role: "assistant",
      ...(message.text === undefined ? {} : { text: message.text }),
      ...(message.reasoning === undefined ? {} : { reasoning: message.reasoning }),
      ...(calls.length === 0 ? {} : { toolCalls: calls }),
      ...(message.model === undefined ? {} : { model: message.model })
    });
    out.push(...keptResults, ...missing);
    index = cursor - 1;
  }
  return out;
}

export function projectConversation(records: readonly SessionRecord[], options: ProjectionOptions = {}): ConversationMessage[] {
  let dropped = 0;
  const messages = records.some((record) => record.type.startsWith("message/"))
    ? fromMessages(records, options.model, () => (dropped += 1))
    : fromLegacy(records);
  if (dropped > 0) options.onDropReasoning?.(dropped);
  return sanitize(messages);
}

function parseToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ToolCall[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = string(record.id);
    const name = string(record.name);
    if (id === "" || name === "") continue;
    const args = record.arguments;
    calls.push({
      id,
      name,
      arguments: args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
    });
  }
  return calls;
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}
