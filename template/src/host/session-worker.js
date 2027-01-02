/**
 * The session log's worker: every session file operation runs here, with the
 * host's `session-client.ts` as the RPC facade. Appends open a sync access
 * handle per operation, compare the size the caller scanned, write at the end
 * and close again; when a capability is missing the append falls back to the
 * old full-file rewrite.
 *
 * The file is self-contained because the host loads this source from the
 * cell's OPFS tree and starts it as a Blob module Worker. Classes and helpers
 * are exported so Node tests can drive the same code with an in-memory
 * filesystem (the browser registration at the bottom stays guarded).
 *
 * The header's `format` names the record vocabulary of a log. A build knows a
 * set of formats (see `SESSION_FORMATS`); a format it does not know is refused,
 * and a log that already holds a record type outside its own vocabulary is
 * readable but never appended to. The last few parsed sessions are cached by
 * file size and mtime, because the host reads the current session on every
 * request and projection.
 */

export const SESSION_FORMAT = "01M9G0FKZQBHMSQ8QB0W9TFJ1C";

/** The record types the current format allows. */
export const SESSION_FORMAT_RECORDS = [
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

/** Known format id → the record types that format allows. */
export const SESSION_FORMATS = {
  [SESSION_FORMAT]: SESSION_FORMAT_RECORDS
};

export function isKnownFormat(format, formats = SESSION_FORMATS) {
  return typeof format === "string" && Object.hasOwn(formats, format);
}

export function sessionVocabulary(format, formats = SESSION_FORMATS) {
  if (!isKnownFormat(format, formats)) return undefined;
  return new Set(formats[format] ?? []);
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const APPEND_ATTEMPTS = 10;
const HEADER_WINDOW = 64 * 1024;
const CACHE_LIMIT = 8;

export class SessionFormatMismatch extends Error {
  constructor(sessionId, found, expected = SESSION_FORMAT, known = Object.keys(SESSION_FORMATS)) {
    super(`session ${sessionId}: format "${found}" is not one of this build's formats (${known.join(", ")})`);
    this.name = "SessionFormatMismatch";
  }
}

export class SessionVocabularyError extends Error {
  constructor(sessionId, format, types, reason = "type") {
    super(
      reason === "type"
        ? `session ${sessionId}: record type "${types[0] ?? ""}" is not in format "${format}"'s vocabulary`
        : `session ${sessionId}: format "${format}" does not allow record type(s) ${types.map((type) => `"${type}"`).join(", ")} already in the log`
    );
    this.name = "SessionVocabularyError";
  }
}

export class SessionHeaderError extends Error {
  constructor(sessionId) {
    super(`session header unreadable: ${sessionId}`);
    this.name = "SessionHeaderError";
  }
}

export function isSessionId(id) {
  return typeof id === "string" && SESSION_ID.test(id) && id !== "." && id !== "..";
}

function newSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `s-${stamp}-${hex}`;
}

/** Explicit title wins; otherwise "新会话". Mirrors the host's SessionStore. */
export function titleOf(records) {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    const title = record.type === "session/title" ? record.data.title : undefined;
    if (typeof title === "string" && title.trim() !== "") return title.trim();
  }
  return "新会话";
}

function isValidRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.type === "string" &&
    typeof value.seq === "number" &&
    value.data !== null &&
    typeof value.data === "object" &&
    !Array.isArray(value.data)
  );
}

/** Parse session JSONL: skip the header, malformed lines and records without a shape. */
export function parseSessionRecords(raw) {
  const records = [];
  let first = true;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      first = false;
      continue;
    }
    if (first) {
      first = false;
      if (parsed && parsed.type === "session") continue;
    }
    if (isValidRecord(parsed)) {
      records.push({
        type: parsed.type,
        seq: parsed.seq,
        time: typeof parsed.time === "number" ? parsed.time : 0,
        data: parsed.data
      });
    }
  }
  return records;
}

/**
 * Read a log's first line: a header, a readable header of an unknown format,
 * or nothing usable. A missing `format` on a `version: 1` header is adopted
 * once as the first format; any other missing format is refused, not guessed.
 */
