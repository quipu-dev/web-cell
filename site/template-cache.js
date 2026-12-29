/**
 * Versioned template snapshots in OPFS.
 *
 * A new cell is copied from a locally cached, complete template snapshot.
 * The site's build manifest names every file by a version (a hash of all
 * copied files) and a per-file SHA-256; the cache verifies downloads before
 * making a version current. Auto-checking a newer manifest never downloads it:
 * the settings page asks for confirmation, except for the first snapshot,
 * which is prefetched so the first creation already works offline.
 */
import * as opfs from "./opfs.js";

const CACHE_ROOT = "system/template";
const POINTER = `${CACHE_ROOT}/current.json`;
const COMPLETE = ".complete";
const VERSION_PATTERN = /^[0-9a-f]{16,64}$/;
const CONCURRENCY = 6;

/** A download currently writing the cache; multiple callers share it. */
let pendingDownload = null;

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function safeRelativePath(raw) {
  if (typeof raw !== "string") throw new Error("模板清单里的路径不是字符串");
  const path = raw.replace(/\\/g, "/");
  if (path === "" || path.startsWith("/") || path.includes(":")) throw new Error(`模板清单里的路径不合法：${raw}`);
  const parts = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." || part === COMPLETE) throw new Error(`模板清单里的路径不合法：${raw}`);
    parts.push(part);
  }
  if (parts.length === 0) throw new Error(`模板清单里的路径不合法：${raw}`);
  return parts.join("/");
}

function parseManifest(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("模板清单不是 JSON 对象");
  const version = typeof raw.version === "string" ? raw.version : "";
  if (!VERSION_PATTERN.test(version)) throw new Error("模板清单缺少合法版本");
  if (!Array.isArray(raw.files) || raw.files.length === 0) throw new Error("模板清单没有文件");
  const files = [];
  const seen = new Set();
  for (const entry of raw.files) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error("模板清单条目不是对象");
    const path = safeRelativePath(entry.path);
    if (seen.has(path)) throw new Error(`模板清单重复文件：${path}`);
    const url = typeof entry.url === "string" ? entry.url : "";
    if (!url.startsWith("/") || url.startsWith("//")) throw new Error(`模板清单里的 URL 不合法：${String(entry.url)}`);
    const sha256 = typeof entry.sha256 === "string" ? entry.sha256 : "";
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`模板清单缺少 ${path} 的 sha256`);
    seen.add(path);
    files.push({ path, url, sha256 });
  }
  return { version, files };
}

async function fetchManifest() {
  const response = await fetch("/template-manifest.json", { cache: "no-store" });
  if (!response.ok) throw new Error(`读取模板清单失败（HTTP ${response.status}）`);
  return parseManifest(await response.json());
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let out = "";
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, "0");
  return out;
}

async function readPointer() {
  try {
    const parsed = JSON.parse(await opfs.readText(POINTER));
    if (parsed !== null && typeof parsed === "object" && typeof parsed.version === "string" && VERSION_PATTERN.test(parsed.version)) {
      return parsed.version;
    }
  } catch {
    // missing or corrupt pointer: fall back to scanning complete snapshots
  }
  return null;
}

async function isComplete(version) {
  try {
    return await opfs.exists(`${CACHE_ROOT}/${version}/${COMPLETE}`);
  } catch {
    return false;
  }
}

/** The complete snapshot used by creation, or null before the first download. */
export async function cachedTemplateVersion() {
  const pointer = await readPointer();
  if (pointer !== null && (await isComplete(pointer))) return pointer;
  let entries = [];
  try {
    entries = await opfs.list(CACHE_ROOT);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.kind !== "dir" || !VERSION_PATTERN.test(entry.name)) continue;
    if (await isComplete(entry.name)) return entry.name;
  }
  return null;
}

/** Read one whole snapshot into memory so an update cannot change it midway. */
export async function readCachedTemplate() {
  const version = await cachedTemplateVersion();
  if (version === null) return null;
  const files = [];
  const walk = async (prefix, relative) => {
    for (const entry of await opfs.list(prefix)) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.kind === "dir") await walk(`${prefix}/${entry.name}`, child);
      else if (entry.name !== COMPLETE) files.push([child, await opfs.readBytes(`${prefix}/${entry.name}`)]);
    }
  };
  try {
    await walk(`${CACHE_ROOT}/${version}`, "");
  } catch {
    return null;
  }
  return { version, files };
}

/** One small request: tells the settings page whether a newer version exists. */
export async function templateStatus() {
  const cachedVersion = await cachedTemplateVersion();
  const status = { cachedVersion, latestVersion: null, updateAvailable: false, error: null };
  try {
    const manifest = await fetchManifest();
    status.latestVersion = manifest.version;
    status.updateAvailable = cachedVersion !== null && cachedVersion !== manifest.version;
  } catch (error) {
    status.error = messageOf(error);
  }
  return status;
}

