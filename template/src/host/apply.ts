/**
 * Validation and adoption for `apply`:
 *  - stage/shell import boundaries, host/page isolation and the token-only
 *    stylesheet rule;
 *  - the TypeScript build of the host and page entries (delegated to the
 *    site's esbuild-wasm worker);
 *  - unchanged short-circuit, then a source snapshot under `generations/<n>/`
 *    (the last three are kept);
 *  - installation of the new generation through the site runtime;
 *  - a line in `data/run.log`.
 */
import { Vfs } from "./vfs.js";
import { parseDependencies } from "./deps.js";
import type { CellCtx } from "./ctx.js";
import type { ApplyResult } from "../contract.js";

const SHELL_BARE = /^(react|react-dom|react-markdown|remark-gfm)(\/|$)/;
const STAGE_BARE = /^(react|react-dom)(\/|$)/;

async function walk(vfs: Vfs, dir: string): Promise<string[]> {
  let entries: { name: string; kind: string }[];
  try {
    entries = await vfs.list(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (entry.kind === "dir") files.push(...(await walk(vfs, path)));
    else files.push(path);
  }
  return files;
}

function importsOf(text: string): string[] {
  const found = new Set<string>();
  const statement = /^[ \t]*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s*)?["']([^"']+)["']/gm;
  for (const match of text.matchAll(statement)) found.add(match[1]!);
  const dynamicImport = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of text.matchAll(dynamicImport)) found.add(match[1]!);
  return [...found];
}