export function parseSessionHeader(raw) {
  const first = String(raw).split("\n")[0] ?? "";
  let parsed;
  try {
    parsed = JSON.parse(first);
  } catch {
    return { kind: "unreadable" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unreadable" };
  if (parsed.type !== "session" || typeof parsed.id !== "string" || typeof parsed.createdAt !== "number") {
    return { kind: "unreadable" };
  }
  const createdAt = parsed.createdAt;
  const format =
    typeof parsed.format === "string" && parsed.format !== ""
      ? parsed.format
      : parsed.version === 1
        ? SESSION_FORMAT
        : undefined;
  if (format === undefined) {
    return { kind: "format", found: parsed.version === undefined ? "unknown" : String(parsed.version), createdAt };
  }
  if (!isKnownFormat(format)) return { kind: "format", found: format, createdAt };
  return {
    kind: "ok",
    header: {
      type: "session",
      format,
      id: parsed.id,
      instanceId: typeof parsed.instanceId === "string" ? parsed.instanceId : "",
      createdAt
    }
  };
}

function violationsOf(records, format) {
  const vocabulary = sessionVocabulary(format);
  if (vocabulary === undefined) return [];
  return records
    .filter((record) => !vocabulary.has(record.type))
    .map((record) => ({ seq: record.seq, type: record.type }));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Another worker's open sync access handle can make a read fail briefly. */
function isTransientRead(error) {
  if (error === null || typeof error !== "object") return false;
  const name = String(error.name ?? "");
  if (
    name === "NotReadableError" ||
    name === "InvalidStateError" ||
    name === "NoModificationAllowedError" ||
    name === "BusyError"
  ) {
    return true;
  }
  return /could not be read|busy/i.test(String(error.message ?? ""));
}

function partsOf(path) {
  const out = [];
  for (const part of String(path).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
}

/** The browser's OPFS adapter; all path arguments are full OPFS paths. */
export class OpfsSessionFs {
  #rootPromise;

  #root() {
    this.#rootPromise ??= navigator.storage.getDirectory();
    return this.#rootPromise;
  }

  async #directory(parts, create = false) {
    let dir = await this.#root();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return dir;
  }

  async #fileHandle(path, create = false) {
    const parts = partsOf(path);
    const name = parts.pop();
    if (name === undefined || name === "") throw new Error(`路径不完整：${path}`);
    const dir = await this.#directory(parts, create);
    return dir.getFileHandle(name, { create });
  }

  async snapshot(path) {
    try {
      const handle = await this.#fileHandle(path);
      const file = await handle.getFile();
      return {
        size: file.size,
        lastModified: file.lastModified,
        slice: (start, end) => file.slice(start, end).text()
      };
    } catch (error) {
      if (error && (error.name === "NotFoundError" || error.name === "TypeMismatchError")) return undefined;
      throw error;
    }
  }

  async writeText(path, text) {
    const parts = partsOf(path);
    const name = parts.pop();
    if (name === undefined || name === "") throw new Error(`路径不完整：${path}`);
    const dir = await this.#directory(parts, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(text);
    } finally {
      await writable.close();
    }
  }

  async listDir(path) {
    try {
      const dir = await this.#directory(partsOf(path));
      const entries = [];
      for await (const [name, handle] of dir.entries()) {
        entries.push({ name, kind: handle.kind === "directory" ? "dir" : "file" });
      }
      return entries;
    } catch {
      return [];
    }
  }

  async removeDir(path) {
    try {
      const parts = partsOf(path);
      const name = parts.pop();
      if (name === undefined) return;
      const dir = await this.#directory(parts);
      await dir.removeEntry(name, { recursive: true });
    } catch {
      // already gone
    }
  }

  async append(path, text, expectedSize) {
    let handle;
    try {
      const file = await this.#fileHandle(path);
      if (typeof file.createSyncAccessHandle !== "function") return { ok: false, code: "unsupported" };
      handle = await file.createSyncAccessHandle();
    } catch (error) {
      if (error && error.name === "NoModificationAllowedError") return { ok: false, code: "busy" };
      return { ok: false, code: "error", error };
    }
    try {
      if (handle.getSize() !== expectedSize) return { ok: false, code: "conflict" };
      const bytes = new TextEncoder().encode(text);
      let offset = expectedSize;
      let remaining = bytes;
      while (remaining.length > 0) {
        const written = handle.write(remaining, { at: offset });
        if (typeof written !== "number" || written <= 0) throw new Error("会话追加写入失败");
        offset += written;
        remaining = remaining.subarray(written);
      }
      handle.flush();
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "error", error };
    } finally {
      try {
        handle.close();
      } catch {
        // the append already settled
      }
    }
  }
}

/** The store that runs inside the worker (and in Node tests with a fake adapter). */
export class WorkerSessionStore {
  #cellId;
  #fs;
  #chains = new Map();
  #cache = new Map();

