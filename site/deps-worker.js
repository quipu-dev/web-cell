/**
 * Dependency bundling worker: turns an extracted `node_modules/` tree (sent in
 * memory by the cell host) into one ESM chunk per requested package with
 * esbuild-wasm.
 *
 * React and friends stay external and keep the `__VENDOR:` token the site
 * replaces with the cell's vendor blob URLs, so a dependency shares the page's
 * React instance instead of shipping a second one.
 */
import * as esbuild from "./esbuild/esbuild.js";

let ready;
function init() {
  ready ??= esbuild.initialize({ wasmURL: "/esbuild/esbuild.wasm", worker: false });
  return ready;
}

function dirname(path) {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

function normalizePath(path) {
  const out = [];
  for (const part of String(path).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function formatMessage(message) {
  const location = message.location;
  const where = location ? `${location.file ?? ""}:${location.line ?? 0}:${location.column ?? 0} ` : "";
  return `${where}${message.text ?? String(message)}`;
}

function createPlugin(files, externals) {
  const decoder = new TextDecoder();
  const has = (path) => files.has(path);
  const readText = (path) => {
    const value = files.get(path);
    if (typeof value === "string") return value;
    if (value instanceof Uint8Array) return decoder.decode(value);
    throw new Error(`缺少文件 ${path}`);
  };
  const readJson = (path) => JSON.parse(readText(path));

  const CANDIDATES = ["", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".json"];
  const INDEX = ["/index.js", "/index.mjs", "/index.cjs", "/index.jsx", "/index.ts", "/index.tsx", "/index.json"];

  function resolveFile(base) {
    const clean = normalizePath(base);
    if (clean === "") return undefined;
    for (const suffix of CANDIDATES) {
      if (has(clean + suffix)) return clean + suffix;
    }
    for (const suffix of INDEX) {
      if (has(clean + suffix)) return clean + suffix;
    }
    if (has(`${clean}/package.json`)) {
      try {
        const pkg = readJson(`${clean}/package.json`);
        const main = typeof pkg.module === "string" ? pkg.module : typeof pkg.main === "string" ? pkg.main : undefined;
        if (main !== undefined) {
          const hit = resolveFile(`${clean}/${main}`);
          if (hit !== undefined) return hit;
        }
      } catch {
        // unreadable nested package.json: fall through
      }
    }
    return undefined;
  }

  /** Resolve a conditional exports target to a relative path inside the package. */
  function conditions(value) {
    if (value === null || value === undefined) return undefined;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      for (const entry of value) {
        const hit = conditions(entry);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    if (typeof value === "object") {
      const allowed = new Set(["browser", "import", "module", "default", "require"]);
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) continue;
        const hit = conditions(value[key]);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  }

  function resolveExports(pkgDir, exportsField, subpath) {
    if (typeof exportsField === "string" || Array.isArray(exportsField)) {
      if (subpath !== ".") return undefined;
      const target = conditions(exportsField);
      return target === undefined ? undefined : resolveFile(`${pkgDir}/${target}`);
    }
    if (exportsField === null || typeof exportsField !== "object") return undefined;
    const keys = Object.keys(exportsField);
    const hasSubpaths = keys.some((key) => key.startsWith("."));
    if (!hasSubpaths) {
      if (subpath !== ".") return undefined;
      const target = conditions(exportsField);
      return target === undefined ? undefined : resolveFile(`${pkgDir}/${target}`);
    }
    if (Object.prototype.hasOwnProperty.call(exportsField, subpath)) {
      const target = conditions(exportsField[subpath]);
      if (target !== undefined) {
        const hit = resolveFile(`${pkgDir}/${target}`);
        if (hit !== undefined) return hit;
      }
    }
    for (const key of keys) {
      if (!key.startsWith(".")) continue;
      const star = key.indexOf("*");
      if (star < 0) continue;
      const pre = key.slice(0, star);
      const post = key.slice(star + 1);
      if (!subpath.startsWith(pre) || !subpath.endsWith(post)) continue;
      const middle = subpath.slice(pre.length, subpath.length - post.length);
      const target = conditions(exportsField[key]);
      if (target === undefined) continue;
      const hit = resolveFile(`${pkgDir}/${target.replace("*", middle)}`);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  function resolvePackage(specifier) {
    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    const sub = specifier.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
    const pkgDir = `node_modules/${name}`;
    if (!has(`${pkgDir}/package.json`)) return undefined;
    let pkg;
    try {
      pkg = readJson(`${pkgDir}/package.json`);
    } catch {
      return undefined;
    }
    const subpath = sub === "" ? "." : `./${sub}`;
    if (pkg.exports !== undefined) {
      const hit = resolveExports(pkgDir, pkg.exports, subpath);
      if (hit !== undefined) return hit;
      if (sub !== "") return undefined;
    }
    if (sub === "") {
      const fields = [pkg.module, pkg.browser, pkg.main];
      for (const field of fields) {
        if (typeof field !== "string" || field === "") continue;
        const hit = resolveFile(`${pkgDir}/${field}`);
        if (hit !== undefined) return hit;
      }
      return resolveFile(`${pkgDir}/index`);
    }
    return resolveFile(`${pkgDir}/${sub}`);
  }

  return {
    name: "deps-vfs",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") {
          const hit = resolvePackage(args.path);
          return hit !== undefined
            ? { path: hit, namespace: "dep" }
            : { errors: [{ text: `找不到包入口 ${args.path}` }] };
        }
        if (externals.includes(args.path)) return { path: `__VENDOR:${args.path}`, external: true };
        if (args.path.startsWith(".")) {
          const hit = resolveFile(`${dirname(args.importer)}/${args.path}`);
          return hit !== undefined
            ? { path: hit, namespace: "dep" }
            : { errors: [{ text: `找不到 ${args.path}（来自 ${args.importer}）` }] };
        }
        if (args.path.startsWith("/")) {
          return { errors: [{ text: `依赖里不支持绝对路径导入：${args.path}` }] };
        }
        if (args.path.startsWith("node:")) {
          return { errors: [{ text: `浏览器里不能用 Node 内置模块：${args.path}` }] };
        }
        const hit = resolvePackage(args.path);
        if (hit !== undefined) return { path: hit, namespace: "dep" };
        return { errors: [{ text: `依赖不完整：找不到 ${args.path}（来自 ${args.importer}），它可能被声明为 peer/optional 依赖` }] };
      });
      build.onLoad({ filter: /.*/, namespace: "dep" }, (args) => {
        const value = files.get(args.path);
        if (value === undefined) return { errors: [{ text: `缺少文件 ${args.path}` }] };
        const ext = args.path.includes(".") ? args.path.slice(args.path.lastIndexOf(".") + 1).toLowerCase() : "";
        if (typeof value !== "string") {
          return { contents: value, loader: "dataurl" };
        }
        const loader =
          ext === "tsx" ? "tsx" : ext === "ts" ? "ts" : ext === "jsx" ? "jsx" : ext === "json" ? "json" : ext === "css" ? "css" : ext === "txt" ? "text" : "js";
        return { contents: value, loader };
      });
    }
  };
}

async function bundleAll(files, entries, externals) {
  await init();
  const chunks = {};
  for (const entry of entries) {
    let result;
    try {
      result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "esm",
        platform: "browser",
        target: "es2022",
        jsx: "automatic",
        minify: true,
        outdir: "out",
        logLevel: "silent",
        plugins: [createPlugin(files, externals)]
      });
    } catch (error) {
      const errors = Array.isArray(error?.errors) ? error.errors : [];
      const log = errors.length > 0 ? errors.map(formatMessage).join("\n") : error?.message ?? String(error);
      throw new Error(`打包 ${entry} 失败：${log}`);
    }
    const js = (result.outputFiles ?? []).find((file) => file.path.endsWith(".js"))?.text ?? "";
    if (js === "") throw new Error(`打包 ${entry} 没有产出 JS`);
    chunks[entry] = js;
  }
  return chunks;
}

self.onmessage = async (event) => {
  const { id, entries, files, externals } = event.data;
  try {
    const map = new Map(files);
    const list = Array.isArray(externals) ? externals : [];
    const chunks = await bundleAll(map, entries, list);
    self.postMessage({ id, ok: true, chunks });
  } catch (error) {
    self.postMessage({ id, ok: false, log: error?.message ?? String(error) });
  }
};
