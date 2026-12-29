/** OPFS helpers for the site's boot layer (site pages, file browser, cell loader). */

function split(path) {
  const out = [];
  for (const part of String(path).replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) throw new Error(`路径越界：${path}`);
      out.pop();
    } else out.push(part);
  }
  return out;
}

async function rootDir() {
  return navigator.storage.getDirectory();
}

async function dirOf(parts, create = false) {
  let dir = await rootDir();
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

export async function readText(path) {
  const parts = split(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const name = parts[parts.length - 1];
  const dir = await dirOf(parts.slice(0, -1));
  const handle = await dir.getFileHandle(name);
  return await (await handle.getFile()).text();
}

export async function writeText(path, text) {
  const parts = split(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const name = parts[parts.length - 1];
  const dir = await dirOf(parts.slice(0, -1), true);
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
  } finally {
    await writable.close();
  }
}

export async function readBytes(path) {
  const parts = split(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const name = parts[parts.length - 1];
  const dir = await dirOf(parts.slice(0, -1));
  const handle = await dir.getFileHandle(name);
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

export async function writeBytes(path, bytes) {
  const parts = split(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const name = parts[parts.length - 1];
  const dir = await dirOf(parts.slice(0, -1), true);
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
  } finally {
    await writable.close();
  }
}

export async function exists(path) {
  try {
    const parts = split(path);
    if (parts.length === 0) return true;
    const name = parts[parts.length - 1];
    const dir = await dirOf(parts.slice(0, -1));
    try {
      await dir.getDirectoryHandle(name);
      return true;
    } catch {
      await dir.getFileHandle(name);
      return true;
    }
  } catch {
    return false;
  }
}

export async function list(path) {
  const dir = await dirOf(split(path));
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
  const parts = split(path);
  if (parts.length === 0) throw new Error("路径不能是根目录");
  const name = parts[parts.length - 1];
  const dir = await dirOf(parts.slice(0, -1));
  await dir.removeEntry(name, { recursive: true });
}

export async function move(from, to) {
  const fromParts = split(from);
  const toParts = split(to);
  const sourceDir = await dirOf(fromParts.slice(0, -1));
  const sourceName = fromParts[fromParts.length - 1];
  const targetDir = await dirOf(toParts.slice(0, -1), true);
  const targetName = toParts[toParts.length - 1];
  let handle;
  let isDir = false;
  try {
    handle = await sourceDir.getDirectoryHandle(sourceName);
    isDir = true;
  } catch {
    handle = await sourceDir.getFileHandle(sourceName);
  }
  if (typeof handle.move === "function") {
    await handle.move(targetDir, targetName);
    return;
  }
  // Browsers without OPFS rename: copy the tree (or file) and remove the source.
  if (isDir) {
    const tree = await readTreeBytes(from);
    for (const [relative, bytes] of tree) {
      await writeBytes(`${to}/${relative}`, bytes);
    }
    await remove(from);
  } else {
    await writeBytes(to, await readBytes(from));
    await remove(from);
  }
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
