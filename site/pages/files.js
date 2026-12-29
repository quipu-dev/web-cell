import * as opfs from "../opfs.js";
import { MACHINE_DEFAULTS, MACHINE_HINTS, machineFileFromPath } from "../machine-config.js";
import {
  alertDialog,
  bindMenus,
  confirmDialog,
  fileHash,
  parentPath,
  promptDialog
} from "../ui.js";

export function renderFilesPage(page, route, _actions, { signal }) {
  page.innerHTML = `
    <div id="files-page" class="page-inner files-page">
      <h1 class="sr-only">文件</h1>
      <div class="files-layout">
        <aside class="file-explorer" aria-label="文件浏览器">
          <div class="file-toolbar">
            <button id="file-new" class="button button-quiet" type="button">新建文件</button>
            <button id="file-upload" class="button button-quiet" type="button">上传</button>
            <button id="file-refresh" class="button button-quiet" type="button">刷新</button>
            <input id="file-upload-input" type="file" hidden>
          </div>
          <div id="file-tree" class="file-tree" aria-label="文件树"></div>
        </aside>
        <section class="file-editor" aria-label="文件编辑器">
          <div class="editor-bar">
            <div id="file-path" class="file-path" aria-live="polite">未选择文件</div>
            <div id="file-actions" class="editor-actions" hidden>
              <span id="file-state" class="file-state" role="status"></span>
              <button id="file-save" class="button" type="button" disabled>保存</button>
              <button id="file-download" class="button" type="button">下载</button>
              <details id="file-menu" class="menu">
                <summary class="menu-trigger" aria-label="文件操作">⋯</summary>
                <div class="menu-panel">
                  <button id="file-delete" class="menu-item danger" type="button">删除</button>
                </div>
              </details>
            </div>
          </div>
          <div id="file-hint" class="file-hint" hidden></div>
          <div id="file-message" class="file-message" role="alert" hidden></div>
          <div id="file-empty" class="editor-empty">
            <p>从左侧选择文件。</p>
          </div>
          <textarea id="file-editor" spellcheck="false" aria-label="文件内容" hidden></textarea>
        </section>
      </div>
    </div>
  `;

  const $ = (selector) => page.querySelector(selector);
  const treeEl = $("#file-tree");
  const editor = $("#file-editor");
  const pathEl = $("#file-path");
  const actionsEl = $("#file-actions");
  const stateEl = $("#file-state");
  const saveButton = $("#file-save");
  const hintEl = $("#file-hint");
  const messageEl = $("#file-message");
  const emptyEl = $("#file-empty");
  const uploadInput = $("#file-upload-input");
  const fileMenu = $("#file-menu");

  const state = {
    selectedPath: "",
    selectedDir: "",
    savedText: "",
    exists: false,
    dirty: false,
    busy: false,
    treeRun: 0
  };
  const expanded = new Set();

  bindMenus(page, signal);

  window.addEventListener(
    "beforeunload",
    (event) => {
      if (!state.dirty) return;
      event.preventDefault();
      event.returnValue = "";
    },
    { signal }
  );

  function addAncestors(path, includeSelf) {
    let current = includeSelf ? path : parentPath(path);
    while (current !== "") {
      expanded.add(current);
      current = parentPath(current);
    }
  }

  function updateHash() {
    const next = fileHash(state.selectedPath);
    if (location.hash !== next) history.replaceState(null, "", next);
  }

  function renderPath(path) {
    pathEl.replaceChildren();
    if (path === "") {
      pathEl.textContent = "未选择文件";
      return;
    }
    for (const part of path.split("/")) {
      const span = document.createElement("span");
      span.className = "path-part";
      span.textContent = part;
      pathEl.append(span);
    }
  }

  function renderHint() {
    const hints = [];
    const machineName = machineFileFromPath(state.selectedPath);
    if (machineName !== null) hints.push(MACHINE_HINTS[machineName]);
    if (!state.exists) hints.push("文件还不存在，保存后创建。");
    hintEl.textContent = hints.join(" ");
    hintEl.hidden = hints.length === 0;
  }

  function showFileMessage(message) {
    messageEl.textContent = message;
    messageEl.hidden = false;
  }

  function clearFileMessage() {
    messageEl.textContent = "";
    messageEl.hidden = true;
  }

  function resetEmpty() {
    emptyEl.replaceChildren();
    const paragraph = document.createElement("p");
    paragraph.textContent = "从左侧选择文件。";
    emptyEl.append(paragraph);
  }

  function updateFileState() {
    if (!page.isConnected) return;
    const visible = state.selectedPath !== "";
    actionsEl.hidden = !visible;
    stateEl.textContent = state.dirty ? "有未保存的更改" : state.exists ? "已保存" : "尚未创建";
    stateEl.dataset.tone = state.dirty ? "dirty" : state.exists ? "saved" : "missing";
    saveButton.disabled = state.busy || !(state.dirty || !state.exists);
    fileMenu.hidden = !state.exists;
    const host = page.closest("#home");
    if (host !== null) host.dataset.dirty = state.dirty ? "1" : "";
  }

  function clearFile() {
    state.selectedPath = "";
    state.savedText = "";
    state.exists = false;
    state.dirty = false;
    editor.value = "";
    editor.hidden = true;
    emptyEl.hidden = false;
    resetEmpty();
    actionsEl.hidden = true;
    hintEl.hidden = true;
    clearFileMessage();
    renderPath("");
    updateFileState();
  }

  function showEmpty(message) {
    emptyEl.textContent = "";
    const paragraph = document.createElement("p");
    paragraph.textContent = message;
    emptyEl.append(paragraph);
    emptyEl.hidden = false;
  }

  function applyFile(path, file, { push = false } = {}) {
    state.selectedPath = path;
    state.selectedDir = parentPath(path);
    state.savedText = file.text;
    state.exists = file.exists;
    state.dirty = false;
    editor.value = file.text;
    editor.hidden = false;
    emptyEl.hidden = true;
    clearFileMessage();
    renderPath(path);
    renderHint();
    addAncestors(path, false);
    updateFileState();
    if (push) updateHash();
  }

  async function readFile(path) {
    try {
      return { text: await opfs.readText(path), exists: true };
    } catch (error) {
      const machineName = machineFileFromPath(path);
      if (machineName !== null) return { text: MACHINE_DEFAULTS[machineName], exists: false };
      throw error;
    }
  }

  async function confirmDiscard() {
    if (!state.dirty) return true;
    return await confirmDialog(page, {
      title: "有未保存的更改",
      message: "当前文件中尚未保存的内容会被丢弃。",
      confirmLabel: "放弃更改",
      danger: true
    });
  }

  async function selectFile(path) {
    if (state.selectedPath === path && state.exists) return;
    if (!(await confirmDiscard())) return;
    let file;
    try {
      file = await readFile(path);
    } catch (error) {
      await alertDialog(page, { title: "打不开这个文件", message: error.message });
      return;
    }
    if (signal.aborted || !page.isConnected) return;
    applyFile(path, file, { push: true });
    await renderTree();
  }

  async function appendEntries(container, path, depth, run) {
    let entries = [];
    try {
      entries = await opfs.list(path);
    } catch (error) {
      if (run !== state.treeRun || signal.aborted) return;
      const item = document.createElement("li");
      item.className = "tree-message";
      item.textContent = `读取失败：${error.message}`;
      container.append(item);
      return;
    }
    if (run !== state.treeRun || signal.aborted) return;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path === "" ? entry.name : `${path}/${entry.name}`;
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tree-row";
      button.dataset.path = full;
      button.dataset.kind = entry.kind;
      button.style.setProperty("--depth", String(depth));
      button.title = full;

      const chevron = document.createElement("span");
      chevron.className = "tree-chevron";
      chevron.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      label.className = "tree-label";
      label.textContent = entry.name;
      button.append(chevron, label);

      if (entry.kind === "dir") {
        button.classList.add("dir");
        button.setAttribute("aria-expanded", String(expanded.has(full)));
        button.setAttribute("aria-label", `${expanded.has(full) ? "收起" : "展开"} ${entry.name}`);
        if (state.selectedPath !== "" && state.selectedPath === full) button.setAttribute("aria-current", "true");
        item.append(button);
        if (expanded.has(full)) {
          const children = document.createElement("ul");
          children.className = "tree-children";
          await appendEntries(children, full, depth + 1, run);
          if (run !== state.treeRun || signal.aborted) return;
          item.append(children);
        }
      } else {
        button.classList.add("file");
        if (state.selectedPath === full) button.setAttribute("aria-current", "true");
        item.append(button);
      }
      container.append(item);
    }
  }

  async function renderTree() {
    const run = ++state.treeRun;
    const root = document.createElement("ul");
    root.className = "tree-root";
    await appendEntries(root, "", 0, run);
    if (run !== state.treeRun || signal.aborted || !page.isConnected) return;
    treeEl.replaceChildren(root);
    const selected = treeEl.querySelector('.tree-row[aria-current="true"]');
    selected?.scrollIntoView({ block: "nearest" });
  }

  async function saveSelected() {
    if (state.selectedPath === "" || state.busy) return;
    const text = editor.value;
    if (state.selectedPath.endsWith(".json")) {
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("顶层必须是 JSON 对象");
        }
      } catch (error) {
        showFileMessage(`不是合法 JSON：${error.message}`);
        return;
      }
    }
    const path = state.selectedPath;
    state.busy = true;
    updateFileState();
    try {
      await opfs.writeText(path, text);
      state.savedText = text;
      state.exists = true;
      state.dirty = false;
      clearFileMessage();
      renderPath(path);
      renderHint();
      await renderTree();
    } catch (error) {
      showFileMessage(`保存失败：${error.message}`);
    } finally {
      state.busy = false;
      updateFileState();
    }
  }

  async function deleteSelected() {
    if (state.selectedPath === "" || !state.exists) return;
    const path = state.selectedPath;
    const confirmed = await confirmDialog(page, {
      title: "删除这个文件？",
      message: `${path} 会被永久删除。`,
      confirmLabel: "删除",
      danger: true
    });
    if (!confirmed) return;
    try {
      await opfs.remove(path);
    } catch (error) {
      await alertDialog(page, { title: "删除失败", message: error.message });
      return;
    }
    state.selectedDir = parentPath(path);
    if (state.selectedDir !== "") addAncestors(state.selectedDir, true);
    clearFile();
    state.selectedDir = parentPath(path);
    history.replaceState(null, "", fileHash(state.selectedDir));
    await renderTree();
  }

  function defaultDirectory() {
    if (state.selectedPath !== "") return parentPath(state.selectedPath);
    return state.selectedDir;
  }

  function promptBase() {
    const directory = defaultDirectory();
    return directory === "" ? "cells/" : `${directory}/`;
  }

  function cleanNewPath(path) {
    return path.replace(/\/+$/, "").replace(/^\/+/, "");
  }

  async function createFileAt(path) {
    if (path === "") {
      await alertDialog(page, { title: "路径不完整", message: "请填写文件名。" });
      return;
    }
    if (await opfs.exists(path)) {
      await alertDialog(page, { title: "路径已存在", message: `${path} 已经存在。` });
      return;
    }
    if (!(await confirmDiscard())) return;
    try {
      await opfs.writeText(path, "");
    } catch (error) {
      await alertDialog(page, { title: "新建文件失败", message: error.message });
      return;
    }
    addAncestors(path, false);
    const file = { text: "", exists: true };
    applyFile(path, file, { push: true });
    await renderTree();
  }

  $("#file-new").addEventListener(
    "click",
    async () => {
      const raw = await promptDialog(page, {
        title: "新建文件",
        label: "路径",
        value: promptBase(),
        hint: "从浏览器存储的根目录开始写完整路径。",
        confirmLabel: "创建"
      });
      if (raw === null) return;
      const path = cleanNewPath(raw);
      if (path === "" || raw.endsWith("/")) {
        await alertDialog(page, { title: "路径不完整", message: "请填写包含文件名的完整路径。" });
        return;
      }
      await createFileAt(path);
    },
    { signal }
  );

  $("#file-upload").addEventListener("click", () => uploadInput.click(), { signal });
  uploadInput.addEventListener(
    "change",
    async () => {
      const file = uploadInput.files?.[0];
      if (file === undefined) return;
      const base = defaultDirectory();
      const target = await promptDialog(page, {
        title: "上传文件",
        label: "保存到",
        value: base === "" ? file.name : `${base}/${file.name}`,
        hint: "从浏览器存储的根目录开始写完整路径。",
        confirmLabel: "上传"
      });
      uploadInput.value = "";
      if (target === null) return;
      const path = cleanNewPath(target);
      if (path === "" || target.endsWith("/")) {
        await alertDialog(page, { title: "路径不完整", message: "请填写包含文件名的完整路径。" });
        return;
      }
      if (await opfs.exists(path)) {
        await alertDialog(page, { title: "路径已存在", message: `${path} 已经存在。` });
        return;
      }
      if (!(await confirmDiscard())) return;
      let text;
      try {
        text = await file.text();
      } catch (error) {
        await alertDialog(page, { title: "读取上传文件失败", message: error.message });
        return;
      }
      try {
        await opfs.writeText(path, text);
      } catch (error) {
        await alertDialog(page, { title: "上传失败", message: error.message });
        return;
      }
      addAncestors(path, false);
      applyFile(path, { text, exists: true }, { push: true });
      await renderTree();
    },
    { signal }
  );

  $("#file-refresh").addEventListener(
    "click",
    async () => {
      await renderTree();
    },
    { signal }
  );

  treeEl.addEventListener(
    "click",
    async (event) => {
      const row = event.target.closest(".tree-row");
      if (row === null) return;
      const path = row.dataset.path;
      if (path === undefined) return;
      if (row.dataset.kind === "dir") {
        state.selectedDir = path;
        if (expanded.has(path)) expanded.delete(path);
        else expanded.add(path);
        await renderTree();
        return;
      }
      await selectFile(path);
    },
    { signal }
  );

  saveButton.addEventListener("click", () => void saveSelected(), { signal });
  editor.addEventListener(
    "input",
    () => {
      if (state.selectedPath === "") return;
      state.dirty = editor.value !== state.savedText;
      clearFileMessage();
      updateFileState();
    },
    { signal }
  );
  $("#file-download").addEventListener(
    "click",
    () => {
      if (state.selectedPath === "") return;
      const blob = new Blob([editor.value], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = state.selectedPath.split("/").pop() ?? "file.txt";
      link.click();
      URL.revokeObjectURL(url);
    },
    { signal }
  );
  $("#file-delete").addEventListener(
    "click",
    async () => {
      const menu = $("#file-delete")?.closest("details.menu");
      if (menu) menu.open = false;
      await deleteSelected();
    },
    { signal }
  );

  async function openInitial(path) {
    if (path === "") {
      await renderTree();
      return;
    }
    try {
      const file = await readFile(path);
      if (signal.aborted || !page.isConnected) return;
      applyFile(path, file, { push: false });
      await renderTree();
      return;
    } catch {
      // A directory route is useful when coming from a cell's "文件" action.
    }
    try {
      await opfs.list(path);
      if (signal.aborted || !page.isConnected) return;
      state.selectedDir = path;
      addAncestors(path, true);
      await renderTree();
      return;
    } catch {
      // Fall through and explain the missing path in the editor pane.
    }
    if (!signal.aborted && page.isConnected) {
      showEmpty(`找不到这个路径：${path}`);
      showFileMessage("路径可能已经被删除或移动。");
    }
  }

  void openInitial(typeof route.path === "string" ? route.path : "");
}
