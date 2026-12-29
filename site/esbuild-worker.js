/**
 * Build worker: bundles the host entry (`cells/<id>/src/host/main.ts`) and the
 * page entry (`cells/<id>/src/ui/main.tsx`) with esbuild-wasm, reading the
 * cell's files straight from OPFS. Bare imports resolve to the cell's
 * prebundled vendor blob URLs (passed in by the page), so every generation
 * shares one React instance.
 */
import * as esbuild from "/esbuild/esbuild.js";

let ready;
function init() {
  ready ??= esbuild.initialize({ wasmURL: "/esbuild/esbuild.wasm", worker: false });
  return ready;
}

async function opfsRoot() {
  return navigator.storage.getDirectory();
}

function parts(path) {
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

async function dirHandle(segments) {
  let dir = await opfsRoot();
  for (const segment of segments) dir = await dir.getDirectoryHandle(segment);
  return dir;
}

async function readCellFile(cellId, path) {
  const segments = parts(path);
  const name = segments[segments.length - 1];
  const dir = await dirHandle(["cells", cellId, ...segments.slice(0, -1)]);
  const handle = await dir.getFileHandle(name);
  return await (await handle.getFile()).text();
}

async function exists(cellId, path) {
  try {
    await readCellFile(cellId, path);
    return true;
  } catch {
    return false;
  }
}

function resolveRelative(importer, spec) {
  const base = importer === "" ? "" : importer.split("/").slice(0, -1).join("/");
  return parts(`${base}/${spec}`).join("/");
}

async function resolveFile(cellId, path) {
  const candidates = [path];
  if (/\.js$/.test(path)) candidates.push(path.replace(/\.js$/, ".ts"), path.replace(/\.js$/, ".tsx"));
  candidates.push(`${path}.ts`, `${path}.tsx`, `${path}.js`, `${path}.jsx`, `${path}/index.ts`, `${path}/index.tsx`, `${path}/index.js`);
  for (const candidate of candidates) {
    if (await exists(cellId, candidate)) return candidate;
  }
  return undefined;
}

function formatMessage(message) {
  const location = message.location;
  const where = location ? `${location.file ?? ""}:${location.line ?? 0}:${location.column ?? 0} ` : "";
  return `${where}${message.text ?? String(message)}`;
}

self.onmessage = async (event) => {
  const { id, cellId, vendorUrls } = event.data;
  try {
    await init();
    const plugin = {
      name: "cell-vfs",
      setup(build) {
        build.onResolve({ filter: /.*/ }, async (args) => {
          if (args.kind === "entry-point") {
            const resolved = await resolveFile(cellId, args.path);
            return resolved ? { path: resolved, namespace: "cell" } : { errors: [{ text: `找不到入口 ${args.path}` }] };
          }
          if (args.path.startsWith(".")) {
            const resolved = await resolveFile(cellId, resolveRelative(args.importer, args.path));
            return resolved ? { path: resolved, namespace: "cell" } : { errors: [{ text: `找不到 ${args.path}（来自 ${args.importer}）` }] };
          }
          if (args.path.startsWith("/")) {
            const resolved = await resolveFile(cellId, args.path.slice(1));
            return resolved ? { path: resolved, namespace: "cell" } : { errors: [{ text: `找不到 ${args.path}` }] };
          }
          const url = vendorUrls[args.path];
          if (url) return { path: url, external: true };
          return {
            errors: [
              {
                text: `未安装的依赖：${args.path}（内置支持 react、react-dom、react-markdown、remark-gfm；其他包用 deps 工具安装后再 apply）`
              }
            ]
          };
        });
        build.onLoad({ filter: /.*/, namespace: "cell" }, async (args) => {
          const text = await readCellFile(cellId, args.path);
          const ext = args.path.split(".").pop();
          const loader = ext === "tsx" ? "tsx" : ext === "ts" ? "ts" : ext === "css" ? "css" : ext === "jsx" ? "jsx" : "js";
          return { contents: text, loader };
        });
      }
    };
    const result = await esbuild.build({
      entryPoints: { host: "src/host/main.ts", page: "src/ui/main.tsx" },
      entryNames: "[name]",
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      jsx: "automatic",
      minify: true,
      sourcemap: "inline",
      outdir: "out",
      logLevel: "silent",
      plugins: [plugin]
    });
    const files = result.outputFiles ?? [];
    const byName = (name, ext) => files.find((file) => file.path.endsWith(`/${name}.${ext}`))?.text ?? "";
    const host = byName("host", "js");
    const page = byName("page", "js");
    const css = byName("page", "css");
    const warnings = (result.warnings ?? []).map(formatMessage).join("\n");
    if (host === "" || page === "") {
      self.postMessage({ id, ok: false, log: `构建没有产出宿主或页面 JS\n${warnings}` });
      return;
    }
    self.postMessage({ id, ok: true, host, page, css, log: warnings });
  } catch (error) {
    const errors = Array.isArray(error?.errors) ? error.errors : [];
    const log = errors.length > 0 ? errors.map(formatMessage).join("\n") : error?.message ?? String(error);
    self.postMessage({ id, ok: false, log });
  }
};
