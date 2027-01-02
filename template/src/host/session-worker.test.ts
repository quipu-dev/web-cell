import { describe, expect, it } from "vitest";
import {
  SESSION_FORMAT as HOST_SESSION_FORMAT,
  SESSION_FORMAT_RECORDS as HOST_SESSION_FORMAT_RECORDS,
  SESSION_FORMATS as HOST_SESSION_FORMATS
} from "./session.js";
import {
  SESSION_FORMAT,
  SESSION_FORMAT_RECORDS,
  SESSION_FORMATS,
  WorkerSessionStore,
  isSessionId,
  parseSessionHeader,
  parseSessionRecords
} from "./session-worker.js";

/**
 * An in-memory stand-in for the OPFS adapter. Each async method yields one
 * microtask so two stores sharing it can both scan the same tail before either
 * append lands — the same interleaving the browser can produce.
 */
class MemorySessionFs {
  files = new Map<string, string>();
  mtimes = new Map<string, number>();
  clock = 0;

  async snapshot(path: string) {
    await Promise.resolve();
    const text = this.files.get(path);
    if (text === undefined) return undefined;
    return {
      size: text.length,
      lastModified: this.mtimes.get(path) ?? 0,
      slice: async (start: number, end: number) => text.slice(start, end)
    };
  }

  async writeText(path: string, text: string) {
    await Promise.resolve();
    this.files.set(path, text);
    this.mtimes.set(path, ++this.clock);
  }

  async listDir(path: string) {
    await Promise.resolve();
    const prefix = `${path.replace(/\/+$/, "")}/`;
    const dirs = new Set<string>();
    const files: { name: string; kind: string }[] = [];
    for (const name of this.files.keys()) {
      if (!name.startsWith(prefix)) continue;
      const rest = name.slice(prefix.length);
      if (rest === "") continue;
      const slash = rest.indexOf("/");
      if (slash === -1) files.push({ name: rest, kind: "file" });
      else dirs.add(rest.slice(0, slash));
    }
    return [...[...dirs].map((name) => ({ name, kind: "dir" })), ...files];
  }

  async removeDir(path: string) {
    await Promise.resolve();
    const prefix = `${path.replace(/\/+$/, "")}/`;
    for (const name of [...this.files.keys()]) {
      if (name === path || name.startsWith(prefix)) {
        this.files.delete(name);
        this.mtimes.delete(name);
      }
    }
  }

  async append(path: string, text: string, expectedSize: number) {
    await Promise.resolve();
    const current = this.files.get(path);
    if (current === undefined) return { ok: false, code: "error", error: new Error("missing file") };
    if (current.length !== expectedSize) return { ok: false, code: "conflict" };
    this.files.set(path, `${current}${text}`);
    this.mtimes.set(path, ++this.clock);
    return { ok: true };
  }
}

const CELL = "cell-1";
const pathOf = (id: string) => `cells/${CELL}/data/sessions/${id}/session.jsonl`;

