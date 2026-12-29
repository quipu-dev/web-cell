/**
 * The cell's files live in the browser's Origin Private File System under
 * `cells/<id>/`. Paths are cell-relative; a path starting with `cells/` is
 * resolved from the OPFS root, so one cell can repair another by naming it.
 *
 * Everything that reads or writes source goes through here: the tools and the
 * `js` worker's injected helpers call the same functions, so the identity guard
 * and the size limits have one implementation.
 */

export class VfsError extends Error {}

export type VfsEntry = { name: string; kind: "file" | "dir"; size?: number; mtime?: number };

function splitPath(input: string): string[] {
  const parts = String(input ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      if (out.length === 0) throw new VfsError(`路径越界：${input}`);
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out;
}

export class Vfs {
  readonly cellId: string;
  #root: Promise<FileSystemDirectoryHandle> | undefined;
  #identity: string | undefined;

  constructor(cellId: string) {
    this.cellId = cellId;
  }

  #opfs(): Promise<FileSystemDirectoryHandle> {
    this.#root ??= navigator.storage.getDirectory();
    return this.#root;
  }

  /**
   * Cell-relative path → OPFS-root path. `cells/...` (another cell or this one)
   * and `config/...` (machine config) are taken as absolute.
   */
  partsOf(path: string): string[] {
    const parts = splitPath(path);
    if (parts[0] === "cells" || parts[0] === "config") return parts;
    return ["cells", this.cellId, ...parts];
  }

  async #dir(parts: string[], create = false): Promise<FileSystemDirectoryHandle> {
    let dir = await this.#opfs();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return dir;
  }

  async #locate(path: string): Promise<{ dir: FileSystemDirectoryHandle; name: string; parts: string[] }> {
    const parts = this.partsOf(path);
    if (parts.length === 0) throw new VfsError("路径不能是根目录");
    const name = parts[parts.length - 1]!;
    const dir = await this.#dir(parts.slice(0, -1), false);
    return { dir, name, parts };
  }

  async #guardIdentity(parts: string[], content: string): Promise<void> {
    if (parts.length !== 3 || parts[0] !== "cells" || parts[2] !== "agent.json") return;
    if (parts[1] !== this.cellId) return;
    let parsed: { id?: unknown };
    try {
      parsed = JSON.parse(content) as { id?: unknown };
    } catch {
      throw new VfsError("agent.json 必须是合法 JSON（身份文件被拒绝写入）");
    }
    const current = await this.identity();
    if (typeof parsed.id !== "string" || parsed.id !== current) {
      throw new VfsError(`不能改 agent.json 的 id（当前 ${current}）；身份只在外部铸造时变更`);
    }
  }

  async identity(): Promise<string> {
    if (this.#identity !== undefined) return this.#identity;
    try {
      const text = await this.readText("agent.json");
      const parsed = JSON.parse(text) as { id?: unknown };
      this.#identity = typeof parsed.id === "string" ? parsed.id : this.cellId;
    } catch {
      this.#identity = this.cellId;
    }
    return this.#identity;
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch {
      return false;
    }
  }

  async stat(path: string): Promise<{ kind: "file" | "dir"; size?: number; mtime?: number }> {
    const { dir, name } = await this.#locate(path);
    try {
      const handle = await dir.getDirectoryHandle(name);
      return { kind: "dir", mtime: undefined, size: undefined };
    } catch {
      // fall through to file
    }
    try {
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      return { kind: "file", size: file.size, mtime: file.lastModified };
    } catch {
      throw new VfsError(`不存在：${path}`);
    }
  }

  async readText(path: string): Promise<string> {
    let dir: FileSystemDirectoryHandle;
    let name: string;
    try {
      ({ dir, name } = await this.#locate(path));
    } catch {
      throw new VfsError(`不存在：${path}`);
    }
    try {
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      return await file.text();
    } catch {
      throw new VfsError(`不存在或不是文件：${path}`);
    }
  }

  async writeText(path: string, text: string): Promise<void> {
    const parts = this.partsOf(path);
    if (parts.length === 0) throw new VfsError("路径不能是根目录");
    await this.#guardIdentity(parts, text);
    const name = parts[parts.length - 1]!;
    const dir = await this.#dir(parts.slice(0, -1), true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(text);
    } finally {
      await writable.close();
    }
  }

  async readBytes(path: string): Promise<Uint8Array> {
    let dir: FileSystemDirectoryHandle;
    let name: string;
    try {
      ({ dir, name } = await this.#locate(path));
    } catch {
      throw new VfsError(`不存在：${path}`);
    }
    try {
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new VfsError(`不存在或不是文件：${path}`);
    }
  }

  async writeBytes(path: string, data: Uint8Array): Promise<void> {
    const parts = this.partsOf(path);
    if (parts.length === 0) throw new VfsError("路径不能是根目录");
    if (parts.length === 3 && parts[0] === "cells" && parts[2] === "agent.json") {
      throw new VfsError("agent.json 只能按文本写入（身份文件）");
    }
    const name = parts[parts.length - 1]!;
    const dir = await this.#dir(parts.slice(0, -1), true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(data as unknown as Uint8Array<ArrayBuffer>);
    } finally {
      await writable.close();
    }
  }

  async remove(path: string): Promise<void> {
    const { dir, name } = await this.#locate(path);
    try {
      await dir.removeEntry(name, { recursive: true });
    } catch {
      throw new VfsError(`不存在：${path}`);
    }
  }

  async move(from: string, to: string): Promise<void> {
    const source = await this.#locate(from);
    const targetParts = this.partsOf(to);
    if (targetParts.length === 0) throw new VfsError("目标路径不能是根目录");
    const targetName = targetParts[targetParts.length - 1]!;
    const targetDir = await this.#dir(targetParts.slice(0, -1), true);
    if (targetParts.length === 3 && targetParts[0] === "cells" && targetParts[2] === "agent.json") {
      const current = await this.identity();
      let parsed: { id?: unknown } = {};
      try {
        const handle = await source.dir.getFileHandle(source.name);
        parsed = JSON.parse(await (await handle.getFile()).text()) as { id?: unknown };
      } catch {
        // directory or unreadable: guard below rejects
      }
      if (parsed.id !== current) throw new VfsError(`不能改 agent.json 的 id（当前 ${current}）`);
    }
    const handle: FileSystemHandle =
      (await source.dir.getDirectoryHandle(source.name).catch(() => undefined)) ??
      (await source.dir.getFileHandle(source.name).catch(() => undefined)) ??
      (() => {
        throw new VfsError(`不存在：${from}`);
      })();
    const movable = handle as FileSystemHandle & {
      move?: (dir?: FileSystemDirectoryHandle, name?: string) => Promise<void>;
    };
    if (typeof movable.move === "function") {
      await movable.move(targetDir, targetName);
      return;
    }
    // Browsers without FileSystemHandle.move: copy the file or tree, then drop the source.
    if (handle.kind === "file") {
      await this.writeBytes(to, await this.readBytes(from));
    } else {
      await this.copyTree(from, to);
    }
    await this.remove(from);
  }

  async list(path: string): Promise<VfsEntry[]> {
    const dir = path.trim() === "" || path === "." ? await this.#dir(["cells", this.cellId], false) : await this.#dir(this.partsOf(path), false);
    const entries: VfsEntry[] = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === "directory") {
        entries.push({ name, kind: "dir" });
      } else {
        let size: number | undefined;
        let mtime: number | undefined;
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          size = file.size;
          mtime = file.lastModified;
        } catch {
          // metadata is best effort
        }
        entries.push({ name, kind: "file", size, mtime });
      }
    }
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
    return entries;
  }

  /** Copy a directory tree to another path (used for generation snapshots). */
  async copyTree(from: string, to: string): Promise<void> {
    const entries = await this.list(from);
    if (entries.length === 0) {
      await this.writeText(`${to}/.keep`, "");
      return;
    }
    for (const entry of entries) {
      const source = `${from}/${entry.name}`;
      const target = `${to}/${entry.name}`;
      if (entry.kind === "dir") {
        await this.copyTree(source, target);
      } else {
        await this.writeBytes(target, await this.readBytes(source));
      }
    }
  }
}
