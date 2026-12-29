/**
 * The tool surface: read / write / edit / list are shortcuts over the same
 * host functions the `js` tool injects into its Worker. `apply` builds the
 * cell's TypeScript and swaps the running generation.
 */
import { Vfs, VfsError } from "./vfs.js";
import {
  DEFAULT_REGISTRY,
  describeDependencies,
  installDependencies,
  removeDependencies,
  splitList
} from "./deps.js";
import { Verifier } from "./verify.js";

export type ToolResult = { text: string; isError?: boolean; handoff?: boolean };

export type ToolContext = { signal: AbortSignal; turnId: string; toolCallId: string };

export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  snippet: string;
  guidelines: string[];
  run(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
};

const MAX_READ_LINES = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_OUTPUT = 100_000;
const DEFAULT_JS_TIMEOUT_SECONDS = 0; // 0 = no limit; the reader stops it by hand

export function truncateTail(text: string, limit = MAX_OUTPUT): string {
  if (text.length <= limit) return text;
  return `…（前面已截断，只保留尾部 ${limit} 字符）\n${text.slice(text.length - limit)}`;
}

export function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

export async function readFileText(vfs: Vfs, path: string, offset?: number, limit?: number): Promise<string> {
  const text = await vfs.readText(path);
  const lines = text.split("\n");
  const total = lines.length;
  const start = Math.max(1, Math.floor(offset ?? 1));
  const count = Math.min(Math.floor(limit ?? MAX_READ_LINES), MAX_READ_LINES);
  const slice = lines.slice(start - 1, start - 1 + count).join("\n");
  let out = slice;
  if (start > 1 || start - 1 + count < total) {
    out = `（第 ${start}–${Math.min(total, start - 1 + count)} 行，共 ${total} 行）\n${out}`;
  }
  if (out.length > MAX_READ_BYTES) {
    out = `${out.slice(0, MAX_READ_BYTES)}\n…（已截断，共 ${text.length} 字节；用 offset/limit 分段读）`;
  }
  return out;
}

export async function editFileText(vfs: Vfs, path: string, oldString: string, newString: string): Promise<string> {
  if (typeof oldString !== "string" || oldString === "") throw new VfsError("oldString 不能为空");
  const text = await vfs.readText(path);
  const first = text.indexOf(oldString);
  if (first === -1) throw new VfsError(`在 ${path} 里找不到 oldString`);
  if (text.indexOf(oldString, first + oldString.length) !== -1) {
    throw new VfsError(`oldString 在 ${path} 里出现多次，需要唯一`);
  }
  const next = text.slice(0, first) + String(newString ?? "") + text.slice(first + oldString.length);
  await vfs.writeText(path, next);
  return `已编辑 ${path}（${oldString.length} → ${String(newString ?? "").length} 字符）`;
}

export async function listDirText(vfs: Vfs, path: string): Promise<string> {
  const entries = await vfs.list(path === "" ? "." : path);
  if (entries.length === 0) return "(空)";
  return entries
    .map((entry) =>
      entry.kind === "dir" ? `dir  ${entry.name}/` : `file ${entry.name}${entry.size === undefined ? "" : ` (${entry.size} 字节)`}`
    )
    .join("\n");
}

type JsHost = { vfs: Vfs; activeWorkers: Map<string, () => void> };