function resolvesInside(specifier: string, file: string, dir: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const base = file.slice(0, file.lastIndexOf("/"));
  const parts = `${base}/${specifier}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return false;
      out.pop();
    } else out.push(part);
  }
  const resolved = out.join("/");
  return resolved === dir || resolved.startsWith(`${dir}/`);
}

async function installedPackages(vfs: Vfs): Promise<Set<string>> {
  try {
    return new Set(Object.keys(parseDependencies(await vfs.readText("deps.json")).packages));
  } catch {
    return new Set();
  }
}

/**
 * Import specifiers that survive type erasure. `import type` / `export type`
 * and a brace list of only `type X` specifiers do not cross the host/page
 * boundary at runtime.
 */
function runtimeImportsOf(text: string): string[] {
  const found = new Set<string>();
  const declaration = /(?:^|\n)[ \t]*(?:import|export)\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(declaration)) {
    const clause = match[1]!;
    if (/^type\b/.test(clause)) continue;
    if (/^\{\s*(?:type\s+[\w$]+(?:\s+as\s+[\w$]+)?\s*,?\s*)+\}$/.test(clause)) continue;
    found.add(match[2]!);
  }
  for (const match of text.matchAll(/\bimport\s+["']([^"']+)["']/g)) found.add(match[1]!);
  for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) found.add(match[1]!);
  return [...found];
}

export async function checkBoundary(vfs: Vfs): Promise<string[]> {
  const violations: string[] = [];
  const installed = await installedPackages(vfs);

  for (const file of await walk(vfs, "src/shell")) {
    if (!/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    const text = await vfs.readText(file);
    for (const specifier of importsOf(text)) {
      if (specifier.startsWith(".")) {
        if (!resolvesInside(specifier, file, "src/shell")) violations.push(`${file}: 越出 src/shell 的导入 ${specifier}`);
      } else if (!SHELL_BARE.test(specifier) && !installed.has(specifier)) {
        violations.push(`${file}: shell 不能导入 ${specifier}`);
      }
    }
  }

  for (const file of await walk(vfs, "src/stage")) {
    if (!/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    const text = await vfs.readText(file);
    for (const specifier of importsOf(text)) {
      if (specifier.startsWith(".")) {
        if (!resolvesInside(specifier, file, "src/stage")) violations.push(`${file}: 越出 src/stage 的导入 ${specifier}`);
      } else if (!STAGE_BARE.test(specifier) && !installed.has(specifier)) {
        violations.push(`${file}: stage 不能导入 ${specifier}`);
      }
    }
  }

  for (const file of await walk(vfs, "src/ui")) {
    if (!/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    const text = await vfs.readText(file);
    for (const specifier of runtimeImportsOf(text)) {
      if (specifier.startsWith(".")) {
        if (resolvesInside(specifier, file, "src/host")) {
          violations.push(`${file}: 页面不能运行时导入宿主 ${specifier}`);
        }
      }
    }
  }

  for (const file of await walk(vfs, "src/host")) {
    if (!/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    const text = await vfs.readText(file);
    for (const specifier of runtimeImportsOf(text)) {
      if (!specifier.startsWith(".")) continue;
      for (const dir of ["src/ui", "src/shell", "src/stage"]) {
        if (resolvesInside(specifier, file, dir)) violations.push(`${file}: 宿主不能运行时导入页面 ${specifier}`);
      }
    }
  }

  let tokens = "";
  try {
    tokens = await vfs.readText("src/ui/tokens.css");
  } catch {
    violations.push("缺少 src/ui/tokens.css");
  }
  let shellCss = "";
  try {
    shellCss = await vfs.readText("src/shell/shell.css");
  } catch {
    // the shell may not ship a stylesheet
  }
  if (shellCss !== "" && tokens !== "") {
    const defined = new Set([...tokens.matchAll(/--([a-z0-9-]+)\s*:/gi)].map((m) => `--${m[1]}`));
    if (/^:root\s*\{/m.test(shellCss)) violations.push("src/shell/shell.css 不能定义 :root");
    const own = [...shellCss.matchAll(/--([a-z0-9-]+)\s*:/gi)].map((m) => `--${m[1]}`);
    if (own.length > 0) violations.push(`src/shell/shell.css 不能定义自己的变量：${own.join(", ")}`);
    const used = [...shellCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)]
      .map((m) => m[1]!)
      .filter((name) => !name.startsWith("--cell-"));
    const missing = [...new Set(used)].filter((name) => !defined.has(name));
    if (missing.length > 0) violations.push(`shell.css 用了 tokens.css 没有的变量：${missing.join(", ")}`);
  }

  return violations;
}

export async function snapshotGeneration(vfs: Vfs): Promise<number> {
  let existing: { name: string; kind: string }[] = [];
  try {
    existing = await vfs.list("generations");
  } catch {
    existing = [];
  }
  const numbers = existing
    .filter((entry) => entry.kind === "dir" && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name));
  const next = (numbers.length === 0 ? 0 : Math.max(...numbers)) + 1;
  await vfs.copyTree("src", `generations/${next}/src`);
  try {
    await vfs.writeText(`generations/${next}/AGENTS.md`, await vfs.readText("AGENTS.md"));
  } catch {
    // AGENTS.md is optional
  }
  const keep = new Set([next, next - 1, next - 2]);
  for (const number of numbers) {
    if (!keep.has(number)) await vfs.remove(`generations/${number}`).catch(() => undefined);
  }
  return next;
}

export async function appendRunLog(vfs: Vfs, line: string): Promise<void> {
  let raw = "";
  try {
    raw = await vfs.readText("data/run.log");
  } catch {
    raw = "";
  }
  const next = `${raw}${raw === "" || raw.endsWith("\n") ? "" : "\n"}${new Date().toISOString()} ${line}\n`;
  await vfs.writeText("data/run.log", next.slice(-200_000));
}

export async function applyChanges(vfs: Vfs, ctx: CellCtx, options: { fromTool?: boolean } = {}): Promise<ApplyResult> {
  const violations = await checkBoundary(vfs);
  if (violations.length > 0) {
    await appendRunLog(vfs, `apply boundary failed: ${violations.join("; ")}`);
    return { ok: false, isError: true, text: `边界检查失败，未换代码：\n${violations.join("\n")}` };
  }
  const build = await ctx.buildSource();
  if (!build.ok) {
    await appendRunLog(vfs, `apply build failed: ${build.log.slice(0, 500)}`);
    return { ok: false, isError: true, text: `构建失败，未换代码：\n${build.log}` };
  }
  if (build.changedHost !== true && build.changedPage !== true) {
    await appendRunLog(vfs, "apply unchanged");
    return { ok: true, unchanged: true, text: `构建结果与当前代码一致，没有换代码。\n${build.log}`.trim() };
  }
  const generation = await snapshotGeneration(vfs);
  const installed = await ctx.installGeneration({ fromTool: options.fromTool === true });
  if (!installed.ok) {
    await appendRunLog(vfs, `apply install failed: ${installed.text ?? "unknown"}`);
    return { ok: false, isError: true, text: `新代码加载失败，旧代码继续服务：\n${installed.text ?? "未知错误"}` };
  }
  await appendRunLog(vfs, `apply ok generation=${generation}`);
  const added = installed.addedTools ?? [];
  const removed = installed.removedTools ?? [];
  const changes = [
    added.length === 0 ? "" : `新增工具：${added.join("、")}`,
    removed.length === 0 ? "" : `移除工具：${removed.join("、")}`
  ].filter((line) => line !== "");
  const hostLine =
    installed.hostChanged === true
      ? options.fromTool === true
        ? "宿主已热替换；本步结束后这个回合交给新宿主继续，下一次模型请求使用新工具与更新的上下文。"
        : "宿主已热替换；下一个回合使用新工具与更新的上下文。"
      : "宿主未变化。";
  const pageLine =
    installed.pageChanged === true
      ? "页面有新构建，已提示读者就地更新；不会自动整页刷新。"
      : "页面未变化。";
  const text = [
    `构建成功（generation ${generation}）。`,
    hostLine,
    pageLine,
    ...changes,
    installed.tools === undefined || installed.tools.length === 0 ? "" : `当前工具：${installed.tools.join("、")}`,
    build.log
  ]
    .filter((line) => line !== "")
    .join("\n");
  return {
    ok: true,
    text,
    handoff: options.fromTool === true && installed.hostChanged === true,
    revision: installed.revision,
    ...(installed.tools === undefined ? {} : { tools: installed.tools }),
    ...(added.length === 0 ? {} : { addedTools: added }),
    ...(removed.length === 0 ? {} : { removedTools: removed }),
    hostChanged: installed.hostChanged === true,
    pageChanged: installed.pageChanged === true
  };
}
