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

const BLOCK_LABELS: Record<string, string> = {
  cell_identity: "细胞身份",
  project_instructions: "项目约定",
  tool_catalog: "工具目录",
  job: "后台任务"
};

export function blockLabel(name: string): string {
  return BLOCK_LABELS[name] ?? name;
}

function changeOf(value: unknown): { added: string[]; removed: string[] } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { added?: unknown; removed?: unknown };
  const names = (entry: unknown): string[] =>
    Array.isArray(entry) ? entry.filter((name): name is string => typeof name === "string") : [];
  return { added: names(record.added), removed: names(record.removed) };
}

/** The seqs some request carried to the model, or undefined when the log has no `turn/request`. */
function readSeqsOf(records: SessionRecord[]): Set<number> | undefined {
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

type Draft = { text: Extract<Item, { kind: "assistant" }>; thinking?: Extract<Item, { kind: "thinking" }>; placed: boolean };

/** A draft becomes a bubble only once it has text: reasoning alone is a thinking row. */
function placeDraft(items: Item[], draft: Draft): void {
  if (draft.placed || draft.text.text === "") return;
  const after = draft.thinking === undefined ? -1 : items.indexOf(draft.thinking);
  if (after === -1) items.push(draft.text);
  else items.splice(after + 1, 0, draft.text);
  draft.placed = true;
}

export function historyItems(records: SessionRecord[]): Item[] {
  const items: Item[] = [];
  const prompt = records.filter((record) => record.type === "session/prompt").at(-1);
  const promptText = typeof prompt?.data.text === "string" ? prompt.data.text : "";
  if (promptText !== "") {
    items.push({
      kind: "context",
      block: "system_prompt",
      label: "系统提示词",
      title: "系统提示词",
      mode: "load",
      text: promptText,
      ...(prompt?.time === undefined ? {} : { time: prompt.time })
    });
  }

  const readSeqs = readSeqsOf(records);
  const steers = new Map<number, SessionRecord>();
  const finished = new Set<string>();
  for (const record of records) {
    if (record.type === "message/user" && record.data.steer === true) steers.set(record.seq, record);
    if (record.type === "message/assistant" && typeof record.data.draftId === "string") finished.add(record.data.draftId);
  }
  const drafts = new Map<string, Draft>();
  const placedSteers = new Set<number>();
  let resumed = false;
  let lastAssistant = "";

  const userItem = (record: SessionRecord): Item => {
    const data = record.data;
    const text = typeof data.text === "string" ? data.text : "";
    const images = imageListOf(data.images);
    const imageField = images === undefined ? {} : { images };
    if (data.steer === true) {
      return {
        kind: "user",
        text,
        steered: true,
        seq: record.seq,
        ...(readSeqs === undefined ? {} : { read: readSeqs.has(record.seq) }),
        ...imageField,
        time: record.time
      };
    }
    return { kind: "user", text, ...imageField, time: record.time };
  };

  for (const record of records) {
    const data = record.data;
    const time = record.time;
    switch (record.type) {
      case "turn/start":
        items.push({ kind: "turn", event: "start", time });
        lastAssistant = "";
        resumed = false;
        break;
      case "turn/resume":
        items.push({ kind: "turn", event: "resume", time });
        resumed = true;
        break;
      case "turn/request": {
        // A steering sentence is shown where a request first carried it.
        const seqs = data.seqs;
        if (readSeqs === undefined || !Array.isArray(seqs)) break;
        for (const seq of seqs) {
          if (typeof seq !== "number" || placedSteers.has(seq)) continue;
          const steer = steers.get(seq);
          if (steer === undefined || !readSeqs.has(seq)) continue;
          items.push(userItem(steer));
          placedSteers.add(seq);
        }
        break;
      }
      case "turn/end":
        items.push({
          kind: "turn",
          event: "end",
          status: typeof data.status === "string" ? data.status : "done",
          ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
          time
        });
        drafts.clear();
        break;
      case "turn/interrupt":
        items.push({
          kind: "turn",
          event: "interrupt",
          ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
          time
        });
        break;
      case "message/context": {
        const block = typeof data.block === "string" ? data.block : "";
        const mode = data.mode === "update" ? "update" : data.mode === "event" ? "event" : "load";
        const change = changeOf(data.change);
        items.push({
          kind: "context",
          block,
          label: blockLabel(block),
          mode,
          text: typeof data.text === "string" ? data.text : "",
          ...(change === undefined ? {} : { change }),
          time
        });
        break;
      }
      case "message/user": {
        if (data.steer === true) {
          // Carried sentences are already emitted at their request boundary.
          if (readSeqs !== undefined && readSeqs.has(record.seq)) break;
          const steer = userItem(record);
          items.push(steer);
          break;
        }
        items.push(userItem(record));
        lastAssistant = "";
        break;
      }
      case "assistant/partial": {
        const key = typeof data.draftId === "string" ? data.draftId : "";
        if (key === "" || finished.has(key)) break;
        const text = typeof data.text === "string" ? data.text : "";
        const thinking = typeof data.thinking === "string" ? data.thinking : "";
        const held = drafts.get(key);
        if (held === undefined) {
          const next: Draft = {
            text: { kind: "assistant", text, time, draft: true, ...(resumed ? { resumed: true } : {}) },
            placed: false
          };
          if (thinking !== "") {
            next.thinking = { kind: "thinking", text: thinking, time };
            items.push(next.thinking);
          }
          placeDraft(items, next);
          drafts.set(key, next);
          break;
        }
        held.text.text = `${held.text.text}${text}`;
        held.text.time = time;
        if (thinking !== "") {
          if (held.thinking === undefined) {
            held.thinking = { kind: "thinking", text: thinking, time };
            if (held.placed) items.splice(items.indexOf(held.text), 0, held.thinking);
            else items.push(held.thinking);
          } else {
            held.thinking.text = `${held.thinking.text}${thinking}`;
            held.thinking.time = time;
          }
        }
        placeDraft(items, held);
        break;
      }
      case "message/assistant": {
        const reasoning = typeof data.reasoning === "string" ? data.reasoning : "";
        if (reasoning !== "") items.push({ kind: "thinking", text: reasoning, time });
        const text = typeof data.text === "string" ? data.text : "";
        if (text.trim() !== "") {
          items.push({ kind: "assistant", text, time });
          lastAssistant = text;
        }
        break;
      }
      case "turn/assistant": {
        const text = typeof data.text === "string" ? data.text : "";
        if (text !== "" && text !== lastAssistant) {
          items.push({ kind: "assistant", text, time });
          lastAssistant = text;
        }
        break;
      }
      case "tool/call":
        items.push({
          kind: "tool",
          phase: "call",
          name: String(data.name ?? ""),
          arguments: data.arguments ?? {},
          ...(typeof data.toolCallId === "string" ? { toolCallId: data.toolCallId } : {}),
          time
        });
        break;
      case "tool/result": {
        const image = imageOf(data.image);
        items.push({
          kind: "tool",
          phase: "result",
          name: String(data.name ?? ""),
          ok: data.ok !== false,
          preview: String(data.preview ?? ""),
          ...(typeof data.toolCallId === "string" ? { toolCallId: data.toolCallId } : {}),
          ...(image === undefined ? {} : { image }),
          ...(typeof data.sourcePath === "string" ? { sourcePath: data.sourcePath } : {}),
          time
        });
        break;
      }
      case "usage":
        items.push({
          kind: "usage",
          time,
          ...(typeof data.input === "number" ? { input: data.input } : {}),
          ...(typeof data.output === "number" ? { output: data.output } : {}),
          ...(typeof data.total === "number" ? { total: data.total } : {}),
          ...(typeof data.cacheRead === "number" ? { cacheRead: data.cacheRead } : {}),
          ...(typeof data.reasoning === "number" ? { reasoning: data.reasoning } : {}),
          ...(typeof data.model === "string" ? { model: data.model } : {})
        });
        break;
      case "message/notice":
        items.push({ kind: "notice", text: String(data.text ?? ""), time });
        break;
      default:
        break;
    }
  }
  return items;
}
