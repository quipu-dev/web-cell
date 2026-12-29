/**
 * Validation and adoption for `apply`:
 *  - stage/shell import boundaries and the token-only stylesheet rule;
 *  - the TypeScript build (delegated to the site's esbuild-wasm worker);
 *  - a source snapshot under `generations/<n>/` (the last three are kept);
 *  - a line in `data/run.log`.
 */
import { Vfs } from "./vfs.js";
import { parseDependencies } from "./deps.js";
import type { CellCtx } from "./ctx.js";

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

export async function applyChanges(vfs: Vfs, ctx: CellCtx): Promise<{ ok: boolean; text: string }> {
  const violations = await checkBoundary(vfs);
  if (violations.length > 0) {
    await appendRunLog(vfs, `apply boundary failed: ${violations.join("; ")}`);
    return { ok: false, text: `边界检查失败，未换代码：\n${violations.join("\n")}` };
  }
  const build = await ctx.buildSource();
  if (!build.ok) {
    await appendRunLog(vfs, `apply build failed: ${build.log.slice(0, 500)}`);
    return { ok: false, text: `构建失败，未换代码：\n${build.log}` };
  }
  const generation = await snapshotGeneration(vfs);
  await appendRunLog(vfs, `apply ok generation=${generation}`);
  return { ok: true, text: `构建成功（generation ${generation}），本回合结束后切换到新代码。\n${build.log}`.trim() };
}
