/**
 * Test build worker: bundles one cell test file for the browser test iframe.
 * The test file is read from OPFS, `vitest` maps to the cell's shim source,
 * vendor/deps resolve to the same blob URLs as the cell build, and Node
 * built-ins are rejected with an explicit message.
 */
import * as esbuild from "/esbuild/esbuild.js";
import {
  formatMessage,
  initEsbuild,
  readCellFile,
  resolveFile,
  resolveRelative
} from "/cell-build.js";

const NODE_BUILTINS = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib"
]);

function splitQuery(path) {
  const index = path.indexOf("?");
  if (index < 0) return [path, ""];
  return [path.slice(0, index), path.slice(index + 1)];
}

function cssModule(text) {
  return `const css = ${JSON.stringify(text)};
if (typeof document !== "undefined") {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
export default css;
`;
}

function makePlugin({ cellId, vendorUrls, extraUrls, shimSource }) {
  return {
    name: "cell-tests",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        const [clean, query] = splitQuery(args.path);

        if (clean === "vitest" && query === "") return { path: "vitest", namespace: "test-shim" };
        if (query === "" && extraUrls[clean] !== undefined) {
          return { path: extraUrls[clean], external: true };
        }
        if (query === "" && vendorUrls[clean] !== undefined) {
          return { path: vendorUrls[clean], external: true };
        }
        if (clean.startsWith("node:") || (NODE_BUILTINS.has(clean) && query === "")) {
          return {
            errors: [
              {
                text: `测试不能使用 Node 内置模块 ${clean}：浏览器里的 cell 测试没有 Node。`
              }
            ]
          };
        }
        if (clean.startsWith(".") || clean.startsWith("/")) {
          const base = clean.startsWith("/") ? clean.slice(1) : resolveRelative(args.importer, clean);
          const resolved = await resolveFile(cellId, base);
          if (resolved === undefined) {
            return { errors: [{ text: `找不到 ${args.path}（来自 ${args.importer}）` }] };
          }
          if (query === "raw") return { path: resolved, namespace: "cell-raw" };
          if (query !== "") {
            return { errors: [{ text: `测试不支持查询参数 ?${query}（只支持 ?raw）：${args.path}` }] };
          }
          return { path: resolved, namespace: "cell" };
        }
        return {
          errors: [
            {
              text: `测试里不能导入未安装的模块 ${clean}：只能使用 cell 内部源码、已安装的依赖、内置 vendor 和 vitest 垫片。`
            }
          ]
        };
      });

      build.onLoad({ filter: /.*/, namespace: "test-shim" }, () => ({
        contents: shimSource,
        loader: "js"
      }));

      build.onLoad({ filter: /.*/, namespace: "cell-raw" }, async (args) => {
        const text = await readCellFile(cellId, args.path);
        return { contents: `export default ${JSON.stringify(text)};`, loader: "js" };
      });

      build.onLoad({ filter: /.*/, namespace: "cell" }, async (args) => {
        const text = await readCellFile(cellId, args.path);
        const ext = args.path.split(".").pop();
        if (ext === "css") return { contents: cssModule(text), loader: "js" };
        const loader = ext === "tsx" ? "tsx" : ext === "ts" ? "ts" : ext === "jsx" ? "jsx" : ext === "json" ? "json" : "js";
        return { contents: text, loader };
      });
    }
  };
}

async function bundleTest(message) {
  const cellId = String(message.cellId ?? "");
  const entry = String(message.entry ?? "");
  const shimSource = String(message.shimSource ?? "");
  const vendorUrls = message.vendorUrls ?? {};
  const extraUrls = message.extraUrls ?? {};
  if (cellId === "") throw new Error("缺少 cellId");
  if (entry === "") throw new Error("缺少测试入口");
  if (shimSource.trim() === "") throw new Error("缺少 vitest 垫片源码");
  const entrySpec = entry.startsWith("/") ? entry : `/${entry}`;
  const wrapper = [
    'import { __run } from "vitest";',
    `import ${JSON.stringify(entrySpec)};`,
    "export const run = (options) => __run(options);",
    ""
  ].join("\n");
  const result = await esbuild.build({
    stdin: { contents: wrapper, resolveDir: "/", sourcefile: "cell-test-entry.ts", loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: false,
    outfile: "cell-test.js",
    logLevel: "silent",
    plugins: [makePlugin({ cellId, vendorUrls, extraUrls, shimSource })]
  });
  const js = result.outputFiles?.[0]?.text ?? "";
  if (js === "") throw new Error("测试 bundle 为空");
  return { js, warnings: (result.warnings ?? []).map(formatMessage).join("\n") };
}

let queue = Promise.resolve();

async function handle(message) {
  try {
    await initEsbuild();
    const built = await bundleTest(message);
    self.postMessage({ id: message.id, ok: true, js: built.js, log: built.warnings });
  } catch (error) {
    const errors = Array.isArray(error?.errors) ? error.errors : [];
    const log = errors.length > 0 ? errors.map(formatMessage).join("\n") : error?.message ?? String(error);
    self.postMessage({ id: message.id, ok: false, log });
  }
}

self.onmessage = (event) => {
  const message = event.data;
  queue = queue.then(() => handle(message)).catch(() => undefined);
};
