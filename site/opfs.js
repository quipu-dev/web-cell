/** OPFS helpers for the site's boot layer (site pages, file browser, cell loader). */

import { entryNameError, splitPath } from "./files/paths.js";

const encoder = new TextEncoder();

function assertEntryName(name) {
  const error = entryNameError(name);
  if (error !== null) throw new Error(error);
}

function isNotFound(error) {
  return error?.name === "NotFoundError";
}

function abortError() {
  const error = new Error("操作已取消");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

async function rootDir() {
  return navigator.storage.getDirectory();
}

async function dirOf(parts, create = false) {
  let dir = await rootDir();
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

function toBytes(data) {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("只能写入字符串、二进制数据或 Blob");
}

async function statInDirectory(dir, name) {
  let fileError = null;
  try {
    const handle = await dir.getFileHandle(name);
    const file = await handle.getFile();
    return { kind: "file", size: file.size, mtime: file.lastModified };
  } catch (error) {
    fileError = error;
  }
  try {
    await dir.getDirectoryHandle(name);
    return { kind: "dir" };
  } catch (error) {
    if (isNotFound(error) && (isNotFound(fileError) || fileError?.name === "TypeMismatchError")) throw error;
    throw fileError ?? error;
  }
}

/**
 * Write one entry. Bytes are copied as-is (a Blob is read stream by stream);
 * closing is the only commit point, and any failure aborts instead of closing.
 */
async function writeBlobToHandle(parent, name, data, { onProgress, signal } = {}) {
  throwIfAborted(signal);
  let existed = false;
  try {
    await parent.getFileHandle(name);
    existed = true;
  } catch (error) {
    if (isNotFound(error)) {
      existed = false;
    } else if (error?.name === "TypeMismatchError") {
      throw new Error(`同名条目是一个文件夹：${name}`);
    } else {
      throw error;
    }
  }

  const progress = (loaded, total) => {
    if (typeof onProgress !== "function") return;
    try {
      onProgress(loaded, total);
    } catch {
      // A display callback must not decide whether the write succeeds.
    }
  };

  let writable = null;
  let reader = null;
  try {
    const handle = await parent.getFileHandle(name, { create: true });
    writable = await handle.createWritable();
    let loaded = 0;
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      const total = data.size;
      reader = data.stream().getReader();
      for (;;) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        throwIfAborted(signal);
        await writable.write(value);
        loaded += value.byteLength;
        progress(loaded, total);
      }
      reader.releaseLock();
      reader = null;
    } else {
      const bytes = toBytes(data);
      throwIfAborted(signal);
      await writable.write(bytes);
      loaded = bytes.byteLength;
      progress(loaded, loaded);
    }
    throwIfAborted(signal);
    await writable.close();
    writable = null;
    return loaded;
  } catch (error) {
    if (writable !== null) {
      try {
        await writable.abort();
      } catch {
        // The caller still gets the original failure; the UI re-reads OPFS.
      }
    }
    if (reader !== null) {
      try {
        await reader.cancel();
      } catch {
        // already closed or errored
      }
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    }
    if (!existed) {
      try {
        await parent.removeEntry(name);
      } catch {
        // Nothing to clean up, or the browser already discarded the file.
      }
    }
    throw error;
  }
}

async function getEntryHandle(dir, name) {
  try {
    const handle = await dir.getDirectoryHandle(name);
    return { kind: "dir", handle };
  } catch (directoryError) {
    try {
      const handle = await dir.getFileHandle(name);
      return { kind: "file", handle };
    } catch (fileError) {
      if (isNotFound(fileError)) throw fileError;
      throw directoryError?.name === "TypeMismatchError" ? fileError : directoryError ?? fileError;
    }
  }
}

async function copyDirectory(source, target) {
  for await (const [name, handle] of source.entries()) {
    if (handle.kind === "directory") {
      const child = await target.getDirectoryHandle(name, { create: true });
      await copyDirectory(handle, child);
    } else {
      await writeBlobToHandle(target, name, await handle.getFile());
    }
  }
}

// ---------- path-level helpers (used by boot, cells and template cache) ----------

