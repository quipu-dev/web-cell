/** Opening files, directories and deep links for the files page. */

import * as opfs from "../opfs.js";
import { MACHINE_DEFAULTS, machineFileFromPath } from "../machine-config.js";
import { confirmDialog, fileHash } from "../ui.js";
import { baseName, joinPath, parentPath } from "./paths.js";
import { EDIT_LIMIT_BYTES, classifyBytes, imageMime } from "./kind.js";

const encoder = new TextEncoder();

export function createNavigator(ctx) {
  const { page, state, selection, fileView, editor, missingEl, isBusy, isAborted } = ctx;

  async function readFileDescriptor(name) {
    const stat = await opfs.statAt(state.cwd, name);
    if (stat.kind === "dir") return { kind: "dir" };
    if (stat.size > EDIT_LIMIT_BYTES) {
      const file = await opfs.readFileAt(state.cwd, name);
      const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      return {
        kind: "oversize",
        size: file.size,
        mtime: file.lastModified,
        image: imageMime(head)
      };
    }
    const file = await opfs.readFileAt(state.cwd, name);
    if (file.size > EDIT_LIMIT_BYTES) {
      return { kind: "oversize", size: file.size, mtime: file.lastModified, image: null };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const classified = classifyBytes(file.size, bytes);
    if (classified.kind === "text") {
      return {
        kind: "text",
        text: classified.text,
        bom: classified.bom,
        eol: classified.eol,
        size: file.size,
        mtime: file.lastModified,
        image: null
      };
    }
    return {
      kind: classified.kind,
      size: file.size,
      mtime: file.lastModified,
      image: imageMime(bytes)
    };
  }

  function makeOpen(name, descriptor, { exists = true, virtual = false } = {}) {
    return {
      name,
      kind: descriptor.kind,
      exists,
      virtual,
      size: descriptor.size,
      mtime: descriptor.mtime,
      bom: descriptor.bom ?? false,
      eol: descriptor.eol ?? "lf",
      savedText: descriptor.kind === "text" ? descriptor.text : "",
      dirty: false,
      image: descriptor.image ?? null,
      snapshot: exists ? { exists: true, size: descriptor.size, mtime: descriptor.mtime } : { exists: false }
    };
  }

  function clearOpen() {
    fileView.revokePreview();
    state.open = null;
    editor.value = "";
    editor.hidden = true;
    ctx.updateHostDirty();
  }

  async function confirmDiscard() {
    if (!state.open?.dirty) return true;
    return await confirmDialog(page, {
      title: "有未保存的更改",
      message: "当前文件中尚未保存的内容会被丢弃。",
      confirmLabel: "放弃更改",
      danger: true
    });
  }

  async function openFileByName(name, { updateHash = true } = {}) {
    if (isBusy()) return;
    let descriptor;
    try {
      descriptor = await readFileDescriptor(name);
    } catch (error) {
      if (isAborted()) return;
      if (error?.name === "NotFoundError") {
        await ctx.refreshListing();
        ctx.showMessage(`文件不存在：${name}`, "error");
      } else {
        ctx.showMessage(`打不开这个文件：${ctx.describeError(error)}`, "error");
      }
      return;
    }
    if (isAborted()) return;
    if (descriptor.kind === "dir") {
      await navigateDir(joinPath(state.cwd, name));
      return;
    }
    fileView.revokePreview();
    state.open = makeOpen(name, descriptor);
    state.missing = "";
    editor.value = descriptor.kind === "text" ? descriptor.text : "";
    ctx.closeRowMenu();
    ctx.closePathMenus();
    ctx.clearMessage();
    if (updateHash) history.replaceState(null, "", fileHash(joinPath(state.cwd, name)));
    ctx.setMode("file");
    fileView.render(state.open);
  }

  function openVirtualConfig(path) {
    const machineName = machineFileFromPath(path);
    if (machineName === null) return false;
    const name = baseName(path);
    const text = MACHINE_DEFAULTS[machineName];
    fileView.revokePreview();
    state.cwd = parentPath(path);
    state.missing = "";
    state.open = makeOpen(
      name,
      { kind: "text", text, bom: false, eol: "lf", size: encoder.encode(text).length, mtime: null },
      { exists: false, virtual: true }
    );
    editor.value = text;
    ctx.setMode("file");
    fileView.render(state.open);
    return true;
  }

  async function navigateDir(path) {
    if (isBusy()) return;
    if (!(await confirmDiscard())) return;
    if (isAborted()) return;
    ctx.closeRowMenu();
    ctx.closePathMenus();
    clearOpen();
    selection.leave();
    state.cwd = path;
    state.missing = "";
    if (location.hash !== fileHash(path)) history.replaceState(null, "", fileHash(path));
    ctx.clearMessage();
    ctx.setMode("listing");
    await ctx.refreshListing({ showLoading: true });
  }

  function renderMissing(path) {
    missingEl.replaceChildren();
    const paragraph = document.createElement("p");
    paragraph.textContent = `找不到这个路径：${path}`;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button";
    button.dataset.goRoot = "1";
    button.textContent = "回到根目录";
    missingEl.append(paragraph, button);
    ctx.setMode("missing");
  }

  async function openEntry(name) {
    const entry = state.entries.find((item) => item.name === name);
    if (entry === undefined) return;
    if (entry.kind === "dir") await navigateDir(joinPath(state.cwd, name));
    else await openFileByName(name);
  }

  async function openInitial(path) {
    if (path === "") {
      state.cwd = "";
      ctx.setMode("listing");
      await ctx.refreshListing({ showLoading: true });
      return;
    }
    let stat;
    try {
      stat = await opfs.stat(path);
    } catch {
      if (isAborted()) return;
      if (openVirtualConfig(path)) return;
      state.cwd = "";
      state.open = null;
      state.missing = path;
      renderMissing(path);
      return;
    }
    if (isAborted()) return;
    if (stat.kind === "dir") {
      state.cwd = path;
      state.open = null;
      ctx.setMode("listing");
      await ctx.refreshListing({ showLoading: true });
      return;
    }
    state.cwd = parentPath(path);
    state.open = null;
    ctx.setMode("listing");
    await openFileByName(baseName(path), { updateHash: false });
    if (state.view === "listing" && !isAborted()) await ctx.refreshListing({ showLoading: true });
  }

  return { openInitial, openEntry, openFileByName, navigateDir, readFileDescriptor, makeOpen };
}
