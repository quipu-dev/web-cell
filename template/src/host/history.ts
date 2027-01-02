/**
 * Session records → the shell's `Item[]`.
 *
 * A streaming turn writes `assistant/partial` snapshots so a page that reloads
 * mid-turn still shows the text generated so far. A finished `message/assistant`
 * owns its draft (via `draftId`): once it exists the draft is dropped, so text
 * never doubles.
 *
 * Steering sentences enter the transcript at the request that first carried
 * them (`turn/request.seqs`), not where the reader typed them; a sentence no
 * request carried stays at its record position with `read: false`.
 *
 * The projection is also the transport: a caller that already holds a prefix
 * of the transcript passes its cursor back and gets only what came after the
 * last completed turn (`historyDelta`). A turn that has ended never projects
 * differently again, so that prefix is the unit that can be reused.
 */
import type { Item, ToolImage } from "../shell/index.js";
import type { SessionRecord } from "./session.js";
import { imageRefOf, imageRefList } from "./attachments.js";

/** A stored image reference, in the shape the shell renders. */
function imageOf(value: unknown): ToolImage | undefined {
  const ref = imageRefOf(value);
  if (ref === undefined) return undefined;
  return {
    id: ref.id,
    mediaType: ref.mediaType,
    ...(ref.width > 0 ? { width: ref.width } : {}),
    ...(ref.height > 0 ? { height: ref.height } : {})
  };
}

function imageListOf(value: unknown): ToolImage[] | undefined {
  const refs = imageRefList(value);
  if (refs === undefined) return undefined;
  const images = refs.map(imageOf).filter((image): image is ToolImage => image !== undefined);
  return images.length === 0 ? undefined : images;
}

/** How a context record is named in the transcript. */
const BLOCK_LABELS: Record<string, string> = {
  cell_identity: "细胞身份",
  project_instructions: "项目约定",
  tool_catalog: "工具目录",
  job: "后台任务"
};

export function blockLabel(name: string): string {
  return BLOCK_LABELS[name] ?? name;
}

function nameChangeOf(value: unknown): { added: string[]; removed: string[] } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { added?: unknown; removed?: unknown };
  const list = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((name): name is string => typeof name === "string") : [];
  return { added: list(record.added), removed: list(record.removed) };
}

/**
 * The seqs some request carried to the model, or `undefined` when this log has
 * no `turn/request` records at all (sessions written before they existed).
 */
function readSeqsOf(records: readonly SessionRecord[]): Set<number> | undefined {
  let seen = false;
  const listed = new Set<number>();
  for (const record of records) {
    if (record.type !== "turn/request") continue;
    seen = true;
    const seqs = record.data.seqs;
    if (!Array.isArray(seqs)) continue;
    for (const seq of seqs) {
      if (typeof seq === "number") listed.add(seq);
    }
  }
  return seen ? listed : undefined;
}

export type HistoryDelta = {
  head: Item[];
  prefix: number;
  items: Item[];
  cursor: number;
};

/** The prompt snapshot sits above everything, whatever the log order. */
function headOf(records: readonly SessionRecord[]): Item[] {
  const prompt = records.filter((record) => record.type === "session/prompt").at(-1);
  const text = typeof prompt?.data.text === "string" ? prompt.data.text : "";
  if (text === "") return [];
  return [
    {
      kind: "context",
      block: "system_prompt",
      label: "系统提示词",
      title: "系统提示词",
      mode: "load",
      text,
      ...(prompt?.time === undefined ? {} : { time: prompt.time })
    }
  ];
}

function cursorOf(records: readonly SessionRecord[]): number {
  return records.at(-1)?.seq ?? 0;
}

type AssistantItem = Extract<Item, { kind: "assistant" }>;
type ThinkingItem = Extract<Item, { kind: "thinking" }>;
type ToolResultItem = Extract<Item, { kind: "tool"; phase: "result" }>;
type Draft = { text: AssistantItem; thinking?: ThinkingItem; placed: boolean };

/** A draft becomes a bubble only once it has text: reasoning alone is a thinking row. */
function placeDraft(items: Item[], draft: Draft): void {
  if (draft.placed || draft.text.text === "") return;
  const after = draft.thinking === undefined ? -1 : items.indexOf(draft.thinking);
  if (after === -1) items.push(draft.text);
  else items.splice(after + 1, 0, draft.text);
  draft.placed = true;
}