  constructor(cellId, fileSystem) {
    this.#cellId = cellId;
    this.#fs = fileSystem ?? new OpfsSessionFs();
  }

  #base() {
    return `cells/${this.#cellId}/data/sessions`;
  }

  #pointer() {
    return `${this.#base()}/current`;
  }

  #dir(id) {
    if (!isSessionId(id)) throw new Error(`非法 session id：${String(id)}`);
    return `${this.#base()}/${id}`;
  }

  #enqueue(id, task) {
    const previous = this.#chains.get(id) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const guard = run.catch(() => undefined);
    this.#chains.set(id, guard);
    void guard.finally(() => {
      if (this.#chains.get(id) === guard) this.#chains.delete(id);
    });
    return run;
  }

  #remember(id, loaded) {
    this.#cache.delete(id);
    this.#cache.set(id, loaded);
    while (this.#cache.size > CACHE_LIMIT) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  #fresh(id, located) {
    const cached = this.#cache.get(id);
    if (cached === undefined) return undefined;
    if (cached.path !== located.path) return undefined;
    if (cached.size !== located.snap.size) return undefined;
    if (cached.lastModified !== located.snap.lastModified) return undefined;
    this.#cache.delete(id);
    this.#cache.set(id, cached);
    return cached;
  }

  async #retry(task) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await task();
      } catch (error) {
        if (!isTransientRead(error) || attempt >= 10) throw error;
        await delay(Math.min(40, 5 * (attempt + 1)));
      }
    }
  }

  async #snap(path) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#fs.snapshot(path);
      } catch (error) {
        if (!isTransientRead(error) || attempt >= 5) throw error;
        await delay(Math.min(40, 5 * (attempt + 1)));
      }
    }
  }

  async #slice(snap, start, end) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await snap.slice(start, end);
      } catch (error) {
        if (!isTransientRead(error) || attempt >= 5) throw error;
        await delay(Math.min(40, 5 * (attempt + 1)));
      }
    }
  }

  /** The existing log for a session: the plain name, else the pre-format-name. */
  async #locate(id) {
    const dir = this.#dir(id);
    const canonical = `${dir}/session.jsonl`;
    let snap = await this.#snap(canonical);
    if (snap !== undefined) return { path: canonical, snap };
    const legacy = `${dir}/session.v1.jsonl`;
    snap = await this.#snap(legacy);
    if (snap !== undefined) return { path: legacy, snap };
    return { path: canonical, snap: undefined };
  }

  async #headerOf(located) {
    const snap = located.snap;
    const text = await this.#slice(snap, 0, Math.min(snap.size, HEADER_WINDOW));
    return parseSessionHeader(text);
  }

  #unreadable(located, headerRead) {
    return {
      path: located.path,
      size: located.snap.size,
      lastModified: located.snap.lastModified,
      headerRead,
      state: headerRead.kind === "unreadable" ? "unreadable-header" : "unreadable-format",
      format: headerRead.kind === "format" ? headerRead.found : undefined,
      createdAt: headerRead.kind === "format" ? headerRead.createdAt : undefined,
      updatedAt: located.snap.lastModified,
      records: [],
      violations: [],
      endsWithNewline: true
    };
  }

  /** Parse (or reuse) one session's log. The cache is keyed by path, size and mtime. */
  async #load(id, useCache = true) {
    const located = await this.#locate(id);
    if (located.snap === undefined) return undefined;
    if (useCache) {
      const cached = this.#fresh(id, located);
      if (cached !== undefined) return cached;
    }
    const headerRead = await this.#headerOf(located);
    let loaded;
    if (headerRead.kind !== "ok") {
      loaded = this.#unreadable(located, headerRead);
    } else if (headerRead.header.id !== id) {
      loaded = this.#unreadable(located, { kind: "unreadable" });
    } else {
      const raw = await this.#slice(located.snap, 0, located.snap.size);
      const records = parseSessionRecords(raw);
      const violations = violationsOf(records, headerRead.header.format);
      loaded = {
        path: located.path,
        size: located.snap.size,
        lastModified: located.snap.lastModified,
        headerRead,
        header: headerRead.header,
        format: headerRead.header.format,
        state: violations.length === 0 ? "ok" : "invalid-records",
        createdAt: headerRead.header.createdAt,
        updatedAt: located.snap.lastModified ?? records.at(-1)?.time ?? headerRead.header.createdAt,
        title: titleOf(records),
        records,
        violations,
        endsWithNewline: raw === "" || raw.endsWith("\n")
      };
    }
    if (useCache) this.#remember(id, loaded);
    return loaded;
  }

  #summary(id, loaded) {
    if (loaded.state === "unreadable-header" || loaded.state === "unreadable-format") {
      return {
        id,
        state: loaded.state,
        ...(loaded.format === undefined ? {} : { format: loaded.format }),
        ...(loaded.createdAt === undefined ? {} : { createdAt: loaded.createdAt }),
        ...(loaded.updatedAt === undefined ? {} : { updatedAt: loaded.updatedAt })
      };
    }
    const unknownTypes = [...new Set(loaded.violations.map((entry) => entry.type))];
    return {
      id,
      state: loaded.state,
      format: loaded.format,
      createdAt: loaded.createdAt,
      updatedAt: loaded.updatedAt,
      title: loaded.title,
      records: loaded.records.length,
      ...(unknownTypes.length === 0 ? {} : { unknownTypes })
    };
  }

  async current() {
    return await this.#retry(async () => {
      const snap = await this.#snap(this.#pointer());
      if (snap === undefined) return undefined;
      const id = (await this.#slice(snap, 0, snap.size)).trim();
      if (!isSessionId(id)) return undefined;
      return (await this.exists(id)) ? id : undefined;
    });
  }

  async setCurrent(id) {
    const loaded = await this.#retry(() => this.#load(id));
    if (loaded === undefined) throw new Error(`会话不存在：${String(id)}`);
    if (loaded.state === "unreadable-header") throw new SessionHeaderError(id);
    if (loaded.state === "unreadable-format") throw new SessionFormatMismatch(id, loaded.format ?? "unknown");
    await this.#fs.writeText(this.#pointer(), `${id}\n`);
  }

  async exists(id) {
    return await this.#retry(async () => (await this.#locate(id)).snap !== undefined);
  }

  async create() {
    let id = newSessionId();
    while (await this.exists(id)) id = newSessionId();
    const header = { type: "session", format: SESSION_FORMAT, id, instanceId: this.#cellId, createdAt: Date.now() };
    await this.#fs.writeText(`${this.#dir(id)}/session.jsonl`, `${JSON.stringify(header)}\n`);
    await this.setCurrent(id);
    return id;
  }

  async inspect(id) {
    return await this.#retry(async () => {
      const loaded = await this.#load(id);
      if (loaded === undefined) throw new Error(`会话不存在：${String(id)}`);
      return this.#summary(id, loaded);
    });
  }

  async list() {
    const entries = await this.#fs.listDir(this.#base());
    const list = [];
    for (const entry of entries) {
      if (entry.kind !== "dir" || !isSessionId(entry.name)) continue;
      const loaded = await this.#retry(() => this.#load(entry.name, false));
      if (loaded === undefined) {
        list.push({ id: entry.name, state: "unreadable-header" });
        continue;
      }
      list.push(this.#summary(entry.name, loaded));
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

  async read(id) {
    return await this.#retry(async () => {
      const loaded = await this.#load(id);
      if (loaded === undefined) return [];
      if (loaded.state === "unreadable-header") throw new SessionHeaderError(id);
      if (loaded.state === "unreadable-format") throw new SessionFormatMismatch(id, loaded.format ?? "unknown");
      return [...loaded.records];
    });
  }

  async append(id, type, data = {}) {
    this.#dir(id);
    return this.#enqueue(id, () => this.#append(id, type, data));
  }

  #checkWritable(id, loaded, type) {
    if (loaded.state === "unreadable-header") throw new SessionHeaderError(id);
    if (loaded.state === "unreadable-format") throw new SessionFormatMismatch(id, loaded.format ?? "unknown");
    const vocabulary = sessionVocabulary(loaded.format);
    if (vocabulary === undefined) throw new SessionFormatMismatch(id, loaded.format ?? "unknown");
    if (!vocabulary.has(type)) throw new SessionVocabularyError(id, loaded.format, [type]);
    if (loaded.violations.length > 0) {
      const types = [...new Set(loaded.violations.map((entry) => entry.type))];
      throw new SessionVocabularyError(id, loaded.format, types, "log");
    }
  }

  async #append(id, type, data) {
    for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
      const loaded = await this.#retry(() => this.#load(id));
      if (loaded === undefined) throw new Error(`会话不存在：${String(id)}`);
      this.#checkWritable(id, loaded, type);
      const record = { type, seq: (loaded.records.at(-1)?.seq ?? 0) + 1, time: Date.now(), data };
      const prefix = loaded.endsWithNewline ? "" : "\n";
      const line = `${prefix}${JSON.stringify(record)}\n`;
      const result = await this.#fs.append(loaded.path, line, loaded.size);
      if (result && result.ok === true) {
        let after;
        try {
          after = await this.#snap(loaded.path);
        } catch {
          after = undefined;
        }
        this.#remember(id, {
          ...loaded,
          size: after?.size ?? loaded.size + new TextEncoder().encode(line).length,
          lastModified: after?.lastModified ?? loaded.lastModified,
          records: [...loaded.records, record],
          updatedAt: after?.lastModified ?? record.time,
          endsWithNewline: true
        });
        return record;
      }
      if (result && result.code === "unsupported") {
        try {
          return await this.#appendRewrite(id, loaded, type, data);
        } catch (error) {
          if (isTransientRead(error) && attempt < APPEND_ATTEMPTS - 1) {
            await delay(Math.min(40, 5 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
      if (
        result &&
        (result.code === "conflict" ||
          result.code === "busy" ||
          (result.code === "error" && isTransientRead(result.error)))
      ) {
        await delay(Math.min(40, 5 * (attempt + 1)));
        continue;
      }
      const cause = result && result.error;
      throw cause instanceof Error ? cause : new Error(`追加会话记录失败：${String(id)}`);
    }
    throw new Error(`追加会话记录失败：多次冲突或文件被占用（${String(id)}）`);
  }

  async #appendRewrite(id, loaded, type, data) {
    this.#checkWritable(id, loaded, type);
    const snap = await this.#snap(loaded.path);
    if (snap === undefined) throw new Error("会话文件不存在");
    const raw = await this.#slice(snap, 0, snap.size);
    const record = { type, seq: (loaded.records.at(-1)?.seq ?? 0) + 1, time: Date.now(), data };
    const prefix = raw === "" || raw.endsWith("\n") ? raw : `${raw}\n`;
    await this.#fs.writeText(loaded.path, `${prefix}${JSON.stringify(record)}\n`);
    let after;
    try {
      after = await this.#snap(loaded.path);
    } catch {
      after = undefined;
    }
    this.#remember(id, {
      ...loaded,
      size: after?.size ?? snap.size,
      lastModified: after?.lastModified ?? snap.lastModified,
      records: [...loaded.records, record],
      updatedAt: after?.lastModified ?? record.time,
      endsWithNewline: true
    });
    return record;
  }

  async rename(id, title) {
    const value = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (value === "") throw new Error("标题不能为空");
    return this.append(id, "session/title", { title: value });
  }

  async delete(id) {
    this.#dir(id);
    this.#cache.delete(id);
    await this.#fs.removeDir(`${this.#base()}/${id}`);
  }
}

