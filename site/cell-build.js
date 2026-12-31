/**
 * Shared helpers for the cell build workers: esbuild-wasm initialization and
 * the read-only OPFS resolver used by both the production host/page build and
 * the browser test build.
 */
import * as esbuild from "/esbuild/esbuild.js";

let ready;
export function initEsbuild() {
  ready ??= esbuild.initialize({ wasmURL: "/esbuild/esbuild.wasm", worker: false });
  return ready;
}

async function opfsRoot() {
  return navigator.storage.getDirectory();
}

export function parts(path) {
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

export async function readCellFile(cellId, path) {
  const segments = parts(path);
  const name = segments[segments.length - 1];
  const dir = await dirHandle(["cells", cellId, ...segments.slice(0, -1)]);
  const handle = await dir.getFileHandle(name);
  return await (await handle.getFile()).text();
}

export async function exists(cellId, path) {
  try {
    await readCellFile(cellId, path);
    return true;
  } catch {
    return false;
  }
}

export function resolveRelative(importer, spec) {
  const base = importer === "" ? "" : importer.split("/").slice(0, -1).join("/");
  return parts(`${base}/${spec}`).join("/");
}

export async function resolveFile(cellId, path) {
  const candidates = [path];
  if (/\.js$/.test(path)) candidates.push(path.replace(/\.js$/, ".ts"), path.replace(/\.js$/, ".tsx"));
  candidates.push(`${path}.ts`, `${path}.tsx`, `${path}.js`, `${path}.jsx`, `${path}/index.ts`, `${path}/index.tsx`, `${path}/index.js`);
  for (const candidate of candidates) {
    if (await exists(cellId, candidate)) return candidate;
  }
  return undefined;
}

export function formatMessage(message) {
  const location = message.location;
  const where = location ? `${location.file ?? ""}:${location.line ?? 0}:${location.column ?? 0} ` : "";
  return `${where}${message.text ?? String(message)}`;
}
