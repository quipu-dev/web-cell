/** Rendering for the opened file: metadata, read-only previews and save state. */

import * as opfs from "../opfs.js";
import { MACHINE_HINTS, machineFileFromPath } from "../machine-config.js";
import { formatBytes } from "../ui.js";
import { EDIT_LIMIT_BYTES } from "./kind.js";
import { joinPath } from "./paths.js";
import { formatTime } from "./format.js";

function describeFileKind(kind) {
  if (kind === "text") return "文本文件";
  if (kind === "binary") return "二进制文件";
  return "过大的文件";
}

export function createFileView(elements, { getOpen, getCwd, isBusy, onDirtyChange }) {
  const {
    editor,
    fileTitleEl,
    fileMetaEl,
    fileStateEl,
    saveButton,
    downloadButton,
    renameButton,
    deleteButton,
    hintEl,
    infoEl
  } = elements;
  let previewUrl = null;
  let previewToken = 0;

  function revokePreview() {
    previewToken += 1;
    if (previewUrl !== null) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
  }

  async function attachPreview(open) {
    revokePreview();
    const token = previewToken;
    let file;
    try {
      file = await opfs.readFileAt(getCwd(), open.name);
    } catch {
      return;
    }
    if (getOpen() !== open || token !== previewToken) return;
    const url = URL.createObjectURL(new Blob([file], { type: open.image }));
    if (getOpen() !== open || token !== previewToken) {
      URL.revokeObjectURL(url);
      return;
    }
    previewUrl = url;
    const image = document.createElement("img");
    image.className = "file-preview";
    image.src = url;
    image.alt = `${open.name} 的只读预览`;
    image.loading = "lazy";
    infoEl.append(image);
  }

  function update() {
    const open = getOpen();
    if (open === null) {
      fileStateEl.textContent = "";
      fileStateEl.dataset.tone = "";
      onDirtyChange();
      return;
    }
    const busy = isBusy();
    saveButton.disabled = busy || open.kind !== "text" || !(open.dirty || !open.exists);
    downloadButton.disabled = busy || !open.exists;
    renameButton.disabled = busy || !open.exists;
    deleteButton.disabled = busy || !open.exists;
    if (open.kind !== "text") {
      fileStateEl.textContent = "只读";
      fileStateEl.dataset.tone = "missing";
    } else {
      fileStateEl.textContent = open.dirty ? "有未保存的更改" : open.exists ? "已保存" : "尚未创建";
      fileStateEl.dataset.tone = open.dirty ? "dirty" : open.exists ? "saved" : "missing";
    }
    onDirtyChange();
  }

  function render(open) {
    const path = joinPath(getCwd(), open.name);
    const kindLabel = open.image === null ? describeFileKind(open.kind) : "图片";
    fileTitleEl.textContent = open.name;
    if (!open.exists) {
      fileMetaEl.textContent = `${kindLabel} · 尚未创建`;
    } else {
      fileMetaEl.textContent = [kindLabel, formatBytes(open.size), `修改于 ${formatTime(open.mtime)}`].join(" · ");
    }

    const hints = [];
    const machineName = machineFileFromPath(path);
    if (machineName !== null) hints.push(MACHINE_HINTS[machineName]);
    if (!open.exists) hints.push("文件还不存在，保存后创建。");
    if (open.kind === "binary") hints.push("二进制文件不会在文本编辑器中打开；可以下载、重命名或删除。");
    if (open.kind === "oversize") {
      hints.push(`文件超过 ${formatBytes(EDIT_LIMIT_BYTES)}，不能在此编辑；可以下载、重命名或删除。`);
    }
    hintEl.textContent = hints.join(" ");
    hintEl.hidden = hints.length === 0;

    if (open.kind === "text") {
      infoEl.replaceChildren();
      infoEl.hidden = true;
      revokePreview();
    } else {
      infoEl.replaceChildren();
      const title = document.createElement("p");
      title.className = "file-info-title";
      title.textContent = open.image !== null ? "图片" : open.kind === "oversize" ? "文件过大" : "二进制文件";
      const copy = document.createElement("p");
      copy.textContent =
        open.image !== null
          ? "图片以只读方式预览，不会进入文本编辑器；可以下载、重命名或删除。"
          : open.kind === "oversize"
            ? `这个文件大于编辑器上限（${formatBytes(EDIT_LIMIT_BYTES)}），不会在浏览器里打开内容。`
            : "这个文件不会在文本编辑器中打开，因此不会被解码或改写。";
      infoEl.append(title, copy);
      infoEl.hidden = false;
      if (open.image !== null) void attachPreview(open);
      else revokePreview();
    }

    editor.hidden = open.kind !== "text";
    update();
  }

  return { render, update, revokePreview };
}