type Prepass = {
  readSeqs: Set<number> | undefined;
  steers: Map<number, SessionRecord>;
  finished: Set<string>;
};

type FoldState = {
  items: Item[];
  drafts: Map<string, Draft>;
  /** Results still waiting for the `message/tool` that names them, in order. */
  unnamed: ToolResultItem[];
  /** Ids of the last assistant message's calls, waiting for their `tool/call`. */
  batch: string[];
  /** After a `turn/resume`, the drafts it produces are a continuation. */
  resumed: boolean;
  /** The last answer text this projection emitted. */
  lastAnswer: string;
  /** The sentences already shown at the request that first carried them. */
  placedSteers: Set<number>;
};

type Boundary = { from: number; items: number; tail: FoldState };

function prepassOf(records: readonly SessionRecord[]): Prepass {
  const steers = new Map<number, SessionRecord>();
  const finished = new Set<string>();
  for (const record of records) {
    if (record.type === "message/user" && record.data.steer === true) steers.set(record.seq, record);
    if (record.type === "message/assistant" && typeof record.data.draftId === "string") {
      finished.add(record.data.draftId);
    }
  }
  return { readSeqs: readSeqsOf(records), steers, finished };
}

function emptyState(): FoldState {
  return {
    items: [],
    drafts: new Map(),
    unnamed: [],
    batch: [],
    resumed: false,
    lastAnswer: "",
    placedSteers: new Set()
  };
}

/** A user row for a normal prompt or a steering sentence. */
function userItem(record: SessionRecord, readSeqs: Set<number> | undefined): Item {
  const data = record.data;
  const text = typeof data.text === "string" ? data.text : "";
  const images = imageListOf(data.images);
  if (data.steer === true) {
    return {
      kind: "user",
      seq: record.seq,
      text,
      steered: true,
      ...(readSeqs === undefined ? {} : { read: readSeqs.has(record.seq) }),
      ...(images === undefined ? {} : { images }),
      time: record.time
    };
  }
  return { kind: "user", text, ...(images === undefined ? {} : { images }), time: record.time };
}

function historyItem(record: SessionRecord, readSeqs: Set<number> | undefined): Item | undefined {
  const data = record.data;
  const time = record.time;
  switch (record.type) {
    case "message/user": {
      // Only a steering sentence becomes its own record row; the prompt is
      // represented by `message/user` too, and is handled in `step`.
      if (data.steer !== true) return undefined;
      const images = imageListOf(data.images);
      const text = typeof data.text === "string" ? data.text : "";
      if (text === "" && images === undefined) return undefined;
      return {
        kind: "user",
        seq: record.seq,
        text,
        steered: true,
        ...(readSeqs === undefined ? {} : { read: readSeqs.has(record.seq) }),
        time,
        ...(images === undefined ? {} : { images })
      };
    }
    case "message/context": {
      const name = typeof data.block === "string" ? data.block : "";
      const text = typeof data.text === "string" ? data.text : "";
      if (text === "") return undefined;
      const change = nameChangeOf(data.change);
      return {
        kind: "context",
        block: name,
        label: blockLabel(name),
        mode: data.mode === "update" || data.mode === "event" ? data.mode : "load",
        text,
        ...(change === undefined ? {} : { change }),
        time
      };
    }
    case "tool/call":
      return {
        kind: "tool",
        phase: "call",
        name: typeof data.name === "string" ? data.name : "tool",
        arguments: data.arguments ?? {},
        ...(typeof data.toolCallId === "string" ? { toolCallId: data.toolCallId } : {}),
        time
      };
    case "tool/result": {
      const image = imageOf(data.image);
      return {
        kind: "tool",
        phase: "result",
        name: typeof data.name === "string" ? data.name : "tool",
        ok: data.ok !== false,
        preview: typeof data.preview === "string" ? data.preview : "",
        ...(typeof data.toolCallId === "string" ? { toolCallId: data.toolCallId } : {}),
        ...(image === undefined ? {} : { image }),
        ...(typeof data.sourcePath === "string" ? { sourcePath: data.sourcePath } : {}),
        time
      };
    }
    case "turn/interrupt":
      return {
        kind: "turn",
        event: "interrupt",
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        time
      };
    case "turn/end":
      return {
        kind: "turn",
        event: "end",
        status: typeof data.status === "string" ? data.status : "done",
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        time
      };
    case "turn/abandon":
      return {
        kind: "turn",
        event: "abandon",
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        time
      };
    case "message/notice":
      return { kind: "notice", text: typeof data.text === "string" ? data.text : "", time };
    case "usage": {
      const number = (key: string): number | undefined =>
        typeof data[key] === "number" ? (data[key] as number) : undefined;
      return {
        kind: "usage",
        input: number("input"),
        output: number("output"),
        total: number("total"),
        cacheRead: number("cacheRead"),
        cacheWrite: number("cacheWrite"),
        uncached: number("uncached"),
        reasoning: number("reasoning"),
        ...(data.estimated === true ? { estimated: true } : {}),
        ...(typeof data.model === "string" ? { model: data.model } : {}),
        time
      };
    }
    default:
      return undefined;
  }
}

