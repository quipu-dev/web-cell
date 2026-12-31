/** Deterministic conflict planning. No DOM and no file-system calls happen here. */

import { joinPath, entryNameError } from "./paths.js";

function splitExtension(name, isDirectory) {
  if (isDirectory) return [name, ""];
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return [name, ""];
  const extension = name.slice(dot);
  if (extension === ".") return [name, ""];
  return [name.slice(0, dot), extension];
}

/** Pick the first unused "name (n).ext" candidate. */
export function suggestCopyName(name, taken, isDirectory = false) {
  const [base, extension] = splitExtension(name, isDirectory);
  for (let index = 2; ; index += 1) {
    const candidate = `${base} (${index})${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function kindOf(value) {
  return value === "dir" || value === "directory" ? "dir" : "file";
}

function makeLevel(entries) {
  const taken = new Map();
  for (const [name, kind] of entries) taken.set(name, { kind: kindOf(kind), origin: "existing" });
  return { taken };
}

/**
 * Plan a file/folder upload into one target directory.
 *
 * Items are nodes `{ type: "file", name, file }` or
 * `{ type: "dir", name, children }`. `listExisting(relativeDir)` returns a
 * Map<name, "file"|"dir"> for a directory that already exists. Directories
 * merge when they already exist; files follow the chosen conflict policy.
 * "overwrite" only replaces an existing file with an uploaded file.
 */
export async function planUploadTree(items, policy = "keep-both", listExisting = async () => new Map()) {
  if (policy !== "keep-both" && policy !== "skip" && policy !== "overwrite") {
    throw new Error(`未知的冲突策略：${policy}`);
  }
  const actions = [];
  const conflicts = [];
  const levels = new Map();

  async function levelFor(relDir, baseLevel) {
    if (baseLevel !== undefined) {
      levels.set(relDir, baseLevel);
      return baseLevel;
    }
    const existing = levels.get(relDir);
    if (existing !== undefined) return existing;
    const loaded = makeLevel(await listExisting(relDir));
    levels.set(relDir, loaded);
    return loaded;
  }

  async function walk(nodes, relDir, level) {
    for (const node of nodes) {
      const type = node.type === "dir" ? "dir" : "file";
      const nameError = entryNameError(node.name);
      if (nameError !== null) {
        actions.push({ op: "error", dir: relDir, name: node.name, error: nameError, kind: type });
        continue;
      }
      const existing = level.taken.get(node.name);

      if (type === "file") {
        if (existing === undefined) {
          actions.push({ op: "write", dir: relDir, name: node.name, sourceName: node.name, file: node.file });
          level.taken.set(node.name, { kind: "file", origin: "batch" });
          continue;
        }
        const canOverwrite = existing.kind === "file" && existing.origin === "existing";
        conflicts.push({
          dir: relDir,
          name: node.name,
          incomingKind: "file",
          existingKind: existing.kind,
          canOverwrite
        });
        if (policy === "overwrite" && canOverwrite) {
          actions.push({ op: "overwrite", dir: relDir, name: node.name, sourceName: node.name, file: node.file });
          level.taken.set(node.name, { kind: "file", origin: "batch" });
        } else if (policy === "skip") {
          actions.push({ op: "skip", dir: relDir, name: node.name, reason: "同名条目已存在" });
        } else if (policy === "overwrite") {
          actions.push({ op: "skip", dir: relDir, name: node.name, reason: "同名条目不是可覆盖的文件" });
        } else {
          const targetName = suggestCopyName(node.name, new Set(level.taken.keys()), false);
          actions.push({ op: "write", dir: relDir, name: targetName, sourceName: node.name, file: node.file });
          level.taken.set(targetName, { kind: "file", origin: "batch" });
        }
        continue;
      }

      if (existing === undefined) {
        const targetDir = joinPath(relDir, node.name);
        actions.push({ op: "mkdir", dir: relDir, name: node.name, sourceName: node.name });
        level.taken.set(node.name, { kind: "dir", origin: "batch" });
        const childLevel = await levelFor(targetDir, { taken: new Map() });
        await walk(node.children ?? [], targetDir, childLevel);
        continue;
      }

      if (existing.kind === "dir") {
        const childDir = joinPath(relDir, node.name);
        const childLevel = await levelFor(childDir);
        await walk(node.children ?? [], childDir, childLevel);
        continue;
      }

      conflicts.push({
        dir: relDir,
        name: node.name,
        incomingKind: "dir",
        existingKind: "file",
        canOverwrite: false
      });
      if (policy === "skip" || policy === "overwrite") {
        actions.push({
          op: "skip",
          dir: relDir,
          name: node.name,
          reason: policy === "overwrite" ? "文件夹不能覆盖已有的文件" : "同名条目已存在"
        });
        continue;
      }
      const targetName = suggestCopyName(node.name, new Set(level.taken.keys()), true);
      actions.push({ op: "mkdir", dir: relDir, name: targetName, sourceName: node.name });
      level.taken.set(targetName, { kind: "dir", origin: "batch" });
      const targetDir = joinPath(relDir, targetName);
      const childLevel = await levelFor(targetDir, { taken: new Map() });
      await walk(node.children ?? [], targetDir, childLevel);
    }
  }

  const rootLevel = await levelFor("", makeLevel(await listExisting("")));
  await walk(items, "", rootLevel);
  return { actions, conflicts };
}

/**
 * Plan moving entries into another directory. Moves never overwrite: a
 * conflict is renamed ("keep-both") or skipped.
 */
export function planMove(items, policy = "keep-both", existingKinds = new Map()) {
  if (policy !== "keep-both" && policy !== "skip") throw new Error(`未知的冲突策略：${policy}`);
  const actions = [];
  const conflicts = [];
  const taken = new Map();
  for (const [name, kind] of existingKinds) taken.set(name, kindOf(kind));

  for (const item of items) {
    const nameError = entryNameError(item.name);
    if (nameError !== null) {
      actions.push({ op: "error", name: item.name, error: nameError, kind: item.kind });
      continue;
    }
    const existing = taken.get(item.name);
    if (existing === undefined) {
      actions.push({ op: "move", name: item.name, sourceName: item.name, kind: kindOf(item.kind) });
      taken.set(item.name, kindOf(item.kind));
      continue;
    }
    conflicts.push({ name: item.name, incomingKind: kindOf(item.kind), existingKind: existing });
    if (policy === "skip") {
      actions.push({ op: "skip", name: item.name, reason: "目标位置已有同名条目", kind: kindOf(item.kind) });
      continue;
    }
    const targetName = suggestCopyName(item.name, new Set(taken.keys()), kindOf(item.kind) === "dir");
    actions.push({
      op: "move",
      name: targetName,
      sourceName: item.name,
      kind: kindOf(item.kind),
      conflict: true
    });
    taken.set(targetName, kindOf(item.kind));
  }
  return { actions, conflicts };
}
