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
 */

export const SESSION_FORMAT = "01M9G0FKZQBHMSQ8QB0W9TFJ1C";
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TAIL_WINDOW = 64 * 1024;
const APPEND_ATTEMPTS = 10;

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

/** Explicit title wins; otherwise "新会话". Mirrors the host's old SessionStore. */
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    } catch {
      return undefined;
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

  #file(id) {
    return `${this.#dir(id)}/session.jsonl`;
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

  async current() {
    const snap = await this.#fs.snapshot(this.#pointer());
    if (snap === undefined) return undefined;
    const id = (await snap.slice(0, snap.size)).trim();
    if (!isSessionId(id)) return undefined;
    return (await this.#fs.snapshot(this.#file(id))) === undefined ? undefined : id;
  }

  async setCurrent(id) {
    const file = this.#file(id);
    if ((await this.#fs.snapshot(file)) === undefined) throw new Error(`会话不存在：${String(id)}`);
    await this.#fs.writeText(this.#pointer(), `${id}\n`);
  }

  async exists(id) {
    return (await this.#fs.snapshot(this.#file(id))) !== undefined;
  }

  async create() {
    let id = newSessionId();
    while (await this.exists(id)) id = newSessionId();
    const header = { type: "session", format: SESSION_FORMAT, id, instanceId: this.#cellId, createdAt: Date.now() };
    await this.#fs.writeText(this.#file(id), `${JSON.stringify(header)}\n`);
    await this.setCurrent(id);
    return id;
  }

  async list() {
    const entries = await this.#fs.listDir(this.#base());
    const list = [];
    for (const entry of entries) {
      if (entry.kind !== "dir" || !isSessionId(entry.name)) continue;
      const records = await this.read(entry.name);
      const snap = await this.#fs.snapshot(this.#file(entry.name));
      list.push({
        id: entry.name,
        title: titleOf(records),
        updatedAt: snap?.lastModified ?? records.at(-1)?.time ?? 0,
        records: records.length
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }

  async read(id) {
    const snap = await this.#fs.snapshot(this.#file(id));
    if (snap === undefined) return [];
    return parseSessionRecords(await snap.slice(0, snap.size));
  }

  async append(id, type, data = {}) {
    this.#file(id);
    return this.#enqueue(id, () => this.#append(id, type, data));
  }

  async #append(id, type, data) {
    const file = this.#file(id);
    for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
      const snap = await this.#fs.snapshot(file);
      if (snap === undefined) throw new Error(`会话不存在：${String(id)}`);
      const tail = await this.#tail(snap);
      const record = { type, seq: tail.lastSeq + 1, time: Date.now(), data };
      const prefix = snap.size === 0 || tail.endsWithNewline ? "" : "\n";
      const line = `${prefix}${JSON.stringify(record)}\n`;
      const result = await this.#fs.append(file, line, snap.size);
      if (result && result.ok === true) return record;
      if (result && result.code === "unsupported") return this.#appendRewrite(file, type, data);
      if (result && (result.code === "conflict" || result.code === "busy")) {
        await delay(Math.min(40, 5 * (attempt + 1)));
        continue;
      }
      const cause = result && result.error;
      throw cause instanceof Error ? cause : new Error(`追加会话记录失败：${String(id)}`);
    }
    throw new Error(`追加会话记录失败：多次冲突或文件被占用（${String(id)}）`);
  }

  async #appendRewrite(file, type, data) {
    const snap = await this.#fs.snapshot(file);
    if (snap === undefined) throw new Error("会话文件不存在");
    const raw = await snap.slice(0, snap.size);
    const tail = await this.#tail(snap);
    const record = { type, seq: tail.lastSeq + 1, time: Date.now(), data };
    const prefix = raw === "" || raw.endsWith("\n") ? raw : `${raw}\n`;
    await this.#fs.writeText(file, `${prefix}${JSON.stringify(record)}\n`);
    return record;
  }

  async #tail(snap) {
    let window = TAIL_WINDOW;
    for (;;) {
      const start = Math.max(0, snap.size - window);
      const text = await snap.slice(start, snap.size);
      const lines = text.split("\n");
      if (start > 0) lines.shift();
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (line === "") continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (isValidRecord(parsed)) {
          return { lastSeq: parsed.seq, endsWithNewline: snap.size === 0 || text.endsWith("\n") };
        }
      }
      if (start === 0) return { lastSeq: 0, endsWithNewline: snap.size === 0 || text.endsWith("\n") };
      window *= 2;
    }
  }

  async rename(id, title) {
    const value = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (value === "") throw new Error("标题不能为空");
    return this.append(id, "session/title", { title: value });
  }

  async delete(id) {
    this.#dir(id);
    await this.#fs.removeDir(`${this.#base()}/${id}`);
  }
}

const METHOD_NAMES = new Set(["current", "setCurrent", "create", "list", "read", "append", "rename", "delete"]);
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
