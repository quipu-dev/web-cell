/**
 * Session memory: `data/sessions/<id>/session.jsonl` in the cell's OPFS tree.
 * Records are append-only and plain text, the same format the Node host uses:
 * a header line `{type:"session", format, id, instanceId, createdAt}` and then
 * `{type, seq, time, data}` lines. `data/sessions/current` points at the open
 * session.
 *
 * The header's `format` is the identity of the record vocabulary a log holds.
 * A build knows a set of formats, each with its own fixed set of record types;
 * new sessions use the current format, known older formats stay readable and
 * writable in their own vocabulary, and a format this build does not know is
 * refused instead of guessed at. This version of the cell only knows one format
 * (the same id the Node host writes); mixing a type outside that vocabulary
 * into the log makes it readable but not writable.
 */
import { Vfs } from "./vfs.js";

/** Same literal as `@softlet/session`'s SESSION_FORMAT: a new id only when the vocabulary breaks. */
export const SESSION_FORMAT = "01M9G0FKZQBHMSQ8QB0W9TFJ1C";

/** The record types the current format allows. */
export const SESSION_FORMAT_RECORDS: readonly string[] = [
  "session/prompt",
  "session/title",
  "message/user",
  "message/assistant",
  "message/tool",
  "message/notice",
  "message/context",
  "turn/start",
  "turn/user",
  "turn/assistant",
  "turn/end",
  "turn/resume",
  "turn/interrupt",
  "turn/request",
  "turn/abandon",
  "tool/call",
  "tool/result",
  "assistant/partial",
  "reasoning/dropped",
  "usage",
  "transaction/reject"
];

export type SessionFormats = Readonly<Record<string, readonly string[]>>;

/** Known format id → the record types that format allows; the single source of truth. */
export const SESSION_FORMATS: SessionFormats = {
  [SESSION_FORMAT]: SESSION_FORMAT_RECORDS
};

export function isKnownFormat(format: string, formats: SessionFormats = SESSION_FORMATS): boolean {
  return Object.hasOwn(formats, format);
}

/** The record types a format allows, or undefined for a format this table does not know. */
export function sessionVocabulary(format: string, formats: SessionFormats = SESSION_FORMATS): ReadonlySet<string> | undefined {
  if (!Object.hasOwn(formats, format)) return undefined;
  return new Set(formats[format] ?? []);
}

export type SessionHeader = {
  type: "session";
  format: string;
  id: string;
  instanceId: string;
  createdAt: number;
};

export type SessionRecord = {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
};

/**
 * What a session's header and log say about whether this build can open it.
 * `invalid-records` is a known format whose log holds a type that format does
 * not allow: readable and exportable, never appended to.
 */
export type SessionState = "ok" | "unreadable-format" | "unreadable-header" | "invalid-records";

export type SessionSummary = {
  id: string;
  state: SessionState;
  /** Present when the header was readable, whatever the format says. */
  format?: string;
  createdAt?: number;
  updatedAt?: number;
  title?: string;
  records?: number;
  /** Record types outside the session format's vocabulary; present for `invalid-records`. */
  unknownTypes?: string[];
};

/** The session is intact but written in a format this build does not read. */
export class SessionFormatMismatch extends Error {
  constructor(
    readonly sessionId: string,
    readonly found: string,
    readonly expected: string = SESSION_FORMAT,
    readonly known: readonly string[] = Object.keys(SESSION_FORMATS)
  ) {
    super(`session ${sessionId}: format "${found}" is not one of this build's formats (${known.join(", ")})`);
    this.name = "SessionFormatMismatch";
  }
}

/** A record type that the session's own format does not allow. */
export class SessionVocabularyError extends Error {
  constructor(
    readonly sessionId: string,
    readonly format: string,
    readonly types: readonly string[],
    readonly reason: "type" | "log" = "type"
  ) {
    super(
      reason === "type"
        ? `session ${sessionId}: record type "${types[0] ?? ""}" is not in format "${format}"'s vocabulary`
        : `session ${sessionId}: format "${format}" does not allow record type(s) ${types.map((type) => `"${type}"`).join(", ")} already in the log`
    );
    this.name = "SessionVocabularyError";
  }
}

/** The file's header is not a session header this build can interpret. */
export class SessionHeaderError extends Error {
  constructor(readonly sessionId: string) {
    super(`session header unreadable: ${sessionId}`);
    this.name = "SessionHeaderError";
  }
}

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

export type HeaderRead =
  | { kind: "ok"; header: SessionHeader }
  | { kind: "unreadable" }
  | { kind: "format"; found: string; createdAt?: number };

