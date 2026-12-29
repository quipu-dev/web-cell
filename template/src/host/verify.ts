/**
 * Type checking: the site's verify Worker loads the TypeScript compiler
 * (`/ts/typescript.js` + libs + React types), reads the cell's `src/` from
 * OPFS and runs `tsc --noEmit`. It is independent of `apply`: apply checks
 * boundaries and builds with esbuild, which does not look at types.
 */

export type VerifyDiagnostic = { file: string; line: number; column: number; code: number; message: string };

export type VerifyWorkerReply =
  | { ok: true; files: number; errors: VerifyDiagnostic[] }
  | { ok: false; error: string };

const MAX_ERRORS = 40;
const MAX_TEXT = 8000;

export function formatVerifyResult(reply: VerifyWorkerReply): { text: string; isError?: boolean } {
  if (!reply.ok) return { text: `类型检查失败：${reply.error}`, isError: true };
  if (reply.errors.length === 0) return { text: `类型检查通过（${reply.files} 个文件，0 个错误）。` };
  const lines = reply.errors.slice(0, MAX_ERRORS).map((entry) => {
    const where = entry.file === "" ? "" : `${entry.file}(${entry.line},${entry.column}): `;
    const message = entry.message.replace(/\n/g, "\n  ");
    return `${where}error TS${entry.code}: ${message}`;
  });
  const remainder =
    reply.errors.length > MAX_ERRORS ? [`…还有 ${reply.errors.length - MAX_ERRORS} 条错误`] : [];
  let text = `类型检查发现 ${reply.errors.length} 个错误：\n${[...lines, ...remainder].join("\n")}`;
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n…（输出已截断）`;
  return { text, isError: true };
}

export class Verifier {
  #worker: Worker | undefined;
  #next = 1;
  #pending = new Map<number, { resolve: (reply: VerifyWorkerReply) => void; reject: (error: unknown) => void }>();

  #ensure(): Worker {
    if (this.#worker !== undefined) return this.#worker;
    const worker = new Worker("/verify-worker.js");
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as { id: number } & VerifyWorkerReply;
      const waiter = this.#pending.get(message.id);
      if (waiter === undefined) return;
      this.#pending.delete(message.id);
      waiter.resolve(message);
    };
    worker.onerror = (event: ErrorEvent) => {
      const error = new Error(`verify Worker 错误：${event.message || "未知"}`);
      for (const waiter of this.#pending.values()) waiter.reject(error);
      this.#pending.clear();
      this.dispose();
    };
    this.#worker = worker;
    return worker;
  }

  run(cellId: string, signal?: AbortSignal): Promise<{ text: string; isError?: boolean }> {
    if (signal?.aborted) return Promise.resolve({ text: "类型检查已停止", isError: true });
    const worker = this.#ensure();
    const id = this.#next++;
    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.#pending.delete(id);
        this.dispose();
        resolve({ text: "类型检查已停止", isError: true });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const settle = (): void => signal?.removeEventListener("abort", onAbort);
      this.#pending.set(id, {
        resolve: (reply) => {
          settle();
          resolve(formatVerifyResult(reply));
        },
        reject: (error) => {
          settle();
          resolve({ text: `类型检查失败：${error instanceof Error ? error.message : String(error)}`, isError: true });
        }
      });
      worker.postMessage({ id, cellId });
    });
  }

  dispose(): void {
    const worker = this.#worker;
    this.#worker = undefined;
    for (const waiter of this.#pending.values()) waiter.reject(new Error("verify Worker 已关闭"));
    this.#pending.clear();
    try {
      worker?.terminate();
    } catch {
      // already gone
    }
  }
}
