import { describe, expect, it } from "vitest";
import { SESSION_FORMAT, SessionStore } from "./session.js";

/** The subset of Vfs the local fallback session store uses. */
class MemoryVfs {
  files = new Map<string, { text: string; mtime: number }>();
  clock = 0;

  async readText(path: string) {
    const file = this.files.get(path);
    if (file === undefined) throw new Error(`missing ${path}`);
    return file.text;
  }

  async writeText(path: string, text: string) {
    this.files.set(path, { text, mtime: ++this.clock });
  }

  async exists(path: string) {
    return this.files.has(path) || [...this.files.keys()].some((key) => key.startsWith(`${path}/`));
  }

  async stat(path: string) {
    const file = this.files.get(path);
    if (file !== undefined) return { kind: "file", size: file.text.length, mtime: file.mtime };
    if ([...this.files.keys()].some((key) => key.startsWith(`${path}/`))) return { kind: "dir" };
    throw new Error(`missing ${path}`);
  }

  async list(path: string) {
    const prefix = `${path}/`;
    const entries = new Map<string, "file" | "dir">();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) entries.set(rest, "file");
      else entries.set(rest.slice(0, slash), "dir");
    }
    return [...entries].map(([name, kind]) => ({ name, kind }));
  }

  async remove(path: string) {
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.files.delete(key);
    }
  }
}

const CELL = "cell-1";
const pathOf = (id: string) => `data/sessions/${id}/session.jsonl`;

describe("local session store", () => {
  it("creates, appends, lists and switches sessions", async () => {
    const store = new SessionStore(new MemoryVfs() as never, CELL);
    const first = await store.create();
    await store.append(first, "session/title", { title: "first" });
    const second = await store.create();
    await store.append(second, "message/user", { text: "hi" });
    expect(await store.current()).toBe(second);
    expect(await store.inspect(second)).toMatchObject({ state: "ok", title: "新会话", records: 1 });
    expect((await store.list()).map((session) => [session.id, session.title])).toEqual([
      [second, "新会话"],
      [first, "first"]
    ]);
    await store.setCurrent(first);
    expect(await store.current()).toBe(first);
    await store.delete(second);
    expect((await store.list()).map((session) => session.id)).toEqual([first]);
  });

  it("refuses an unknown format, keeps it visible and never modifies it", async () => {
    const vfs = new MemoryVfs();
    const store = new SessionStore(vfs as never, CELL);
    const id = "s-unknown";
    const path = pathOf(id);
    await vfs.writeText(
      path,
      `${JSON.stringify({ type: "session", format: "foreign", id, instanceId: CELL, createdAt: 1 })}\n` +
        `${JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "kept" } })}\n`
    );
    expect(await store.inspect(id)).toMatchObject({ state: "unreadable-format", format: "foreign" });
    await expect(store.read(id)).rejects.toMatchObject({ name: "SessionFormatMismatch" });
    await expect(store.append(id, "message/user", { text: "new" })).rejects.toMatchObject({ name: "SessionFormatMismatch" });
    await expect(store.setCurrent(id)).rejects.toMatchObject({ name: "SessionFormatMismatch" });
    expect(vfs.files.get(path)?.text).toContain("kept");
  });

  it("keeps a vocabulary-outside record readable but refuses appends", async () => {
    const vfs = new MemoryVfs();
    const store = new SessionStore(vfs as never, CELL);
    const id = "s-invalid";
    const path = pathOf(id);
    await vfs.writeText(
      path,
      `${JSON.stringify({ type: "session", format: SESSION_FORMAT, id, instanceId: CELL, createdAt: 1 })}\n` +
        `${JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "ok" } })}\n` +
        `${JSON.stringify({ type: "future/record", seq: 2, time: 3, data: {} })}\n`
    );
    expect(await store.inspect(id)).toMatchObject({ state: "invalid-records", unknownTypes: ["future/record"] });
    expect((await store.read(id)).map((record) => record.type)).toEqual(["message/user", "future/record"]);
    await expect(store.append(id, "message/user", { text: "new" })).rejects.toMatchObject({
      name: "SessionVocabularyError"
    });
    await expect(store.rename(id, "title")).rejects.toMatchObject({ name: "SessionVocabularyError" });
  });

  it("reads and appends the pre-format legacy file in place", async () => {
    const vfs = new MemoryVfs();
    const store = new SessionStore(vfs as never, CELL);
    const id = "s-legacy";
    const legacy = `data/sessions/${id}/session.v1.jsonl`;
    await vfs.writeText(
      legacy,
      `${JSON.stringify({ type: "session", version: 1, id, instanceId: CELL, createdAt: 1 })}\n` +
        `${JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "old" } })}\n`
    );
    expect(await store.inspect(id)).toMatchObject({ state: "ok", format: SESSION_FORMAT });
    expect((await store.read(id)).map((record) => record.data.text)).toEqual(["old"]);
    const added = await store.append(id, "message/user", { text: "new" });
    expect(added.seq).toBe(2);
    expect(vfs.files.has(pathOf(id))).toBe(false);
    expect(vfs.files.get(legacy)?.text).toContain("new");
  });

  it("reports a broken header without hiding the session", async () => {
    const vfs = new MemoryVfs();
    const store = new SessionStore(vfs as never, CELL);
    const id = "s-broken";
    await vfs.writeText(pathOf(id), "not json\n");
    expect(await store.inspect(id)).toMatchObject({ state: "unreadable-header" });
    expect((await store.list())[0]).toMatchObject({ id, state: "unreadable-header" });
    await expect(store.read(id)).rejects.toMatchObject({ name: "SessionHeaderError" });
  });
});
