/** Saving the open text file with conflict and JSON checks. */

import * as opfs from "../opfs.js";
import { alertDialog, choiceDialog, confirmDialog } from "../ui.js";
import { encodeText } from "./kind.js";

export function createSaver(ctx) {
  const { page, state, editor, fileView, isBusy, runBusy, clearMessage, showMessage, describeError, entryPath } = ctx;

  function isSiteConfigJson(path) {
    return (
      /^config\/(?:models|settings)\.json$/.test(path) || /^cells\/[^/]+\/(?:agent|config)\.json$/.test(path)
    );
  }

  function jsonWarning(name) {
    const path = entryPath(name);
    if (!isSiteConfigJson(path)) return null;
    try {
      const parsed = JSON.parse(editor.value);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return null;
    } catch (error) {
      return `这个文件不是合法的 JSON：${error.message}`;
    }
    return "这个 JSON 的顶层不是对象。";
  }

  async function reloadOpenFromDisk(name) {
    const descriptor = await ctx.readFileDescriptor(name);
    if (descriptor.kind === "dir") return;
    const current = ctx.makeOpen(name, descriptor, { exists: true });
    fileView.revokePreview();
    state.open = current;
    editor.value = descriptor.kind === "text" ? descriptor.text : "";
    fileView.render(current);
  }

  async function confirmSaveConflict(name) {
    const open = state.open;
    let current = null;
    try {
      current = await opfs.statAt(state.cwd, name);
    } catch (error) {
      if (error?.name !== "NotFoundError") throw error;
    }
    const snapshot = open.snapshot;
    const currentExists = current !== null && current.kind === "file";
    const changed = open.exists
      ? !currentExists || current.size !== snapshot.size || current.mtime !== snapshot.mtime
      : current !== null;
    if (!changed) return "proceed";
    if (current !== null && current.kind !== "file") {
      await alertDialog(page, { title: "无法保存", message: `同名条目现在是文件夹：${name}` });
      return "cancel";
    }
    if (!currentExists && open.exists) {
      const again = await confirmDialog(page, {
        title: "文件已被删除",
        message: "这个文件在你打开后已被删除。保存会重新创建它。",
        confirmLabel: "重新创建",
        danger: false
      });
      return again ? "proceed" : "cancel";
    }
    const picked = await choiceDialog(page, {
      title: "文件在你打开后已被修改",
      message: "磁盘上的内容与打开时不同。选择如何处理：",
      options: [
        { value: "overwrite", label: "覆盖保存", hint: "用编辑器里的内容替换磁盘上的文件。" },
        { value: "reload", label: "重新加载", hint: "放弃当前未保存的修改，读取磁盘上的版本。" }
      ],
      confirmLabel: "确定"
    });
    if (picked === null) return "cancel";
    if (picked === "reload") {
      await reloadOpenFromDisk(name);
      return "reload";
    }
    return "proceed";
  }

  async function saveOpen() {
    const open = state.open;
    if (open === null || open.kind !== "text" || isBusy()) return;
    let decision;
    try {
      decision = await confirmSaveConflict(open.name);
    } catch (error) {
      showMessage(`保存前检查失败：${describeError(error)}`, "error");
      return;
    }
    if (decision !== "proceed") return;
    if (state.open !== open) return;
    const text = editor.value;
    const warning = jsonWarning(open.name);
    if (warning !== null) {
      const proceed = await confirmDialog(page, {
        title: "保存不完整的 JSON？",
        message: `${warning}\n站点读取这个文件时可能报错，但仍可保存。`,
        confirmLabel: "仍然保存"
      });
      if (!proceed) return;
    }
    const wasVirtual = open.virtual && !open.exists;
    await runBusy("save", "正在保存…", async () => {
      try {
        if (wasVirtual) await opfs.ensureDir(state.cwd);
        const bytes = encodeText(text, { bom: open.bom, eol: open.eol });
        await opfs.writeFileAt(state.cwd, open.name, bytes);
        let stat;
        try {
          stat = await opfs.statAt(state.cwd, open.name);
        } catch {
          stat = { kind: "file", size: bytes.length, mtime: Date.now() };
        }
        open.exists = true;
        open.virtual = false;
        open.size = stat.size ?? bytes.length;
        open.mtime = stat.mtime;
        open.savedText = text;
        open.dirty = editor.value !== text;
        open.snapshot = { exists: true, size: open.size, mtime: open.mtime };
        clearMessage();
        fileView.render(open);
      } catch (error) {
        showMessage(`保存失败：${describeError(error)}`, "error");
      }
    });
  }

  return { saveOpen };
}
