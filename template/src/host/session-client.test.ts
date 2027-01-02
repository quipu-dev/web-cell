import { describe, expect, it } from "vitest";
import { SessionClient } from "./session-client.js";

type FakeWorker = {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  calls: Array<{ method: string; cellId: string; args: unknown[] }>;
  terminated: boolean;
  postMessage(message: { id: number; method: string; cellId: string; args: unknown[] }): void;
  terminate(): void;
};

/** A minimal RPC peer that answers ping and echoes a method-specific value. */
function makePeer(options: { hangPing?: boolean; failMethod?: boolean } = {}): FakeWorker {
  const worker: FakeWorker = {
    onmessage: null,
    onerror: null,
    calls: [],
    terminated: false,
    terminate() {
      worker.terminated = true;
    },
    postMessage(message) {
      worker.calls.push({ method: message.method, cellId: message.cellId, args: message.args });
      if (message.method === "ping") {
        if (options.hangPing === true) return;
        queueMicrotask(() => worker.onmessage?.({ data: { id: message.id, ok: true, value: "pong" } }));
        return;
      }
      queueMicrotask(() => {
        if (options.failMethod === true) {
          worker.onmessage?.({
            data: { id: message.id, ok: false, error: { name: "NoModificationAllowedError", message: "busy" } }
          });
          return;
        }
        const values: Record<string, unknown> = {
          current: "s-one",
          setCurrent: undefined,
          create: "s-two",
          list: [{ id: "s-one", state: "ok", title: "one", updatedAt: 1, records: 0 }],
          inspect: { id: "s-one", state: "ok", title: "one", updatedAt: 1, records: 0 },
          read: [{ type: "message/user", seq: 1, time: 1, data: { text: "hi" } }],
          append: { type: "message/user", seq: 2, time: 2, data: { text: "ok" } },
          rename: { type: "session/title", seq: 3, time: 3, data: { title: "renamed" } },
          delete: undefined
        };
        worker.onmessage?.({ data: { id: message.id, ok: true, value: values[message.method] } });
      });
    }
  };
  return worker;
}

/** The subset of Vfs the local fallback SessionStore uses. */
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

describe("session client", () => {
  it("starts the worker with a ping and forwards every method with the cell id", async () => {
    const peer = makePeer();
    const client = new SessionClient(new MemoryVfs() as never, "cell-7", {
      workerSource: async () => "export {};",
      createWorker: () => peer as never
    });
    expect(await client.current()).toBe("s-one");
    await client.setCurrent("s-one");
    expect(await client.create()).toBe("s-two");
    expect((await client.list())[0]?.id).toBe("s-one");
    expect((await client.inspect("s-one")).state).toBe("ok");
    expect((await client.read("s-one"))[0]?.seq).toBe(1);
    expect((await client.append("s-one", "message/user", { text: "ok" }))?.seq).toBe(2);
    expect((await client.rename("s-one", "renamed"))?.seq).toBe(3);
    await client.delete("s-one");
    const nonPing = peer.calls.filter((call) => call.method !== "ping");
    expect(peer.calls[0]?.method).toBe("ping");
    expect(nonPing.map((call) => call.method)).toEqual([
      "current",
      "setCurrent",
      "create",
      "list",
      "inspect",
      "read",
      "append",
      "rename",
      "delete"
    ]);
    expect(nonPing.every((call) => call.cellId === "cell-7")).toBe(true);
    client.dispose();
    expect(peer.terminated).toBe(true);
  });

  it("reconstructs worker errors with their name", async () => {
    const client = new SessionClient(new MemoryVfs() as never, "cell-1", {
      workerSource: async () => "export {};",
      createWorker: () => makePeer({ failMethod: true }) as never
    });
    await expect(client.read("s-one")).rejects.toMatchObject({
      name: "NoModificationAllowedError",
      message: "busy"
    });
  });

  it("falls back to the local Vfs-backed store when the worker cannot start", async () => {
    const vfs = new MemoryVfs();
    const client = new SessionClient(vfs as never, "cell-1", {
      workerSource: async () => {
        throw new Error("missing worker source");
      }
    });
    const id = await client.create();
    await client.append(id, "message/user", { text: "one" });
    await client.append(id, "message/user", { text: "two" });
    expect(await client.current()).toBe(id);
    expect((await client.list())[0]).toMatchObject({ id, records: 2 });
    expect((await client.read(id)).map((record) => record.seq)).toEqual([1, 2]);
  });

  it("falls back when the worker never answers its start-up ping", async () => {
    const vfs = new MemoryVfs();
    const client = new SessionClient(vfs as never, "cell-1", {
      workerSource: async () => "export {};",
      createWorker: () => makePeer({ hangPing: true }) as never,
      startupTimeoutMs: 20
    });
    const id = await client.create();
    expect(typeof id).toBe("string");
    expect((await client.read(id)).length).toBe(0);
  });

  it("refuses session writes after dispose instead of falling back to the local store", async () => {
    const vfs = new MemoryVfs();
    const client = new SessionClient(vfs as never, "cell-1", {
      workerSource: async () => "export {};",
      createWorker: () => makePeer() as never
    });
    expect(await client.current()).toBe("s-one");
    client.dispose();
    await expect(client.append("s-one", "message/user", { text: "late" })).rejects.toThrow("会话客户端已关闭");
    expect(vfs.files.size).toBe(0);
  });
});