/** The provider ids of a `message/assistant`'s calls, in dispatch order. */
function batchIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id === "string" && id !== "") ids.push(id);
  }
  return ids;
}

function step(record: SessionRecord, state: FoldState, pre: Prepass): void {
  const { items, drafts, unnamed } = state;
  const { readSeqs, steers, finished } = pre;
  if (record.type === "turn/start") {
    items.push({ kind: "turn", event: "start", time: record.time });
    state.resumed = false;
    state.batch = [];
    state.lastAnswer = "";
    return;
  }
  if (record.type === "turn/resume") {
    items.push({ kind: "turn", event: "resume", time: record.time });
    state.resumed = true;
    return;
  }
  if (record.type === "turn/request") {
    const seqs = record.data.seqs;
    if (readSeqs !== undefined && Array.isArray(seqs)) {
      for (const seq of seqs) {
        if (typeof seq !== "number" || state.placedSteers.has(seq)) continue;
        const steer = steers.get(seq);
        if (steer === undefined || !readSeqs.has(seq)) continue;
        const item = userItem(steer, readSeqs);
        items.push(item);
        state.placedSteers.add(seq);
      }
    }
    return;
  }
  if (record.type === "message/user") {
    if (record.data.steer === true) {
      if (readSeqs !== undefined && readSeqs.has(record.seq)) return;
      const item = historyItem(record, readSeqs);
      if (item !== undefined) items.push(item);
      return;
    }
    items.push(userItem(record, readSeqs));
    state.lastAnswer = "";
    return;
  }
  if (record.type === "turn/user") {
    // Older logs carry the prompt twice (`message/user` and `turn/user`); the
    // message record owns the transcript row. Keep the answer-reset behaviour.
    state.lastAnswer = "";
    return;
  }
  if (record.type === "assistant/partial") {
    const key = typeof record.data.draftId === "string" ? record.data.draftId : "";
    if (key === "" || finished.has(key)) return;
    const text = typeof record.data.text === "string" ? record.data.text : "";
    const thinking = typeof record.data.thinking === "string" ? record.data.thinking : "";
    const held = drafts.get(key);
    if (held === undefined) {
      const next: Draft = {
        text: {
          kind: "assistant",
          text,
          time: record.time,
          draft: true,
          ...(state.resumed ? { resumed: true } : {})
        },
        placed: false
      };
      if (thinking !== "") {
        next.thinking = { kind: "thinking", text: thinking, time: record.time };
        items.push(next.thinking);
      }
      placeDraft(items, next);
      drafts.set(key, next);
      return;
    }
    held.text.text = `${held.text.text}${text}`;
    held.text.time = record.time;
    if (thinking !== "") {
      if (held.thinking === undefined) {
        held.thinking = { kind: "thinking", text: thinking, time: record.time };
        if (held.placed) items.splice(items.indexOf(held.text), 0, held.thinking);
        else items.push(held.thinking);
      } else {
        held.thinking.text = `${held.thinking.text}${thinking}`;
        held.thinking.time = record.time;
      }
    }
    placeDraft(items, held);
    return;
  }
  if (record.type === "message/assistant") {
    const reasoning = typeof record.data.reasoning === "string" ? record.data.reasoning : "";
    if (reasoning !== "") items.push({ kind: "thinking", text: reasoning, time: record.time });
    const text = typeof record.data.text === "string" ? record.data.text : "";
    if (text.trim() !== "") {
      items.push({ kind: "assistant", text, time: record.time });
      state.lastAnswer = text;
    }
    state.batch = batchIds(record.data.toolCalls);
    return;
  }
  if (record.type === "turn/assistant") {
    const text = typeof record.data.text === "string" ? record.data.text : "";
    if (text !== "" && text !== state.lastAnswer) {
      items.push({ kind: "assistant", text, time: record.time });
      state.lastAnswer = text;
    }
    return;
  }
  if (record.type === "message/tool") {
    const id = typeof record.data.toolCallId === "string" ? record.data.toolCallId : "";
    const name = typeof record.data.name === "string" ? record.data.name : "";
    if (id === "") return;
    const at = unnamed.findIndex((result) => result.name === name);
    const named = at === -1 ? unnamed.shift() : unnamed.splice(at, 1)[0];
    if (named !== undefined && named.toolCallId === undefined) named.toolCallId = id;
    return;
  }
  if (record.type === "tool/call") {
    const item = historyItem(record, readSeqs);
    if (item !== undefined && item.kind === "tool" && item.phase === "call") {
      const id = state.batch.shift();
      if (id !== undefined && item.toolCallId === undefined) item.toolCallId = id;
      items.push(item);
    }
    return;
  }
  if (record.type === "tool/result") {
    const item = historyItem(record, readSeqs);
    if (item !== undefined && item.kind === "tool" && item.phase === "result") {
      unnamed.push(item);
      items.push(item);
    }
    return;
  }
  if (record.type === "turn/end") {
    const item = historyItem(record, readSeqs);
    if (item !== undefined) items.push(item);
    drafts.clear();
    return;
  }
  const item = historyItem(record, readSeqs);
  if (item === undefined) return;
  items.push(item);
}

