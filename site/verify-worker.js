/**
 * Type-check worker: runs the TypeScript classic compiler (`tsc --noEmit`) on
 * a cell's `src/` tree inside the browser. The compiler, its libs and the
 * React type packages are site static assets under `/ts/`; cell sources are
 * read from OPFS. Installed dependencies (`deps.json`) and the vendored
 * markdown packages are declared as ambient modules, so verify checks the
 * cell's own code without needing npm's type trees.
 *
 * Classic worker (not module): the TypeScript compiler is a global script
 * loaded with `importScripts`.
 */
let tsApi = null;
let libFiles = null;
let typeFiles = null;

function ensureCompiler() {
  if (tsApi !== null) return;
  importScripts("/ts/typescript.js");
  tsApi = self.ts;
  if (!tsApi || typeof tsApi.createProgram !== "function") throw new Error("TypeScript 编译器加载失败");
}

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`读取 ${url} 失败：HTTP ${response.status}`);
  return await response.text();
}

async function loadAssets() {
  if (libFiles !== null && typeFiles !== null) return;
  const [libManifest, typesManifest] = await Promise.all([
    fetch("/ts/lib-manifest.json").then((response) => response.json()),
    fetch("/ts/types-manifest.json").then((response) => response.json())
  ]);
  const [libs, types] = await Promise.all([
    Promise.all((libManifest.files ?? []).map(async (name) => [name, await fetchText(`/ts/lib/${name}`)])),
    Promise.all((typesManifest.files ?? []).map(async (name) => [name, await fetchText(`/ts/types/${name}`)]))
  ]);
  libFiles = new Map(libs);
  typeFiles = new Map(types);
}

async function cellDir(cellId) {
  let dir = await navigator.storage.getDirectory();
  for (const part of ["cells", cellId]) dir = await dir.getDirectoryHandle(part);
  return dir;
}

async function readCellSources(cellId) {
  const sources = new Map();
  let dir;
  try {
    dir = await (await cellDir(cellId)).getDirectoryHandle("src");
  } catch {
    return sources;
  }
  const walk = async (handle, prefix) => {
    for await (const [name, entry] of handle.entries()) {
      const path = `${prefix}/${name}`;
      if (entry.kind === "directory") {
        await walk(entry, path);
      } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        sources.set(path, await (await entry.getFile()).text());
      }
    }
  };
  await walk(dir, "src");
  return sources;
}

async function readInstalledDeps(cellId) {
  try {
    const dir = await cellDir(cellId);
    const file = await (await dir.getFileHandle("deps.json")).getFile();
    const parsed = JSON.parse(await file.text());
    const packages = parsed?.packages;
    if (packages === null || typeof packages !== "object") return [];
    return Object.keys(packages);
  } catch {
    return [];
  }
}

/** Types for the vendored packages that ship no usable browser type tree here. */
const PACKAGE_SHIMS = `declare module "react-markdown" {
  import type { ComponentType, ReactNode } from "react";
  const Markdown: ComponentType<{
    children?: ReactNode;
    remarkPlugins?: unknown[];
    components?: Record<string, ComponentType<any>>;
  }>;
  export default Markdown;
}
declare module "remark-gfm" {
  const plugin: unknown;
  export default plugin;
}
`;

/** Vendored specifiers whose types come from /ts/types/. */
const BARE_TYPES = {
  react: "react/index.d.ts",
  "react/jsx-runtime": "react/jsx-runtime.d.ts",
  "react/jsx-dev-runtime": "react/jsx-dev-runtime.d.ts",
  "react-dom": "react-dom/index.d.ts",
  "react-dom/client": "react-dom/client.d.ts",
  csstype: "csstype/index.d.ts"
};

async function verifyCell(cellId) {
  ensureCompiler();
  await loadAssets();
  const sources = await readCellSources(cellId);
  const installed = await readInstalledDeps(cellId);

  const files = new Map(sources);
  for (const [path, text] of typeFiles) files.set(path, text);
  files.set("shims/packages.d.ts", PACKAGE_SHIMS);
  if (installed.length > 0) {
    files.set(
      "shims/deps.d.ts",
      `${installed.map((name) => `declare module ${JSON.stringify(name)};`).join("\n")}\n`
    );
  }

  function resolveRelative(containingFile, name) {
    const baseDir = containingFile.includes("/") ? containingFile.slice(0, containingFile.lastIndexOf("/")) : "";
    const parts = [];
    for (const part of `${baseDir}/${name}`.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    const base = parts.join("/");
    const candidates = [
      base,
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.d.ts`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
      `${base}/index.d.ts`
    ];
    for (const candidate of candidates) {
      if (files.has(candidate)) return candidate;
    }
    return undefined;
  }

  function resolveModule(name, containingFile) {
    if (name.startsWith(".")) {
      const hit = resolveRelative(containingFile, name);
      return hit === undefined ? undefined : { resolvedFileName: hit, isExternalLibraryImport: false };
    }
    const typePath = BARE_TYPES[name];
    if (typePath !== undefined && files.has(typePath)) {
      return { resolvedFileName: typePath, isExternalLibraryImport: true };
    }
    // Installed deps and unknown bare modules fall through to ambient shims.
    return undefined;
  }

  const options = {
    target: tsApi.ScriptTarget.ES2022,
    module: tsApi.ModuleKind.ESNext,
    moduleResolution: tsApi.ModuleResolutionKind.Bundler,
    jsx: tsApi.JsxEmit.ReactJSX,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts", "lib.dom.asynciterable.d.ts"],
    strict: true,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    types: []
  };

  const host = {
    getSourceFile(fileName, languageVersion) {
      let text = files.get(fileName);
      if (text === undefined) text = libFiles.get(fileName);
      if (text === undefined) return undefined;
      return tsApi.createSourceFile(fileName, text, languageVersion, true);
    },
    writeFile() {},
    getDefaultLibFileName(o) {
      return tsApi.getDefaultLibFileName({ ...o, target: tsApi.ScriptTarget.ES2022 });
    },
    useCaseSensitiveFileNames() {
      return true;
    },
    getCanonicalFileName(fileName) {
      return fileName;
    },
    getCurrentDirectory() {
      return "";
    },
    getNewLine() {
      return "\n";
    },
    fileExists(fileName) {
      return files.has(fileName) || libFiles.has(fileName);
    },
    readFile(fileName) {
      return files.get(fileName) ?? libFiles.get(fileName);
    },
    resolveModuleNames(moduleNames, containingFile) {
      return moduleNames.map((name) => resolveModule(name, containingFile));
    }
  };

  const roots = [...sources.keys()].sort();
  roots.push("shims/packages.d.ts");
  if (installed.length > 0) roots.push("shims/deps.d.ts");

  const program = tsApi.createProgram({ rootNames: roots, options, host });
  const errors = tsApi.getPreEmitDiagnostics(program).map((diagnostic) => {
    const message = tsApi.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    if (!diagnostic.file) return { file: "", line: 0, column: 0, code: diagnostic.code, message };
    const position = diagnostic.start ?? 0;
    const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(position);
    return {
      file: diagnostic.file.fileName,
      line: line + 1,
      column: character + 1,
      code: diagnostic.code,
      message
    };
  });
  return { checked: sources.size, errors };
}

self.onmessage = async (event) => {
  const { id, cellId } = event.data;
  try {
    const result = await verifyCell(cellId);
    self.postMessage({ id, ok: true, files: result.checked, errors: result.errors });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error && error.message ? error.message : String(error) });
  }
};
