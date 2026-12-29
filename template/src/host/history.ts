/**
 * Session records → the shell's `Item[]`. A simplified projection of the Node
 * host's history: it keeps the shapes the shell renders (user, assistant,
 * thinking, tool call/result, context blocks, usage, notices and turn
 * lifecycle) and drops draft reuse, which only matters for a page that reloads
 * mid-turn.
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
  let lastAssistant = "";
  for (const record of records) {
    const data = record.data;
    const time = record.time;
    switch (record.type) {
      case "turn/start":
        items.push({ kind: "turn", event: "start", time });
        lastAssistant = "";
        break;
      case "turn/resume":
        items.push({ kind: "turn", event: "resume", time });
        break;
      case "turn/end":
        items.push({
          kind: "turn",
          event: "end",
          status: typeof data.status === "string" ? data.status : "done",
          ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
          time
        });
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
        const text = typeof data.text === "string" ? data.text : "";
        const images = imageListOf(data.images);
        const imageField = images === undefined ? {} : { images };
        if (data.steer === true) items.push({ kind: "user", text, steered: true, seq: record.seq, time, ...imageField });
        else items.push({ kind: "user", text, time, ...imageField });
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
