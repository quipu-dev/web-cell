/** Upload planning and progress for files, folders and dropped entries. */

import * as opfs from "../opfs.js";
import { choiceDialog } from "../ui.js";
import { isAncestor, joinPath } from "./paths.js";
import { planUploadTree } from "./plan.js";

export function createUploader(ctx) {
  const { page, isBusy, isAborted, beginBusy, endBusy, setProgressText, setProgressValue } = ctx;

  async function listExistingFor(targetDir) {
    return async (relativeDir) => {
      const directory = relativeDir === "" ? targetDir : joinPath(targetDir, relativeDir);
      let entries;
      try {
        entries = await opfs.list(directory);
      } catch (error) {
        if (error?.name === "NotFoundError") return new Map();
        throw error;
      }
      return new Map(entries.map((entry) => [entry.name, entry.kind]));
    };
  }

  function conflictSummary(conflicts) {
    const names = conflicts.slice(0, 6).map((conflict) => {
      const path = joinPath(conflict.dir, conflict.name);
      const suffix = conflict.incomingKind === "dir" || conflict.existingKind === "dir" ? "（文件夹）" : "";
      return `${path}${suffix}`;
    });
    if (conflicts.length > 6) names.push(`等 ${conflicts.length} 个`);
    return names.join("、");
  }

  async function chooseUploadPolicy(conflicts, targetDir) {
    const canOverwrite = conflicts.some((conflict) => conflict.canOverwrite);
    const options = [
      {
        value: "keep-both",
        label: "保留两者",
        hint: "同名的新文件自动改名，已有文件不动。"
      },
      {
        value: "skip",
        label: "跳过同名",
        hint: "只上传不冲突的条目。"
      }
    ];
    if (canOverwrite) {
      options.push({
        value: "overwrite",
        label: "覆盖同名文件",
        hint: "只替换同名的已有文件；文件夹不会被覆盖。"
      });
    }
    return await choiceDialog(page, {
      title: `上传到 ${ctx.displayPath(targetDir)}`,
      message: `有 ${conflicts.length} 个同名条目：${conflictSummary(conflicts)}。`,
      options,
      confirmLabel: "开始上传"
    });
  }

  async function uploadNodes(targetDir, rootItems) {
    if (isBusy() || rootItems.length === 0) return;
    const controller = new AbortController();
    beginBusy("upload", "正在准备上传…", { controller });
    const operationSignal = controller.signal;
    let writtenFiles = 0;
    let createdDirs = 0;
    let skipped = 0;
    let canceled = false;
    const failures = [];
    try {
      let plan = await planUploadTree(rootItems, "keep-both", await listExistingFor(targetDir));
      if (isAborted() || operationSignal.aborted) {
        canceled = true;
        return;
      }
      if (plan.conflicts.length > 0) {
        setProgressText("正在等待冲突处理…");
        const policy = await chooseUploadPolicy(plan.conflicts, targetDir);
        if (policy === null) {
          canceled = true;
          return;
        }
        plan = await planUploadTree(rootItems, policy, await listExistingFor(targetDir));
      }

      const failedDirs = new Set();
      const totalWrites = plan.actions.filter((action) => action.op === "write" || action.op === "overwrite").length;
      let writeIndex = 0;
      for (const action of plan.actions) {
        if (operationSignal.aborted) {
          canceled = true;
          break;
        }
        if (failedDirs.has(action.dir) || [...failedDirs].some((dir) => isAncestor(dir, action.dir))) {
          skipped += 1;
          continue;
        }
        const actionDir = action.dir === "" ? targetDir : joinPath(targetDir, action.dir);
        if (action.op === "mkdir") {
          setProgressText(`正在创建文件夹：${action.name}`);
          try {
            await opfs.mkdirAt(actionDir, action.name);
            createdDirs += 1;
          } catch (error) {
            failedDirs.add(joinPath(action.dir, action.name));
            failures.push({ name: action.name, error });
          }
        } else if (action.op === "write" || action.op === "overwrite") {
          writeIndex += 1;
          setProgressText(`正在上传 ${writeIndex}/${totalWrites}：${action.name}`);
          setProgressValue(0, action.file.size);
          try {
            if (action.op === "write" && (await opfs.existsAt(actionDir, action.name))) {
              throw new Error(`目标位置已有同名条目：${action.name}`);
            }
            await opfs.writeFileAt(actionDir, action.name, action.file, {
              signal: operationSignal,
              onProgress: (loaded, total) => setProgressValue(loaded, total)
            });
            const after = await opfs.statAt(actionDir, action.name);
            if (after.kind !== "file" || after.size !== action.file.size) {
              throw new Error(`写入大小不一致：${action.name}`);
            }
            writtenFiles += 1;
          } catch (error) {
            if (error?.name === "AbortError") {
              canceled = true;
              break;
            }
            failures.push({ name: action.name, error });
          }
        } else if (action.op === "skip") {
          skipped += 1;
        } else if (action.op === "error") {
          failures.push({ name: action.name, error: new Error(action.error) });
        }
      }
    } catch (error) {
      if (error?.name === "AbortError") canceled = true;
      else failures.push({ name: "", error });
      if (isAborted()) canceled = true;
    } finally {
      endBusy();
    }

    if (!isAborted()) await ctx.refreshAfterChange();

    if (isAborted()) return;
    const summary = [];
    if (writtenFiles > 0) summary.push(`上传 ${writtenFiles} 个文件`);
    if (createdDirs > 0) summary.push(`创建 ${createdDirs} 个文件夹`);
    if (skipped > 0) summary.push(`跳过 ${skipped} 项`);
    if (failures.length > 0) summary.push(`失败 ${failures.length} 项`);
    const target = ctx.displayPath(targetDir);
    if (canceled) {
      ctx.showMessage(`已取消上传到 ${target}${summary.length > 0 ? `：${summary.join("，")}` : ""}。`, "info");
    } else if (failures.length > 0) {
      const detail = failures
        .slice(0, 6)
        .map((failure) => `${failure.name || "上传"}：${ctx.describeError(failure.error)}`)
        .join("\n");
      ctx.showMessage(`上传到 ${target} 完成，但有失败：${summary.join("，")}。\n${detail}`, "error");
    } else if (summary.length === 0) {
      ctx.showMessage(`没有需要上传的条目。`, "info");
    } else {
      ctx.showMessage(`已上传到 ${target}：${summary.join("，")}。`, "success");
    }
  }

  async function buildEntryNode(entry) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      return { type: "file", name: entry.name, file };
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      const children = [];
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (batch.length === 0) break;
        for (const child of batch) {
          const node = await buildEntryNode(child);
          if (node !== null) children.push(node);
        }
      }
      return { type: "dir", name: entry.name, children };
    }
    return null;
  }

  function captureDrop(dataTransfer) {
    const entries = [];
    const files = [];
    if (dataTransfer?.items && dataTransfer.items.length > 0) {
      for (const item of dataTransfer.items) {
        if (item.kind !== "file") continue;
        const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
        if (entry !== null) entries.push(entry);
        else {
          const file = item.getAsFile();
          if (file !== null) files.push(file);
        }
      }
    }
    if (entries.length === 0 && files.length === 0 && dataTransfer?.files) {
      files.push(...dataTransfer.files);
    }
    return { entries, files };
  }

  async function uploadDropped(captured, targetDir) {
    try {
      const items = [];
      for (const entry of captured.entries) {
        const node = await buildEntryNode(entry);
        if (node !== null) items.push(node);
      }
      for (const file of captured.files) items.push({ type: "file", name: file.name, file });
      if (items.length === 0) return;
      await uploadNodes(targetDir, items);
    } catch (error) {
      if (!isAborted()) ctx.showMessage(`读取拖入的内容失败：${ctx.describeError(error)}`, "error");
    }
  }

  return { uploadNodes, uploadDropped, captureDrop };
}