async function cleanupOld(version, previous) {
  const keep = new Set([version]);
  if (previous !== null && previous !== undefined) keep.add(previous);
  let entries = [];
  try {
    entries = await opfs.list(CACHE_ROOT);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.kind !== "dir" || !VERSION_PATTERN.test(entry.name) || keep.has(entry.name)) continue;
    await opfs.remove(`${CACHE_ROOT}/${entry.name}`).catch(() => undefined);
  }
}

async function downloadVersion(manifest, onProgress) {
  if (pendingDownload !== null) {
    if (pendingDownload.version === manifest.version) {
      if (onProgress) {
        pendingDownload.listeners.add(onProgress);
        if (pendingDownload.state.last !== null) {
          const last = pendingDownload.state.last;
          queueMicrotask(() => {
            try {
              onProgress(last);
            } catch {
              // a detached page's progress callback must not break the download
            }
          });
        }
      }
      return pendingDownload.promise;
    }
    await pendingDownload.promise.catch(() => undefined);
    return downloadVersion(manifest, onProgress);
  }

  const listeners = new Set();
  if (onProgress) listeners.add(onProgress);
  const state = { last: null };
  const total = manifest.files.length;
  const report = (progress) => {
    state.last = progress;
    for (const listener of [...listeners]) {
      try {
        listener(progress);
      } catch {
        // see above: one dead UI must not fail the cache write
      }
    }
  };
  const entry = { version: manifest.version, listeners, state, promise: null };
  pendingDownload = entry;
  const run = async () => {
    const previous = await cachedTemplateVersion().catch(() => null);
    const staging = `${CACHE_ROOT}/.staging-${manifest.version}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      let done = 0;
      let next = 0;
      const runners = Array.from({ length: Math.min(CONCURRENCY, total) }, async () => {
        for (;;) {
          const index = next++;
          if (index >= total) return;
          const file = manifest.files[index];
          const response = await fetch(file.url, { cache: "no-store" });
          if (!response.ok) throw new Error(`下载模板失败（HTTP ${response.status}）：${file.url}`);
          const bytes = new Uint8Array(await response.arrayBuffer());
          if ((await sha256Hex(bytes)) !== file.sha256) throw new Error(`模板文件校验失败：${file.path}`);
          await opfs.writeBytes(`${staging}/${file.path}`, bytes);
          done += 1;
          report({ phase: "download", done, total });
        }
      });
      await Promise.all(runners);
      await opfs.writeText(`${staging}/${COMPLETE}`, `${JSON.stringify({ version: manifest.version, files: total })}\n`);
      const final = `${CACHE_ROOT}/${manifest.version}`;
      if (!(await isComplete(manifest.version))) {
        if (await opfs.exists(final)) await opfs.remove(final).catch(() => undefined);
        try {
          await opfs.move(staging, final);
        } catch (error) {
          // Another tab may have completed the same version while we wrote it.
          if (!(await isComplete(manifest.version))) throw error;
          await opfs.remove(staging).catch(() => undefined);
        }
      } else {
        await opfs.remove(staging).catch(() => undefined);
      }
      await opfs.writeText(POINTER, `${JSON.stringify({ version: manifest.version })}\n`);
      await cleanupOld(manifest.version, previous);
      return { version: manifest.version, downloaded: true };
    } catch (error) {
      await opfs.remove(staging).catch(() => undefined);
      throw error;
    }
  };
  entry.promise = run().finally(() => {
    if (pendingDownload === entry) pendingDownload = null;
  });
  return entry.promise;
}

/**
 * Ensure the first snapshot exists. An existing snapshot is never replaced
 * here: updates wait for the settings page's explicit confirmation.
 */
export async function prefetchTemplate(onProgress) {
  const cached = await cachedTemplateVersion();
  if (cached !== null) return { version: cached, downloaded: false };
  const manifest = await fetchManifest();
  return await downloadVersion(manifest, onProgress);
}

/** Download the version the build currently serves; the reader confirmed it. */
export async function installTemplateUpdate(onProgress) {
  const manifest = await fetchManifest();
  const cached = await cachedTemplateVersion();
  if (cached === manifest.version) return { version: cached, downloaded: false };
  return await downloadVersion(manifest, onProgress);
}

/** Write a cell tree from the local snapshot (downloading the first one if needed). */
export async function materializeTemplate(base, onProgress) {
  let snapshot = await readCachedTemplate();
  if (snapshot === null) {
    await prefetchTemplate(onProgress);
    snapshot = await readCachedTemplate();
  }
  if (snapshot === null) throw new Error("模板缓存不可用");
  const total = snapshot.files.length;
  let done = 0;
  let next = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, total) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= total) return;
      const [path, bytes] = snapshot.files[index];
      await opfs.writeBytes(`${base}/${path}`, bytes);
      done += 1;
      onProgress?.({ phase: "write", done, total });
    }
  });
  await Promise.all(runners);
  return { version: snapshot.version, files: total };
}