describe("session worker store", () => {
  it("keeps the session format literal and vocabulary aligned with the host", () => {
    expect(SESSION_FORMAT).toBe(HOST_SESSION_FORMAT);
    expect(SESSION_FORMAT_RECORDS).toEqual(HOST_SESSION_FORMAT_RECORDS);
    expect(SESSION_FORMATS).toEqual(HOST_SESSION_FORMATS);
  });

  it("creates a session with a header, appends monotonic records and reads them back", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = await store.create();
    expect(isSessionId(id)).toBe(true);
    expect(await store.current()).toBe(id);

    const first = await store.append(id, "message/user", { text: "hi" });
    const second = await store.append(id, "message/assistant", { text: "hello" });
    expect([first.seq, second.seq]).toEqual([1, 2]);

    const raw = fs.files.get(pathOf(id)) ?? "";
    const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ type: "session", id, instanceId: CELL });
    expect(lines.slice(1).map((record) => record.seq)).toEqual([1, 2]);

    const records = await store.read(id);
    expect(records.map((record) => record.type)).toEqual(["message/user", "message/assistant"]);
    expect(records[1]?.data).toEqual({ text: "hello" });
  });

  it("keeps readable records and appends after a torn line", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = await store.create();
    await store.append(id, "turn/user", { text: "one" });
    const path = pathOf(id);
    fs.files.set(path, `${fs.files.get(path) ?? ""}{"type":"message/user","seq":2,"time":2,"data":{"text":"half`);
    fs.mtimes.set(path, ++fs.clock);

    expect((await store.read(id)).map((record) => record.seq)).toEqual([1]);
    const next = await store.append(id, "message/assistant", { text: "two" });
    expect(next.seq).toBe(2);
    const after = fs.files.get(path) ?? "";
    expect(after.endsWith("\n")).toBe(true);
    expect(after).toContain('{"type":"message/assistant","seq":2');
    expect((await store.read(id)).map((record) => record.seq)).toEqual([1, 2]);
  });

  it("serializes concurrent appends from two stores without lost records", async () => {
    const fs = new MemorySessionFs();
    const first = new WorkerSessionStore(CELL, fs as never);
    const second = new WorkerSessionStore(CELL, fs as never);
    const id = await first.create();
    const writes = [];
    for (let i = 0; i < 6; i += 1) {
      writes.push(first.append(id, "message/user", { text: `a${i}` }));
      writes.push(second.append(id, "message/assistant", { text: `b${i}` }));
    }
    const records = await Promise.all(writes);
    expect(new Set(records.map((record) => record.seq)).size).toBe(12);
    const stored = await first.read(id);
    expect(stored).toHaveLength(12);
    expect(stored.map((record) => record.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("falls back to a full rewrite when the sync access handle is unavailable", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = await store.create();
    await store.append(id, "message/user", { text: "one" });
    fs.append = async () => ({ ok: false, code: "unsupported" });
    const record = await store.append(id, "message/assistant", { text: "two" });
    expect(record.seq).toBe(2);
    expect((await store.read(id)).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("lists sessions by title and recency, and moves the current pointer", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const older = await store.create();
    await store.append(older, "session/title", { title: "first" });
    const newer = await store.create();
    await store.rename(newer, "  second   title  ");
    expect(await store.current()).toBe(newer);

    const listed = await store.list();
    expect(listed.map((entry) => [entry.id, entry.title, entry.records])).toEqual([
      [newer, "second title", 1],
      [older, "first", 1]
    ]);

    await store.setCurrent(older);
    expect(await store.current()).toBe(older);
    await store.delete(newer);
    expect(await store.exists(newer)).toBe(false);
    expect((await store.list()).map((entry) => entry.id)).toEqual([older]);
  });

  it("reports an unknown format without hiding or opening the session", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = "s-unknown";
    const path = pathOf(id);
    fs.files.set(
      path,
      `${JSON.stringify({ type: "session", format: "format-from-another-build", id, instanceId: CELL, createdAt: 1 })}\n` +
        `${JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "kept" } })}\n`
    );
    fs.mtimes.set(path, ++fs.clock);
    expect(await store.inspect(id)).toMatchObject({ id, state: "unreadable-format", format: "format-from-another-build" });
    expect((await store.list())[0]).toMatchObject({ id, state: "unreadable-format", format: "format-from-another-build" });
    await expect(store.read(id)).rejects.toMatchObject({ name: "SessionFormatMismatch" });
    await expect(store.append(id, "message/user", { text: "new" })).rejects.toMatchObject({
      name: "SessionFormatMismatch"
    });
    await expect(store.setCurrent(id)).rejects.toMatchObject({ name: "SessionFormatMismatch" });
    expect(fs.files.get(path)).toContain("kept");
  });

  it("opens a readable session whose log holds a type outside its format vocabulary read-only", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = "s-invalid";
    const path = pathOf(id);
    fs.files.set(
      path,
      `${JSON.stringify({ type: "session", format: SESSION_FORMAT, id, instanceId: CELL, createdAt: 1 })}\n` +
        `${JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "ok" } })}\n` +
        `${JSON.stringify({ type: "future/record", seq: 2, time: 3, data: {} })}\n`
    );
    fs.mtimes.set(path, ++fs.clock);
    expect(await store.inspect(id)).toMatchObject({
      id,
      state: "invalid-records",
      unknownTypes: ["future/record"]
    });
    expect((await store.read(id)).map((record) => record.type)).toEqual(["message/user", "future/record"]);
    await expect(store.append(id, "message/user", { text: "new" })).rejects.toMatchObject({
      name: "SessionVocabularyError"
    });
    await expect(store.rename(id, "name")).rejects.toMatchObject({ name: "SessionVocabularyError" });
    expect(fs.files.get(path)).not.toContain("new");
  });

  it("refuses a record type outside the format before writing", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = await store.create();
    const before = fs.files.get(pathOf(id));
    await expect(store.append(id, "future/record", {})).rejects.toMatchObject({ name: "SessionVocabularyError" });
    expect(fs.files.get(pathOf(id))).toBe(before);
  });

  it("reads a pre-format legacy file in place, adopts version:1, and appends there", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = "s-legacy";
    const legacy = `cells/${CELL}/data/sessions/${id}/session.v1.jsonl`;
    fs.files.set(
      legacy,
      `${JSON.stringify({ type: "session", version: 1, id, instanceId: CELL, createdAt: 1 })}\n` +
        `${JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "old" } })}\n`
    );
    fs.mtimes.set(legacy, ++fs.clock);
    expect(await store.inspect(id)).toMatchObject({ id, state: "ok", format: SESSION_FORMAT });
    expect((await store.read(id)).map((record) => record.data.text)).toEqual(["old"]);
    const added = await store.append(id, "message/user", { text: "new" });
    expect(added.seq).toBe(2);
    expect(fs.files.has(pathOf(id))).toBe(false);
    expect(fs.files.get(legacy)).toContain("new");
    expect(parseSessionHeader(fs.files.get(legacy) ?? "").kind).toBe("ok");
  });

  it("caches parsed sessions by size and mtime, and notices an external append", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = await store.create();
    await store.append(id, "message/user", { text: "one" });
    expect((await store.read(id)).length).toBe(1);
    expect((await store.read(id)).length).toBe(1);
    const path = pathOf(id);
    fs.files.set(
      path,
      `${fs.files.get(path) ?? ""}${JSON.stringify({ type: "message/user", seq: 2, time: 9, data: { text: "two" } })}\n`
    );
    fs.mtimes.set(path, ++fs.clock);
    expect((await store.read(id)).map((record) => record.data.text)).toEqual(["one", "two"]);
  });

  it("reports an unreadable header and still lists the session", async () => {
    const fs = new MemorySessionFs();
    const store = new WorkerSessionStore(CELL, fs as never);
    const id = "s-broken";
    const path = pathOf(id);
    fs.files.set(path, "not json\n");
    fs.mtimes.set(path, ++fs.clock);
    expect(await store.inspect(id)).toMatchObject({ id, state: "unreadable-header" });
    expect((await store.list())[0]).toMatchObject({ id, state: "unreadable-header" });
    await expect(store.read(id)).rejects.toMatchObject({ name: "SessionHeaderError" });
  });

  it("parses records with the same tolerance as the host reader", () => {
    const raw = [
      JSON.stringify({ type: "session", format: "x", id: "s", instanceId: "c", createdAt: 1 }),
      "",
      "not json",
      JSON.stringify({ type: "message/user", seq: 1, time: 3, data: { text: "ok" } }),
      JSON.stringify({ type: "message/user", seq: 2, data: null }),
      JSON.stringify({ type: "message/user", seq: 3, time: 4, data: { text: "ok2" } })
    ].join("\n");
    expect(parseSessionRecords(raw).map((record) => record.seq)).toEqual([1, 3]);
  });
});
