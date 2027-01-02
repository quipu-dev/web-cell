/**
 * The host's session facade. The real session store lives in a Worker
 * (`session-worker.js`); this side only carries RPC messages and keeps the old
 * Vfs-backed `SessionStore` as the fallback when the worker cannot start.
 */
import { SessionStore, type SessionRecord, type SessionSummary } from "./session.js";
import type { Vfs } from "./vfs.js";

/** The part of the Worker surface this client uses, injectable for tests. */
export type WorkerTransport = {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
};

export type SessionClientOptions = {
  /** Test seam; the default starts a Blob module Worker from the source. */
  createWorker?: (source: string) => WorkerTransport;
  /** Test seam; the default reads `src/host/session-worker.js` from the cell. */
  workerSource?: () => Promise<string>;
  startupTimeoutMs?: number;
};

type Waiter = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const WORKER_SOURCE_PATH = "src/host/session-worker.js";
const DEFAULT_STARTUP_TIMEOUT_MS = 3000;

export class SessionClient {
  readonly #vfs: Vfs;
  readonly #cellId: string;
  readonly #options: SessionClientOptions;
  #local: SessionStore | undefined;
  #worker: WorkerTransport | null = null;
  #workerUrl: string | null = null;
  #starting: Promise<WorkerTransport | null> | null = null;
  #pending = new Map<number, Waiter>();
  #next = 1;
  #disposed = false;
  #forceLocal = false;

  constructor(vfs: Vfs, cellId: string, options: SessionClientOptions = {}) {
    this.#vfs = vfs;
    this.#cellId = cellId;
    this.#options = options;
  }

  #localStore(): SessionStore {
    return (this.#local ??= new SessionStore(this.#vfs, this.#cellId));
  }

  #makeWorker(source: string): WorkerTransport {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      const worker = new Worker(url, { type: "module" }) as unknown as WorkerTransport;
      this.#workerUrl = url;
      return worker;
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  #revokeWorkerUrl(): void {
    if (this.#workerUrl !== null) {
      URL.revokeObjectURL(this.#workerUrl);
      this.#workerUrl = null;
    }
  }

  #readSource(): Promise<string> {
    if (this.#options.workerSource !== undefined) return this.#options.workerSource();
    return this.#vfs.readText(WORKER_SOURCE_PATH);
  }

  async #ensureWorker(): Promise<WorkerTransport | null> {
    if (this.#disposed || this.#forceLocal) return null;
    if (this.#worker !== null) return this.#worker;
    if (this.#starting === null) {
      this.#starting = this.#startWorker().finally(() => {
        this.#starting = null;
      });
    }
    return this.#starting;
  }

  async #startWorker(): Promise<WorkerTransport | null> {
    let source: string;
    try {
      source = await this.#readSource();
    } catch {
      this.#forceLocal = true;
      return null;
    }
    if (this.#disposed) return null;
    if (typeof source !== "string" || source.trim() === "") {
      this.#forceLocal = true;
      return null;
    }
    let worker: WorkerTransport;
    try {
      worker = this.#options.createWorker !== undefined ? this.#options.createWorker(source) : this.#makeWorker(source);
    } catch {
      this.#forceLocal = true;
      return null;
    }
    if (this.#disposed) {
      try {
        worker.terminate();
      } catch {
        // the client was disposed while the worker was being made
      }
      this.#revokeWorkerUrl();
      return null;
    }
    this.#worker = worker;
    worker.onmessage = (event) => this.#handleMessage(event);
    worker.onerror = (event) => {
      this.#forceLocal = true;
      this.#failWorker(new Error(`session Worker 错误：${event.message || "未知"}`));
    };
    try {
      await this.#send(worker, "ping", [], this.#options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    } catch (error) {
      this.#failWorker(error instanceof Error ? error : new Error(String(error)));
      this.#forceLocal = true;
      return null;
    }
    if (this.#worker !== worker) {
      this.#forceLocal = true;
      return null;
    }
    this.#revokeWorkerUrl();
    return worker;
  }

  #failWorker(error: Error): void {
    const worker = this.#worker;
    this.#worker = null;
    this.#revokeWorkerUrl();
    if (worker !== null) {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      } catch {
        // already gone
      }
    }
    const waiters = [...this.#pending.values()];
    this.#pending.clear();
    for (const waiter of waiters) waiter.reject(error);
  }

  #handleMessage(event: MessageEvent): void {
    const message = event.data as
      | { id?: unknown; ok?: unknown; value?: unknown; error?: { name?: unknown; message?: unknown } }
      | null;
    if (message === null || typeof message.id !== "number") return;
    const waiter = this.#pending.get(message.id);
    if (waiter === undefined) return;
    this.#pending.delete(message.id);
    if (message.ok === true) {
      waiter.resolve(message.value);
      return;
    }
    const error = new Error(typeof message.error?.message === "string" ? message.error.message : "会话 Worker 请求失败");
    if (typeof message.error?.name === "string") error.name = message.error.name;
    waiter.reject(error);
  }

  #send<T>(worker: WorkerTransport, method: string, args: unknown[], timeoutMs?: number): Promise<T> {
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: T): void => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(value);
      };
      const fail = (error: unknown): void => {
        if (timer !== undefined) clearTimeout(timer);
        reject(error);
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          fail(new Error("会话 Worker 启动超时"));
        }, timeoutMs);
      }
      this.#pending.set(id, { resolve: (value) => done(value as T), reject: fail });
      try {
        worker.postMessage({ id, method, cellId: this.#cellId, args });
      } catch (error) {
        this.#pending.delete(id);
        fail(error);
      }
    });
  }

  async #call<T>(method: string, args: unknown[]): Promise<T> {
    if (this.#disposed) throw new Error("会话客户端已关闭");
    const worker = await this.#ensureWorker();
    if (this.#disposed) throw new Error("会话客户端已关闭");
    if (worker === null) {
      const local = this.#localStore() as unknown as Record<string, (...input: unknown[]) => Promise<T>>;
      const fn = local[method];
      if (typeof fn !== "function") throw new Error(`未知会话方法：${method}`);
      return fn.apply(local, args);
    }
    return this.#send<T>(worker, method, args);
  }

  current(): Promise<string | undefined> {
    return this.#call("current", []);
  }

  setCurrent(id: string): Promise<void> {
    return this.#call("setCurrent", [id]);
  }

  create(): Promise<string> {
    return this.#call("create", []);
  }

  list(): Promise<SessionSummary[]> {
    return this.#call("list", []);
  }

  inspect(id: string): Promise<SessionSummary> {
    return this.#call("inspect", [id]);
  }

  read(id: string): Promise<SessionRecord[]> {
    return this.#call("read", [id]);
  }

  append(id: string, type: string, data: Record<string, unknown> = {}): Promise<SessionRecord> {
    return this.#call("append", [id, type, data]);
  }

  rename(id: string, title: string): Promise<SessionRecord> {
    return this.#call("rename", [id, title]);
  }

  delete(id: string): Promise<void> {
    return this.#call("delete", [id]);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#failWorker(new Error("会话客户端已关闭"));
  }
}