export async function readText(path) {
  const parts = splitPath(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const dir = await dirOf(parts.slice(0, -1));
  const handle = await dir.getFileHandle(parts[parts.length - 1]);
  return await (await handle.getFile()).text();
}

export async function writeText(path, text) {
  const parts = splitPath(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  assertEntryName(parts[parts.length - 1]);
  const dir = await dirOf(parts.slice(0, -1), true);
  await writeBlobToHandle(dir, parts[parts.length - 1], encoder.encode(text));
}

export async function readBytes(path) {
  const parts = splitPath(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const dir = await dirOf(parts.slice(0, -1));
  const handle = await dir.getFileHandle(parts[parts.length - 1]);
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

export async function writeBytes(path, bytes) {
  const parts = splitPath(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  assertEntryName(parts[parts.length - 1]);
  const dir = await dirOf(parts.slice(0, -1), true);
  await writeBlobToHandle(dir, parts[parts.length - 1], bytes);
}

export async function exists(path) {
  try {
    const parts = splitPath(path);
    if (parts.length === 0) return true;
    await statInDirectory(await dirOf(parts.slice(0, -1)), parts[parts.length - 1]);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(path) {
  return await dirOf(splitPath(path), true);
}

export async function list(path) {
  const dir = await dirOf(splitPath(path));
  const entries = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "directory") {
      entries.push({ name, kind: "dir" });
    } else {
      let size;
      let mtime;
      try {
        const file = await handle.getFile();
        size = file.size;
        mtime = file.lastModified;
      } catch {
        // best effort
      }
      entries.push({ name, kind: "file", size, mtime });
    }
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  return entries;
}

export async function remove(path) {
  const parts = splitPath(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const dir = await dirOf(parts.slice(0, -1));
  await dir.removeEntry(parts[parts.length - 1], { recursive: true });
}

export async function move(from, to) {
  const fromParts = splitPath(from);
  const toParts = splitPath(to);
  if (fromParts.length === 0 || toParts.length === 0) throw new Error("路径不能是根目录");
  await dirOf(toParts.slice(0, -1), true);
  await moveAt(
    fromParts.slice(0, -1).join("/"),
    fromParts[fromParts.length - 1],
    toParts.slice(0, -1).join("/"),
    toParts[toParts.length - 1]
  );
}

/** Every file under `path`, as [relative path, bytes] pairs (binary safe). */
export async function readTreeBytes(path) {
  const out = [];
  async function walk(prefix) {
    for (const entry of await list(prefix)) {
      const child = `${prefix}/${entry.name}`;
      if (entry.kind === "dir") await walk(child);
      else out.push([child.slice(path.length + 1), await readBytes(child)]);
    }
  }
  await walk(path);
  return out;
}

// ---------- directory + name helpers (used by the file page) ----------

export async function stat(path) {
  const parts = splitPath(path);
  if (parts.length === 0) return { kind: "dir" };
  return await statAt(parts.slice(0, -1).join("/"), parts[parts.length - 1]);
}

export async function statAt(dirPath, name) {
  assertEntryName(name);
  return await statInDirectory(await dirOf(splitPath(dirPath)), name);
}

export async function existsAt(dirPath, name) {
  assertEntryName(name);
  try {
    await statInDirectory(await dirOf(splitPath(dirPath)), name);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

export async function readFileAt(dirPath, name) {
  assertEntryName(name);
  const dir = await dirOf(splitPath(dirPath));
  const handle = await dir.getFileHandle(name);
  return await handle.getFile();
}

export async function readBytesAt(dirPath, name) {
  const file = await readFileAt(dirPath, name);
  return new Uint8Array(await file.arrayBuffer());
}

export async function writeFileAt(dirPath, name, data, options = {}) {
  assertEntryName(name);
  const dir = await dirOf(splitPath(dirPath));
  return await writeBlobToHandle(dir, name, data, options);
}

export async function mkdirAt(dirPath, name) {
  assertEntryName(name);
  const dir = await dirOf(splitPath(dirPath));
  if (await existsAt(dirPath, name)) throw new Error(`已存在同名条目：${name}`);
  return await dir.getDirectoryHandle(name, { create: true });
}

export async function createEmptyFileAt(dirPath, name) {
  assertEntryName(name);
  const dir = await dirOf(splitPath(dirPath));
  if (await existsAt(dirPath, name)) throw new Error(`已存在同名条目：${name}`);
  return await dir.getFileHandle(name, { create: true });
}

export async function removeEntryAt(dirPath, name, { recursive = false } = {}) {
  assertEntryName(name);
  const dir = await dirOf(splitPath(dirPath));
  await dir.removeEntry(name, { recursive });
}

export async function moveAt(fromDirPath, fromName, toDirPath, toName) {
  assertEntryName(fromName);
  assertEntryName(toName);
  if (fromDirPath === toDirPath && fromName === toName) return;
  const sourceDir = await dirOf(splitPath(fromDirPath));
  const targetDir = await dirOf(splitPath(toDirPath));
  const source = await getEntryHandle(sourceDir, fromName);
  if (await existsAt(toDirPath, toName)) throw new Error(`目标位置已有同名条目：${toName}`);

  if (typeof source.handle.move === "function") {
    await source.handle.move(targetDir, toName);
    return;
  }

  if (source.kind === "file") {
    await writeBlobToHandle(targetDir, toName, await source.handle.getFile());
    await sourceDir.removeEntry(fromName);
    return;
  }

  const target = await targetDir.getDirectoryHandle(toName, { create: true });
  await copyDirectory(source.handle, target);
  await sourceDir.removeEntry(fromName, { recursive: true });
}
