/**
 * Session memory: `data/sessions/<id>/session.jsonl` in the cell's OPFS tree.
 * Records are append-only and plain text, the same format the Node host uses:
 * a header line `{type:"session", format, id, instanceId, createdAt}` and then
 * `{type, seq, time, data}` lines. `data/sessions/current` points at the open
 * session.
 */
import { Vfs } from "./vfs.js";

/** Same literal as `@softlet/session`'s SESSION_FORMAT: a new id only when the vocabulary breaks. */
export const SESSION_FORMAT = "01M9G0FKZQBHMSQ8QB0W9TFJ1C";

export type SessionRecord = {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
};

export type SessionSummary = {
  id: string;
  title: string;
  updatedAt: number;
  records: number;
};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID.test(id) && id !== "." && id !== "..";
}

function newSessionId(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `s-${stamp}-${hex}`;
}

/** Explicit title wins; otherwise "新会话". */
export function titleOf(records: SessionRecord[]): string {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    const title = record.type === "session/title" ? record.data.title : undefined;
    if (typeof title === "string" && title.trim() !== "") return title.trim();
  }
  return "新会话";
}

/** Take the title from the first user sentence: collapse whitespace, truncate by code point. */
export function sessionTitle(text: string, limit = 20): string {
  const collapsed = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (collapsed === "") return "";
  const points = Array.from(collapsed);
  return points.length <= limit ? collapsed : `${points.slice(0, limit).join("")}…`;
}

export class SessionStore {
  #vfs: Vfs;
  #instanceId: string;

  constructor(vfs: Vfs, instanceId: string) {
    this.#vfs = vfs;
    this.#instanceId = instanceId;
  }

  #file(id: string): string {
    if (!isSessionId(id)) throw new Error(`非法 session id：${String(id)}`);
    return `data/sessions/${id}/session.jsonl`;
  }

  async exists(id: string): Promise<boolean> {
    try {
      return await this.#vfs.exists(this.#file(id));
    } catch {
      return false;
    }
  }

  async current(): Promise<string | undefined> {
    let id: string;
    try {
      id = (await this.#vfs.readText("data/sessions/current")).trim();
    } catch {
      return undefined;
    }
    return isSessionId(id) && (await this.exists(id)) ? id : undefined;
  }

  async setCurrent(id: string): Promise<void> {
    if (!isSessionId(id) || !(await this.exists(id))) throw new Error(`会话不存在：${String(id)}`);
    await this.#vfs.writeText("data/sessions/current", `${id}\n`);
  }

  async create(): Promise<string> {
    let id = newSessionId();
    while (await this.exists(id)) id = newSessionId();
    const header = { type: "session", format: SESSION_FORMAT, id, instanceId: this.#instanceId, createdAt: Date.now() };
    await this.#vfs.writeText(this.#file(id), `${JSON.stringify(header)}\n`);
    await this.setCurrent(id);
    return id;
  }

  async list(): Promise<SessionSummary[]> {
    let entries: { name: string; kind: string }[] = [];
    try {
      entries = await this.#vfs.list("data/sessions");
    } catch {
      return [];
    }
    const list: SessionSummary[] = [];
    for (const entry of entries) {
      if (entry.kind !== "dir" || !isSessionId(entry.name)) continue;
      const records = await this.read(entry.name);
      const stat = await this.#vfs.stat(this.#file(entry.name)).catch(() => undefined);
      list.push({
        id: entry.name,
        title: titleOf(records),
        updatedAt: stat?.mtime ?? records.at(-1)?.time ?? 0,
        records: records.length
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }

  async read(id: string): Promise<SessionRecord[]> {
    let raw: string;
    try {
      raw = await this.#vfs.readText(this.#file(id));
    } catch {
      return [];
    }
    const records: SessionRecord[] = [];
    let first = true;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        first = false;
        continue;
      }
      if (first) {
        first = false;
        if (parsed.type === "session") continue;
      }
      if (
        typeof parsed.type === "string" &&
        typeof parsed.seq === "number" &&
        parsed.data !== null &&
        typeof parsed.data === "object" &&
        !Array.isArray(parsed.data)
      ) {
        records.push({
          type: parsed.type,
          seq: parsed.seq,
          time: typeof parsed.time === "number" ? parsed.time : 0,
          data: parsed.data as Record<string, unknown>
        });
      }
    }
    return records;
  }

  async #raw(id: string): Promise<string> {
    try {
      return await this.#vfs.readText(this.#file(id));
    } catch {
      return "";
    }
  }

  async append(id: string, type: string, data: Record<string, unknown> = {}): Promise<SessionRecord> {
    const records = await this.read(id);
    const last = records.length > 0 ? records[records.length - 1]!.seq : 0;
    const record: SessionRecord = { type, seq: last + 1, time: Date.now(), data };
    const raw = await this.#raw(id);
    const prefix = raw === "" || raw.endsWith("\n") ? raw : `${raw}\n`;
    await this.#vfs.writeText(this.#file(id), `${prefix}${JSON.stringify(record)}\n`);
    return record;
  }

  async rename(id: string, title: string): Promise<SessionRecord> {
    const value = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (value === "") throw new Error("标题不能为空");
    return this.append(id, "session/title", { title: value });
  }

  async delete(id: string): Promise<void> {
    try {
      await this.#vfs.remove(`data/sessions/${id}`);
    } catch {
      // already gone
    }
  }
}