/** Read the first line of a log: a header, a readable header of an unknown format, or nothing usable. */
export function parseSessionHeader(raw: string): HeaderRead {
  const first = raw.split("\n")[0] ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    return { kind: "unreadable" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unreadable" };
  const header = parsed as Record<string, unknown>;
  if (header.type !== "session" || typeof header.id !== "string" || typeof header.createdAt !== "number") {
    return { kind: "unreadable" };
  }
  const createdAt = header.createdAt;
  const format =
    typeof header.format === "string" && header.format !== ""
      ? header.format
      : header.version === 1
        ? SESSION_FORMAT
        : undefined;
  if (format === undefined) {
    return { kind: "format", found: header.version === undefined ? "unknown" : String(header.version), createdAt };
  }
  if (!isKnownFormat(format)) return { kind: "format", found: format, createdAt };
  return {
    kind: "ok",
    header: {
      type: "session",
      format,
      id: header.id,
      instanceId: typeof header.instanceId === "string" ? header.instanceId : "",
      createdAt
    }
  };
}

/** Parse session JSONL: skip the header, malformed lines and records without a shape. */
export function parseSessionRecords(raw: string): SessionRecord[] {
  const records: SessionRecord[] = [];
  let first = true;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        first = false;
        continue;
      }
      parsed = value as Record<string, unknown>;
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

type LoadedSession = {
  path: string;
  raw: string;
  mtime?: number;
};

type OpenSession = {
  loaded: LoadedSession;
  header: SessionHeader;
  records: SessionRecord[];
  violations: Array<{ seq: number; type: string }>;
};

function violationsOf(records: SessionRecord[], format: string): Array<{ seq: number; type: string }> {
  const vocabulary = sessionVocabulary(format);
  if (vocabulary === undefined) return [];
  return records
    .filter((record) => !vocabulary.has(record.type))
    .map((record) => ({ seq: record.seq, type: record.type }));
}

export class SessionStore {
  #vfs: Vfs;
  #instanceId: string;

  constructor(vfs: Vfs, instanceId: string) {
    this.#vfs = vfs;
    this.#instanceId = instanceId;
  }

  #dir(id: string): string {
    if (!isSessionId(id)) throw new Error(`非法 session id：${String(id)}`);
    return `data/sessions/${id}`;
  }

  /** The existing log for a session: the plain name, else the pre-format-name. */
  async #path(id: string): Promise<string> {
    const dir = this.#dir(id);
    if (await this.#vfs.exists(`${dir}/session.jsonl`)) return `${dir}/session.jsonl`;
    if (await this.#vfs.exists(`${dir}/session.v1.jsonl`)) return `${dir}/session.v1.jsonl`;
    return `${dir}/session.jsonl`;
  }

  async #read(id: string): Promise<LoadedSession | undefined> {
    const path = await this.#path(id);
    let raw: string;
    try {
      raw = await this.#vfs.readText(path);
    } catch {
      return undefined;
    }
    const stat = await this.#vfs.stat(path).catch(() => undefined);
    return { path, raw, ...(stat?.mtime === undefined ? {} : { mtime: stat.mtime }) };
  }

  /** Open a log in a format this build knows. Throws on an unknown format or unreadable header. */
  async #open(id: string): Promise<OpenSession> {
    const loaded = await this.#read(id);
    if (loaded === undefined) throw new Error(`会话不存在：${id}`);
    const read = parseSessionHeader(loaded.raw);
    if (read.kind === "unreadable") throw new SessionHeaderError(id);
    if (read.kind === "format") throw new SessionFormatMismatch(id, read.found);
    if (read.header.id !== id) throw new SessionHeaderError(id);
    const records = parseSessionRecords(loaded.raw);
    return { loaded, header: read.header, records, violations: violationsOf(records, read.header.format) };
  }

  #summary(id: string, read: { loaded: LoadedSession; open?: OpenSession }): SessionSummary {
    const loaded = read.loaded;
    const headerRead = parseSessionHeader(loaded.raw);
    if (headerRead.kind === "unreadable") {
      return { id, state: "unreadable-header", ...(loaded.mtime === undefined ? {} : { updatedAt: loaded.mtime }) };
    }
    if (headerRead.kind === "format") {
      return {
        id,
        state: "unreadable-format",
        format: headerRead.found,
        ...(headerRead.createdAt === undefined ? {} : { createdAt: headerRead.createdAt }),
        ...(loaded.mtime === undefined ? {} : { updatedAt: loaded.mtime })
      };
    }
    if (headerRead.header.id !== id) {
      return { id, state: "unreadable-header", ...(loaded.mtime === undefined ? {} : { updatedAt: loaded.mtime }) };
    }
    const records = read.open?.records ?? parseSessionRecords(loaded.raw);
    const violations = read.open?.violations ?? violationsOf(records, headerRead.header.format);
    const createdAt = headerRead.header.createdAt;
    return {
      id,
      state: violations.length === 0 ? "ok" : "invalid-records",
      format: headerRead.header.format,
      createdAt,
      updatedAt: loaded.mtime ?? records.at(-1)?.time ?? createdAt,
      title: titleOf(records),
      records: records.length,
      ...(violations.length === 0
        ? {}
        : { unknownTypes: [...new Set(violations.map((entry) => entry.type))] })
    };
  }

  async inspect(id: string): Promise<SessionSummary> {
    const loaded = await this.#read(id);
    if (loaded === undefined) throw new Error(`会话不存在：${id}`);
    const headerRead = parseSessionHeader(loaded.raw);
    if (headerRead.kind !== "ok" || headerRead.header.id !== id) return this.#summary(id, { loaded });
    const records = parseSessionRecords(loaded.raw);
    return this.#summary(id, {
      loaded,
      open: {
        loaded,
        header: headerRead.header,
        records,
        violations: violationsOf(records, headerRead.header.format)
      }
    });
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
    await this.#open(id);
    await this.#vfs.writeText("data/sessions/current", `${id}\n`);
  }

  async create(): Promise<string> {
    let id = newSessionId();
    while (await this.exists(id)) id = newSessionId();
    const header = { type: "session", format: SESSION_FORMAT, id, instanceId: this.#instanceId, createdAt: Date.now() };
    await this.#vfs.writeText(`${this.#dir(id)}/session.jsonl`, `${JSON.stringify(header)}\n`);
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
      try {
        list.push(await this.inspect(entry.name));
      } catch {
        list.push({ id: entry.name, state: "unreadable-header" });
      }
    }
    list.sort((left, right) => {
      const leftTime = left.updatedAt ?? Number.NEGATIVE_INFINITY;
      const rightTime = right.updatedAt ?? Number.NEGATIVE_INFINITY;
      if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
      const leftCreated = left.createdAt ?? Number.NEGATIVE_INFINITY;
      const rightCreated = right.createdAt ?? Number.NEGATIVE_INFINITY;
      if (leftCreated !== rightCreated) return rightCreated > leftCreated ? 1 : -1;
      if (left.id === right.id) return 0;
      return right.id > left.id ? 1 : -1;
    });
    return list;
  }

  async read(id: string): Promise<SessionRecord[]> {
    const loaded = await this.#read(id);
    if (loaded === undefined) return [];
    const read = parseSessionHeader(loaded.raw);
    if (read.kind === "unreadable") throw new SessionHeaderError(id);
    if (read.kind === "format") throw new SessionFormatMismatch(id, read.found);
    if (read.header.id !== id) throw new SessionHeaderError(id);
    return parseSessionRecords(loaded.raw);
  }

  async append(id: string, type: string, data: Record<string, unknown> = {}): Promise<SessionRecord> {
    const loaded = await this.#read(id);
    if (loaded === undefined) throw new Error(`会话不存在：${String(id)}`);
    const read = parseSessionHeader(loaded.raw);
    if (read.kind === "unreadable") throw new SessionHeaderError(id);
    if (read.kind === "format") throw new SessionFormatMismatch(id, read.found);
    if (read.header.id !== id) throw new SessionHeaderError(id);
    const vocabulary = sessionVocabulary(read.header.format) ?? new Set<string>();
    if (!vocabulary.has(type)) throw new SessionVocabularyError(id, read.header.format, [type]);
    const records = parseSessionRecords(loaded.raw);
    const foreign = violationsOf(records, read.header.format);
    if (foreign.length > 0) {
      throw new SessionVocabularyError(id, read.header.format, [...new Set(foreign.map((entry) => entry.type))], "log");
    }
    const last = records.at(-1)?.seq ?? 0;
    const record: SessionRecord = { type, seq: last + 1, time: Date.now(), data };
    const prefix = loaded.raw === "" || loaded.raw.endsWith("\n") ? loaded.raw : `${loaded.raw}\n`;
    await this.#vfs.writeText(loaded.path, `${prefix}${JSON.stringify(record)}\n`);
    return record;
  }

  async rename(id: string, title: string): Promise<SessionRecord> {
    const value = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (value === "") throw new Error("标题不能为空");
    return this.append(id, "session/title", { title: value });
  }

  async exists(id: string): Promise<boolean> {
    const dir = `data/sessions/${id}`;
    if (!isSessionId(id)) return false;
    return (await this.#vfs.exists(`${dir}/session.jsonl`)) || (await this.#vfs.exists(`${dir}/session.v1.jsonl`));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.#vfs.remove(this.#dir(id));
    } catch {
      // already gone
    }
  }
}
