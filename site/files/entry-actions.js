/** Create, rename and delete actions for the files page. */

import * as opfs from "../opfs.js";
import { confirmDialog, fileHash, nameDialog } from "../ui.js";
import { entryNameError, isAncestor, joinPath, replacePrefix } from "./paths.js";

export function createEntryActions(ctx) {
  const {
    page,
    state,
    selection,
    fileView,
    editor,
    isBusy,
    isAborted,
    runBusy,
    beginBusy,
    endBusy,
    alertFailure,
    showMessage,
    clearMessage,
    describeError,
    displayPath,
    entryPath,
    refreshListing,
    focusRow,
    openFileByName,
    setMode,
    updateHostDirty
  } = ctx;

  async function promptNewFolder() {
    if (isBusy()) return;
    const name = await nameDialog(page, {
      title: "新建文件夹",
      label: "文件夹名",
      value: "新建文件夹",
      location: displayPath(state.cwd),
      hint: "只填写名字，会在当前目录下创建。",
      confirmLabel: "创建",
      validate: async (value) => {
        const error = entryNameError(value);
        if (error !== null) return error;
        if (await opfs.existsAt(state.cwd, value)) return "同名的文件或文件夹已经存在。";
        return null;
      }
    });
    if (name === null || isBusy()) return;
    const created = await runBusy("create", "正在新建文件夹…", async () => {
      try {
        await opfs.mkdirAt(state.cwd, name);
        return true;
      } catch (error) {
        await alertFailure("新建文件夹失败", error);
        return false;
      }
    });
    if (!created) return;
    await refreshListing();
    focusRow(name);
  }

  async function promptNewFile() {
    if (isBusy()) return;
    const name = await nameDialog(page, {
      title: "新建文件",
      label: "文件名",
      value: "未命名.txt",
      location: displayPath(state.cwd),
      hint: "只填写名字，会在当前目录下创建一个空文本文件。",
      confirmLabel: "创建",
      validate: async (value) => {
        const error = entryNameError(value);
        if (error !== null) return error;
        if (await opfs.existsAt(state.cwd, value)) return "同名的文件或文件夹已经存在。";
        return null;
      }
    });
    if (name === null || isBusy()) return;
    const created = await runBusy("create", "正在新建文件…", async () => {
      try {
        await opfs.createEmptyFileAt(state.cwd, name);
        return true;
      } catch (error) {
        await alertFailure("新建文件失败", error);
        return false;
      }
    });
    if (!created) return;
    clearMessage();
    await openFileByName(name);
  }

  async function promptRename(oldName) {
    if (isBusy()) return;
    const newName = await nameDialog(page, {
      title: "重命名",
      label: "名字",
      value: oldName,
      location: displayPath(state.cwd),
      hint: "只修改名字，条目的位置不变。",
      confirmLabel: "重命名",
      validate: async (value) => {
        const error = entryNameError(value);
        if (error !== null) return error;
        if (value === oldName) return null;
        if (await opfs.existsAt(state.cwd, value)) return "同名的条目已经存在。";
        return null;
      }
    });
    if (newName === null || newName === oldName || isBusy()) return;
    const fromFileView = state.open?.name === oldName;
    const renamed = await runBusy("rename", "正在重命名…", async () => {
      try {
        await opfs.moveAt(state.cwd, oldName, state.cwd, newName);
        return true;
      } catch (error) {
        await alertFailure("重命名失败", error);
        return false;
      }
    });
    if (!renamed) return;
    const oldPath = entryPath(oldName);
    const newPath = entryPath(newName);
    if (state.clipboard !== null) {
      if (state.clipboard.cwd === oldPath || isAncestor(oldPath, state.clipboard.cwd)) {
        state.clipboard = { ...state.clipboard, cwd: replacePrefix(state.clipboard.cwd, oldPath, newPath) };
      } else if (state.clipboard.cwd === state.cwd) {
        const items = state.clipboard.items.map((item) =>
          item.name === oldName ? { ...item, name: newName } : item
        );
        state.clipboard = { ...state.clipboard, items };
      }
    }
    if (fromFileView && state.open !== null) {
      state.open.name = newName;
      history.replaceState(null, "", fileHash(newPath));
      fileView.render(state.open);
      return;
    }
    if (selection.isActive()) selection.replace([newName], newName);
    clearMessage();
    await refreshListing();
    focusRow(newName);
  }

  async function promptRenameOpen() {
    const open = state.open;
    if (open === null || !open.exists || isBusy()) return;
    await promptRename(open.name);
  }

  async function deleteTargets(names, { fromFileView = false } = {}) {
    if (isBusy() || names.length === 0) return;
    const entries = [];
    for (const name of names) {
      let kind = "file";
      if (!fromFileView) {
        const entry = state.entries.find((item) => item.name === name);
        if (entry !== undefined) kind = entry.kind;
      }
      entries.push({ name, kind });
    }
    const targets = entries.map((entry) => `· ${entry.kind === "dir" ? "[文件夹] " : ""}${joinPath(state.cwd, entry.name)}`);
    const hasDir = entries.some((entry) => entry.kind === "dir");
    const dirtyIncluded = state.open?.dirty && names.includes(state.open.name);
    const message = names.length === 1 ? `${joinPath(state.cwd, names[0])} 会被永久删除。` : `以下 ${entries.length} 个条目会被永久删除：\n${targets.join("\n")}`;
    const fullMessage =
      message +
      (hasDir ? "\n文件夹及其中的全部内容会一并删除。" : "") +
      (dirtyIncluded ? "\n其中有未保存的内容，也会丢失。" : "");
    const title = names.length > 1 ? `删除这 ${entries.length} 个条目？` : hasDir ? "删除这个文件夹？" : "删除这个文件？";
    const confirmed = await confirmDialog(page, {
      title,
      message: fullMessage,
      confirmLabel: "删除",
      danger: true
    });
    if (!confirmed) return;

    const failures = [];
    const successes = [];
    beginBusy("delete", "正在删除…");
    try {
      for (const entry of entries) {
        try {
          await opfs.removeEntryAt(state.cwd, entry.name, { recursive: entry.kind === "dir" });
          successes.push(entry.name);
        } catch (error) {
          failures.push({ name: entry.name, error });
        }
      }
    } finally {
      endBusy();
    }
    if (isAborted()) return;
    if (state.clipboard !== null) {
      const removedPaths = successes.map((name) => joinPath(state.cwd, name));
      const items = state.clipboard.items.filter((item) => {
        const full = joinPath(state.clipboard.cwd, item.name);
        return !removedPaths.some((removed) => full === removed || isAncestor(removed, full));
      });
      if (items.length !== state.clipboard.items.length) {
        state.clipboard = items.length === 0 ? null : { ...state.clipboard, items };
      }
    }

    if (fromFileView) {
      if (successes.includes(state.open?.name)) {
        const deletedName = state.open.name;
        state.open = null;
        fileView.revokePreview();
        editor.value = "";
        updateHostDirty();
        selection.leave();
        history.replaceState(null, "", fileHash(state.cwd));
        clearMessage();
        setMode("listing");
        await refreshListing({ showLoading: true });
        showMessage(`已删除 ${deletedName}。`, "success");
      } else if (failures.length > 0) {
        showMessage(`删除失败：${describeError(failures[0].error)}`, "error");
        fileView.update();
      }
      return;
    }

    if (selection.isActive()) selection.replace(failures.map((failure) => failure.name));
    await refreshListing();
    if (failures.length === 0) {
      showMessage(`已删除 ${successes.length} 项。`, "success");
    } else {
      const detail = failures
        .slice(0, 6)
        .map((failure) => `${failure.name}：${describeError(failure.error)}`)
        .join("\n");
      showMessage(`删除完成：成功 ${successes.length} 项，失败 ${failures.length} 项。\n${detail}`, "error");
    }
  }

  return { promptNewFolder, promptNewFile, promptRename, promptRenameOpen, deleteTargets };
}
