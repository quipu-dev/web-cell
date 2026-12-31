/**
 * Per-cell build artifact cache in OPFS.
 *
 * One record holds the latest successful host/page build for a cell. Its raw
 * artifacts still contain `__CELL_IMPORT:` tokens; the boot layer resolves
 * them with the current vendor and dependency URLs every time it loads the
 * record. The key covers every file under `src/` (including tests, so adding
 * a file that shadows an import cannot reuse an old graph), the set of bare
 * specifiers the build may import, and the generated build runtime version.
 */
import * as opfs from "./opfs.js";
import { BUILD_RUNTIME_VERSION } from "./build-runtime.js";
import { renderCellImports } from "./build-tokens.js";

const CACHE_ROOT = "system/build-cache";
const RECORD_VERSION = 1;
const KEY_PREFIX = "cell-build-key-v1";
const encoder = new TextEncoder();

function recordPath(cellId) {
  return `${CACHE_ROOT}/${encodeURIComponent(String(cellId))}.json`;
}

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function pushText(parts, text) {
  parts.push(encoder.encode(text), new Uint8Array([0]));
}

function joinParts(parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Deterministic key for one cell build. `entries` is `[path, bytes]` pairs as
 * read from OPFS; `bindings` is the set of bare specifiers the build may
 * resolve. The runtime version changes when the compiler, resolver, token
 * format or record shape changes.
 */
export async function hashBuildInputs(entries, bindings, runtimeVersion = BUILD_RUNTIME_VERSION) {
  const files = [...entries].sort((left, right) => comparePaths(String(left[0]), String(right[0])));
  const specifiers = [...bindings].map(String).sort(comparePaths);
  const parts = [];
  pushText(parts, KEY_PREFIX);
  pushText(parts, String(runtimeVersion));
  pushText(parts, String(files.length));
  for (const [path, bytes] of files) {
    pushText(parts, String(path));
    parts.push(bytes, new Uint8Array([0]));
  }
  pushText(parts, String(specifiers.length));
  for (const specifier of specifiers) pushText(parts, specifier);
  const digest = await crypto.subtle.digest("SHA-256", joinParts(parts));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function cellBuildInputKey(cellId, bindingNames) {
  const files = await opfs.readTreeBytes(`cells/${cellId}/src`);
  return await hashBuildInputs(files, bindingNames, BUILD_RUNTIME_VERSION);
}

function parseRecord(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.version !== RECORD_VERSION) return null;
  if (typeof value.key !== "string" || value.key === "") return null;
  if (typeof value.host !== "string" || value.host === "" || typeof value.page !== "string" || value.page === "") return null;
  return {
    key: value.key,
    host: value.host,
    page: value.page,
    css: typeof value.css === "string" ? value.css : "",
    log: typeof value.log === "string" ? value.log : ""
  };
}

export async function readCellBuild(cellId, key) {
  let text;
  try {
    text = await opfs.readText(recordPath(cellId));
  } catch {
    return null;
  }
  const record = parseRecord(text);
  if (record === null) {
    await removeCellBuild(cellId);
    return null;
  }
  return record.key === key ? record : null;
}

export async function writeCellBuild(cellId, key, build) {
  const target = recordPath(cellId);
  const temp = `${CACHE_ROOT}/.${encodeURIComponent(String(cellId))}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  const record = {
    version: RECORD_VERSION,
    key,
    host: String(build.host),
    page: String(build.page),
    css: String(build.css ?? ""),
    log: String(build.log ?? "")
  };
  await opfs.writeText(temp, JSON.stringify(record));
  try {
    await opfs.remove(target).catch(() => undefined);
    await opfs.move(temp, target);
  } catch (error) {
    await opfs.remove(temp).catch(() => undefined);
    throw error;
  }
}

export async function removeCellBuild(cellId) {
  try {
    await opfs.remove(recordPath(cellId));
  } catch {
    // absent or already removed
  }
}

export function renderCellBuild(build, bindings) {
  return {
    host: renderCellImports(build.host, bindings),
    page: renderCellImports(build.page, bindings),
    css: renderCellImports(build.css ?? "", bindings)
  };
}
