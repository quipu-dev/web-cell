/**
 * The tool surface: file operations happen inside the `js` tool, whose Worker
 * injects nothing — the snippet reaches OPFS through
 * `navigator.storage.getDirectory()` and returns its result as text.
 * `read_image` is the one exception: a picture cannot travel back as text, so
 * the host admits its bytes to the attachment store. `apply` builds the cell's
 * TypeScript and swaps the running generation.
 */
import { Vfs } from "./vfs.js";
import { MAX_SOURCE_BYTES, type AttachmentStore, type ImageRef } from "./attachments.js";
import {
  DEFAULT_REGISTRY,
  describeDependencies,
  installDependencies,
  removeDependencies,
  splitList
} from "./deps.js";
import { Verifier } from "./verify.js";
import { formatTestResult } from "./test.js";
import type { TestRunOptions, TestRunResult } from "./test-types.js";

export type ToolResult = {
  text: string;
  isError?: boolean;
  handoff?: boolean;
  /** A picture the result names; its bytes live in the attachment store. */
  image?: ImageRef;
  /** Where the picture was read from, shown as a caption only. */
  sourcePath?: string;
};

export type ToolContext = { signal: AbortSignal; turnId: string; toolCallId: string };

export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  snippet: string;
  guidelines: string[];
  run(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
};

const MAX_OUTPUT = 100_000;
const DEFAULT_JS_TIMEOUT_SECONDS = 0; // 0 = no limit; the reader stops it by hand

export function truncateTail(text: string, limit = MAX_OUTPUT): string {
  if (text.length <= limit) return text;
  return `…（前面已截断，只保留尾部 ${limit} 字符）\n${text.slice(text.length - limit)}`;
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
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (toolCallId !== "") host.activeWorkers.delete(toolCallId);
        signal.removeEventListener("abort", cancelFromAbort);
        try {
          worker.terminate();
        } catch {
          // already gone
        }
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

      worker.onmessage = (event: MessageEvent) => {
        const message = event.data as { type: string; value?: string; error?: string; stack?: string };
        if (message.type === "done") {
          finish({ text: truncateTail(message.value ?? "undefined") });
        } else {
          finish({
            text: truncateTail(`错误：${message.error ?? "未知错误"}${message.stack ? `\n${message.stack}` : ""}`),
            isError: true
          });
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        finish({ text: `Worker 错误：${event.message || "未知"}`, isError: true });
      };
      worker.postMessage({ code });
    })();
  });
}