const METHOD_NAMES = new Set(["current", "setCurrent", "create", "list", "read", "append", "rename", "delete", "inspect"]);
const stores = new Map();

function storeFor(cellId) {
  let store = stores.get(cellId);
  if (store === undefined) {
    store = new WorkerSessionStore(cellId);
    stores.set(cellId, store);
  }
  return store;
}

async function handleMessage(message) {
  if (!message || typeof message.id !== "number") return;
  try {
    if (message.method === "ping") {
      self.postMessage({ id: message.id, ok: true, value: "pong" });
      return;
    }
    if (typeof message.cellId !== "string" || message.cellId === "") throw new Error("缺少 cellId");
    const method = String(message.method);
    if (!METHOD_NAMES.has(method)) throw new Error(`未知会话方法：${method}`);
    const args = Array.isArray(message.args) ? message.args : [];
    const value = await storeFor(message.cellId)[method](...args);
    self.postMessage({ id: message.id, ok: true, value });
  } catch (error) {
    self.postMessage({
      id: message.id,
      ok: false,
      error: {
        name: error && error.name ? error.name : "Error",
        message: error && error.message ? error.message : String(error)
      }
    });
  }
}

const isWorkerScope =
  typeof self !== "undefined" &&
  typeof self.postMessage === "function" &&
  typeof navigator !== "undefined" &&
  navigator.storage !== undefined &&
  typeof navigator.storage.getDirectory === "function";

if (isWorkerScope) {
  self.onmessage = (event) => {
    void handleMessage(event.data);
  };
}