function fold(
  records: readonly SessionRecord[],
  from: number,
  state: FoldState,
  pre: Prepass,
  onRecord?: (index: number) => void
): void {
  for (let index = from; index < records.length; index += 1) {
    step(records[index]!, state, pre);
    onRecord?.(index);
  }
}

export function historyItems(records: readonly SessionRecord[]): Item[] {
  return [...headOf(records), ...historyDelta(records).items];
}

/**
 * Project the log, optionally reusing what the caller already has.
 *
 * A completed turn is the unit that never changes again: everything up to a
 * `turn/end` projects the same way no matter what lands later. That is the only
 * boundary offered, and only when nothing there is half-paired — a result still
 * waiting for its `message/tool`, or call ids waiting for their `tool/call` —
 * because those are the state a later record can still rewrite.
 */
export function historyDelta(records: readonly SessionRecord[], after?: number): HistoryDelta {
  const pre = prepassOf(records);
  const head = headOf(records);
  const cursor = cursorOf(records);
  const state = emptyState();
  const found: { boundary?: Boundary } = {};
  fold(records, 0, state, pre, (index) => {
    const record = records[index]!;
    if (after === undefined || after <= 0) return;
    if (record.type !== "turn/end" || record.seq > after) return;
    if (state.unnamed.length > 0 || state.batch.length > 0) return;
    found.boundary = {
      from: index + 1,
      items: state.items.length,
      tail: {
        items: [],
        drafts: new Map(),
        unnamed: [],
        batch: [],
        resumed: state.resumed,
        lastAnswer: state.lastAnswer,
        placedSteers: new Set(state.placedSteers)
      }
    };
    // The prefix is frozen from here: a finished turn's drafts cannot continue,
    // and dropping them keeps the rest of this pass equal to the tail fold.
    state.drafts.clear();
  });
  const boundary = found.boundary;
  if (boundary === undefined) return { head, prefix: 0, items: state.items, cursor };
  fold(records, boundary.from, boundary.tail, pre);
  return { head, prefix: boundary.items, items: boundary.tail.items, cursor };
}