export type ToolDeps = {
  vfs: Vfs;
  attachments: AttachmentStore;
  apply: (context?: ToolContext) => Promise<ToolResult>;
  runTests: (options: TestRunOptions, signal?: AbortSignal) => Promise<TestRunResult>;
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
    "read_image",
    "读取一张图片文件并送进模型上下文。路径与 js 一致：从本细胞根算起，以 cells/ 或 config/ 开头则从 OPFS 根算起。按字节判断 PNG / JPEG / GIF / WebP；单张源文件 ≤ 20 MB、边长 ≤ 16384；不合规的文件返回错误。图片内容按 sha256 存进 data/attachments/v1/（同一张图只存一份），工具结果和历史里只记录引用、尺寸与来源路径，所以模型看到的永远是当时读入的字节。成功时图片本身进入上下文，另有一行说明；当前模型若声明不接受图片，图片位置会变成占位文字。只用于图片：文本、目录和其它二进制文件用 js 的 OPFS API 自己读。",
    {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "图片路径；与 js 相同的 OPFS 相对路径规则" }
      }
    },
    "按路径读取一张图片（PNG/JPEG/GIF/WebP）并送进上下文；文本和其它二进制用 js。",
    [
      "看过的图会留在上下文里；同一张图没变不必重复 read_image。",
      "read_image 只读图片；文本、目录和其它二进制文件用 js 的 OPFS API 自己读、自己列。",
      "路径与 js 一致：默认从本细胞根算起，cells/... 与 config/... 从 OPFS 根算起；名字里不能带 .. 越出根。",
      "读图结果会以图片进入上下文（当前模型声明只收文本时变成占位文字），结果行里也会显示图片和来源路径。"
    ],
    async (args) => {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path === "") return { text: "缺少 path", isError: true };
      try {
        const stat = await deps.vfs.stat(path);
        if (stat.kind !== "file") return { text: `不是文件：${path}（目录用 js 列出）`, isError: true };
        if (typeof stat.size === "number" && stat.size > MAX_SOURCE_BYTES) {
          return { text: `图片太大：${path}（${stat.size} 字节，上限 ${MAX_SOURCE_BYTES}）`, isError: true };
        }
        const data = await deps.vfs.readBytes(path);
        const name = path.split("/").filter((part) => part !== "").at(-1);
        const image = await deps.attachments.admit(data, name);
        return {
          text: `已读取图片：${path}（${image.mediaType}，${image.width}×${image.height}，${image.bytes} 字节）`,
          image,
          sourcePath: path
        };
      } catch (error) {
        return { text: `读取图片失败：${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    }
  );

  define(
    "js",
    "在 Web Worker 里执行一段 JS（async 函数体：可用 await，用 return 交回结果）。每次调用都是新 Worker，不注入任何 helper；文件用 OPFS 原生 API 自己访问：navigator.storage.getDirectory() 是根，本细胞在 cells/<id>/（id 见 cell_identity），机器配置在 config/。目录用 getDirectoryHandle(name) 逐级进入，读写用 getFileHandle(name) 再 getFile().text() / createWritable()，删除用 removeEntry(name, { recursive: true })（不可恢复）。没有 Node、没有 shell、没有 log，要说的都放进返回值。不传 timeout 表示不限时，用户可手动停止；传 timeout（秒）则到点终止。",
    {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: { type: "string" },
        timeout: { type: "integer", minimum: 1, description: "可选：硬超时（秒）；不传表示不限时" }
      }
    },
    "在 Worker 里执行 JS；不注入 helper，文件走 OPFS（navigator.storage.getDirectory()）；用 return 交回结果；不传 timeout 就不限时。",
    [
      "所有文件操作都在 js 里用 OPFS 自己做：目录用 getDirectoryHandle(name) 逐级进入，文件用 getFileHandle(name) 后 getFile().text() 读、createWritable() + write(text) + close() 写；删除用 removeEntry(name, { recursive: true })——不可恢复，先确认路径。FileSystemHandle.move 可用时用它移动或重命名，否则读/复制到新路径再删旧路径。",
      "OPFS 路径从根写起：cells/<id>/...（本细胞 id 取 cell_identity 里的那串）、config/...（机器配置）；名字里不能带 / 或 ..，逐级 getDirectoryHandle；拿不到 id 时先列 cells/。",
      "局部编辑自己读出来改：indexOf 确认目标串恰好出现一次再写回；列目录用 for await (const [name, handle] of dir.entries())；读大文件只取需要的切片，不要把整份内容塞进返回值。",
      "搜索自己遍历：跳过 generations/ 快照目录、跳过二进制（含 \\u0000 字符）与超大文件，只保留前 200 条命中，免得把整个目录塞进上下文。",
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

  define(
    "test",
    "运行当前 cell 的浏览器内测试：读取 src/**/*.test.ts(x)，用 esbuild-wasm 打包后在隐藏的同源 iframe 里执行，返回通过/失败摘要。测试在浏览器环境运行：没有 Node 内置模块、没有 npm、没有 shell；可用真实 DOM/CSS/OPFS/Worker，不要依赖 jsdom。只读检查，不改文件、不构建宿主/页面、不换代码；测试和被测试源码是当前 OPFS 里的版本。path 可以限制到某个测试文件或目录，name 按测试名子串过滤。站点级端到端测试（真实站点启动、模型、registry、宿主/页面换代）不在这里运行，需要仓库的 pnpm test:e2e。",
    {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "可选：只运行这个 src 下的测试文件或目录，例如 src/host/history.test.ts 或 src/shell" },
        name: { type: "string", description: "可选：只运行测试名包含这串文字的用例" }
      }
    },
    "运行 cell 的浏览器测试；path/name 可过滤；失败用例返回错误。",
    [
      "改了源码或测试后先跑受影响的测试，再跑全部；测试通过不代表类型或构建通过：类型用 verify，构建/换代码用 apply。",
      "测试运行在浏览器 iframe：不能 import node:fs 等 Node 内置模块，不能用 jsdom；浏览器能力和真实 DOM 可用。",
      "测试文件放在源码旁：src/**/*.test.ts(x)。需要真实 DOM/CSS 的测试用 *.browser.test.ts(x)；普通测试也要能在浏览器通过。",
      "测试失败会计入本回合的失败工具结果（maxFailures）；先读完一次失败信息、改完再重跑，不要原样反复调用。",
      "test 只读当前 OPFS 源码，不调用 apply、不换代；站点级 e2e（真实站点启动、模型、registry、页面换代）不在 cell 工具范围内。"
    ],
    async (args, context) => {
      const path = typeof args.path === "string" && args.path.trim() !== "" ? args.path.trim() : undefined;
      const name = typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
      try {
        const result = await deps.runTests(
          { ...(path === undefined ? {} : { path }), ...(name === undefined ? {} : { name }) },
          context.signal
        );
        return formatTestResult(result);
      } catch (error) {
        return { text: `测试运行失败：${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    }
  );

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { tools, byName, activeWorkers, dispose: () => verifier.dispose() };
}