function runJs(
  host: JsHost,
  code: string,
  timeoutSeconds: number | undefined,
  signal: AbortSignal,
  toolCallId: string
): Promise<ToolResult> {
  return new Promise<ToolResult>((resolve) => {
    void (async () => {
      let workerSource: string;
      try {
        workerSource = await host.vfs.readText("src/host/js-worker.js");
      } catch {
        workerSource = "";
      }
      if (workerSource === "") {
        resolve({ text: "找不到 src/host/js-worker.js，无法执行 js", isError: true });
        return;
      }
      const blob = new Blob([workerSource], { type: "text/javascript" });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url, { type: "module" });
      const channel = new MessageChannel();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const logs: string[] = [];

      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (toolCallId !== "") host.activeWorkers.delete(toolCallId);
        signal.removeEventListener("abort", cancelFromAbort);
        try {
          worker.terminate();
        } catch {
          // already gone
        }
        channel.port1.close();
        URL.revokeObjectURL(url);
      };
      const finish = (result: ToolResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const cancelFromAbort = (): void => {
        finish({ text: "js 已中断：回合已停止", isError: true });
      };
      const cancelFromTool = (): void => {
        finish({ text: "js 已中断：用户停止了这次调用", isError: true });
      };

      if (toolCallId !== "") host.activeWorkers.set(toolCallId, cancelFromTool);
      if (signal.aborted) {
        cancelFromAbort();
        return;
      }
      signal.addEventListener("abort", cancelFromAbort, { once: true });
      if (typeof timeoutSeconds === "number" && timeoutSeconds > 0) {
        timer = setTimeout(() => {
          finish({ text: `js 执行超时（${timeoutSeconds}s）`, isError: true });
        }, timeoutSeconds * 1000);
      }

      channel.port1.onmessage = (event: MessageEvent) => {
        void (async () => {
          const message = event.data as { id: number; op: string; args: unknown[] };
          try {
            let value: unknown;
            if (message.op === "read") value = await host.vfs.readText(String(message.args[0] ?? ""));
            else if (message.op === "write") {
              await host.vfs.writeText(String(message.args[0] ?? ""), String(message.args[1] ?? ""));
              value = "ok";
            } else if (message.op === "edit") {
              value = await editFileText(host.vfs, String(message.args[0] ?? ""), String(message.args[1] ?? ""), String(message.args[2] ?? ""));
            } else if (message.op === "list") value = await listDirText(host.vfs, String(message.args[0] ?? "."));
            else throw new Error(`未知操作：${message.op}`);
            channel.port1.postMessage({ id: message.id, ok: true, value });
          } catch (error) {
            channel.port1.postMessage({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        })();
      };

      worker.onmessage = (event: MessageEvent) => {
        const message = event.data as { type: string; value?: string; logs?: string[]; error?: string; stack?: string };
        if (Array.isArray(message.logs)) logs.push(...message.logs);
        const logText = logs.length === 0 ? "" : `log:\n${logs.join("\n")}\n`;
        if (message.type === "done") {
          const value = message.value ?? "undefined";
          finish({ text: truncateTail(`${logText}${value}`) });
        } else {
          finish({
            text: truncateTail(`${logText}错误：${message.error ?? "未知错误"}${message.stack ? `\n${message.stack}` : ""}`),
            isError: true
          });
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        finish({ text: `Worker 错误：${event.message || "未知"}`, isError: true });
      };
      worker.postMessage({ port: channel.port2, code }, [channel.port2]);
    })();
  });
}

export type ToolDeps = {
  vfs: Vfs;
  apply: (context?: ToolContext) => Promise<ToolResult>;
};

export function createTools(deps: ToolDeps): {
  tools: ToolDef[];
  byName: Map<string, ToolDef>;
  activeWorkers: Map<string, () => void>;
  dispose: () => void;
} {
  const activeWorkers = new Map<string, () => void>();
  const verifier = new Verifier();
  const tools: ToolDef[] = [];

  const define = (
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    snippet: string,
    guidelines: string[],
    run: (args: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>
  ): void => {
    tools.push({ name, description, parameters, snippet, guidelines, run });
  };

  define(
    "read",
    "读取文件内容。相对路径从细胞根目录算起（`cells/<id>/...` 指向任意细胞）。大文件用 offset/limit 按行分段；列目录用 list。",
    {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string" },
        offset: { type: "integer", minimum: 1, description: "起始行（1-indexed）" },
        limit: { type: "integer", minimum: 1, description: "最多读多少行" }
      }
    },
    "读取文件内容；大文件用 offset/limit 按行分段。目录用 list。",
    ["看过的内容已经在上下文里；只有确实需要、且上下文里没有的文件才再 read。"],
    async (args) => ({
      text: await readFileText(
        deps.vfs,
        String(args.path ?? ""),
        typeof args.offset === "number" ? args.offset : undefined,
        typeof args.limit === "number" ? args.limit : undefined
      )
    })
  );

  define(
    "write",
    "整文件写入；新建文件、大改用它。",
    {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" } }
    },
    "整文件写入；新建文件、大改用它。",
    ["新建文件或整体重写用 write；改局部用 edit。"],
    async (args) => {
      const path = String(args.path ?? "");
      const content = String(args.content ?? "");
      await deps.vfs.writeText(path, content);
      return { text: `已写入 ${path}（${content.length} 字符）` };
    }
  );

  define(
    "edit",
    "局部替换，oldString 必须恰好出现一次；小改优先用它。",
    {
      type: "object",
      additionalProperties: false,
      required: ["path", "oldString", "newString"],
      properties: { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } }
    },
    "局部替换，oldString 必须恰好出现一次；小改优先用它。",
    [],
    async (args) => ({
      text: await editFileText(deps.vfs, String(args.path ?? ""), String(args.oldString ?? ""), String(args.newString ?? ""))
    })
  );

  define(
    "list",
    "列出目录内容（目录与文件、大小）。",
    {
      type: "object",
      additionalProperties: false,
      properties: { path: { type: "string", description: "目录路径，默认细胞根目录" } }
    },
    "列出目录内容。",
    ["需要知道有哪些文件时用 list。"],
    async (args) => ({ text: await listDirText(deps.vfs, String(args.path ?? ".")) })
  );

  define(
    "js",
    "在 Web Worker 里执行一段 JS（async，可用 await 与 return）。注入 read(path)/write(path,text)/edit(path,old,new)/list(path)/log(...)；没有 Node、没有 shell。不传 timeout 表示不限时，用户可手动停止；传 timeout（秒）则到点终止。",
    {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: { type: "string" },
        timeout: { type: "integer", minimum: 1, description: "可选：硬超时（秒）；不传表示不限时" }
      }
    },
    "在 Worker 里执行 JS；注入 read/write/edit/list/log；不传 timeout 就不限时。",
    [
      "write/edit/list 工具只是 js 的快捷方式：复杂一点的文件操作直接在 js 里 await write(...) / await list(...)。",
      "长任务不传 timeout，自己把检查点写进文件；卡住时用户可以手动停止。"
    ],
    async (args, context) => {
      const code = String(args.code ?? "");
      const timeout = typeof args.timeout === "number" ? args.timeout : DEFAULT_JS_TIMEOUT_SECONDS;
      return runJs({ vfs: deps.vfs, activeWorkers }, code, timeout, context.signal, context.toolCallId);
    }
  );

  define(
    "apply",
    "让源码改动生效：校验 src/ 边界并构建 TypeScript 的宿主与页面两个产物。宿主立即热替换，下一次模型请求使用新工具与更新后的上下文；调用 apply 的这个回合在当前步骤结束时交给新宿主继续。页面构建由读者点「更新」就地换新，不自动刷新。必须调用 apply，改动的源码才会生效；构建失败或新宿主加载失败时旧代码继续服务，错误回到下一轮上下文。",
    { type: "object", additionalProperties: false, properties: {} },
    "校验并构建宿主与页面，立即热替换宿主；调用它的回合交给新宿主继续；页面由读者点「更新」。",
    [
      "改了 src/ 下源码后调用 apply；失败时旧代码继续服务，错误回到下一轮上下文。",
      "apply 成功后宿主立即换代：调用它的这个回合下次模型请求就使用新工具，不需要再发消息确认；结果里返回新工具表和增删。",
      "试图作为第二次模型请求载体的工具调用不要和 apply 同批放在 apply 之后：同批剩余调用仍由旧宿主执行。最好让 apply 单独一批。",
      "页面不会自动刷新：面板顶部会提示「更新」，由读者点击就地换新；auto 模式由读者在设置里开启。",
      "源码与产物没有变化时 apply 返回 unchanged，不写快照、不换宿主、不提示页面。"
    ],
    async (_args, context) => deps.apply(context)
  );

  define(
    "deps",
    "管理本细胞的 npm 依赖：add 从 registry 下载并校验 integrity、连同递归 dependencies 用 esbuild-wasm 打成一个 ESM chunk 写进 vendor/deps/，同时更新 deps.json；react、react-dom 等保持 external，与细胞 vendor 共用同一个实例。remove 移除已安装的包；都不传则列出已安装。装完后源码可直接 import 包名，再 apply。",
    {
      type: "object",
      additionalProperties: false,
      properties: {
        add: { type: "string", description: "安装：name@version 或 name（latest），多个用逗号分隔" },
        remove: { type: "string", description: "移除已安装的包名，多个用逗号分隔" },
        registry: { type: "string", description: "可选：npm registry 地址，默认 https://registry.npmjs.org" }
      }
    },
    "安装/移除 npm 依赖（打进 vendor/deps/ 并写 deps.json）；不传参数列出已安装。",
    [
      "需要第三方库时用 deps 的 add 安装（如 is-number@7.0.0），之后源码直接 import 包名再 apply。",
      "只支持包根入口（import \"name\"），不支持子路径导入；Node 内置模块在浏览器里不可用。",
      "同一包名只保留一个版本：递归依赖范围冲突会报错，换版本先 remove 再 add。"
    ],
    async (args, context) => {
      const add = typeof args.add === "string" ? args.add.trim() : "";
      const remove = typeof args.remove === "string" ? args.remove.trim() : "";
      const registry =
        typeof args.registry === "string" && args.registry.trim() !== "" ? args.registry.trim() : DEFAULT_REGISTRY;
      if (add === "" && remove === "") return { text: await describeDependencies(deps.vfs) };
      const lines: string[] = [];
      if (remove !== "") {
        const removed = await removeDependencies(deps.vfs, splitList(remove));
        lines.push(removed.length === 0 ? "没有移除任何包" : `已移除：${removed.join("、")}`);
      }
      if (add !== "") {
        const installed = await installDependencies(deps.vfs, splitList(add), {
          registry,
          signal: context.signal
        });
        for (const item of installed) {
          const closure = Object.entries(item.dependencies)
            .map(([name, version]) => `${name}@${version}`)
            .join("、");
          lines.push(
            `已安装 ${item.name}@${item.version} → ${item.chunk}（${item.chunkBytes} 字节；integrity ${item.integrity.slice(0, 28)}…；external：${item.externals.join("、") || "无"}；依赖：${closure || "无"}）`
          );
        }
      }
      return { text: lines.join("\n") };
    }
  );

  define(
    "verify",
    "用 TypeScript 做类型检查（tsc --noEmit）：检查 src/ 下全部 .ts/.tsx（跳过 *.test.ts）。只读检查，不改文件、不构建、不热替换；错误回到下一轮上下文。verify 与 apply 互相独立：apply 只做边界检查和 esbuild 构建，不查类型。",
    { type: "object", additionalProperties: false, properties: {} },
    "用 TypeScript 类型检查 src/（tsc --noEmit）；不构建、不换代码。",
    [
      "verify 只查类型，不检查边界也不构建；要让改动生效仍需 apply。",
      "已安装的依赖（deps.json 里的包）在 verify 里按 any 处理，不做类型检查。"
    ],
    async (_args, context) => verifier.run(deps.vfs.cellId, context.signal)
  );

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { tools, byName, activeWorkers, dispose: () => verifier.dispose() };
}
