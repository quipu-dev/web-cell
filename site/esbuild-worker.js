/**
 * Build worker: bundles the host entry (`cells/<id>/src/host/main.ts`) and the
 * page entry (`cells/<id>/src/ui/main.tsx`) with esbuild-wasm, reading the
 * cell's files straight from OPFS. Bare imports become stable tokens; the page
 * binds those tokens to its current vendor/dependency blob URLs before
 * importing, so every generation shares one React instance and a cached
 * artifact is not tied to one page load.
 */
import * as esbuild from "/esbuild/esbuild.js";
import { cellImportToken } from "/build-tokens.js";
import {
  formatMessage,
  initEsbuild,
  readCellFile,
  resolveFile,
  resolveRelative
} from "/cell-build.js";

self.onmessage = async (event) => {
  const { id, cellId, vendorUrls } = event.data;
  try {
    await initEsbuild();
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
          if (Object.prototype.hasOwnProperty.call(vendorUrls, args.path)) {
            return { path: cellImportToken(args.path), external: true };
          }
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
