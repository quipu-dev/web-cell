import * as opfs from "../opfs.js";
import { MACHINE_DEFAULTS, MACHINE_HINTS, machineFileFromPath } from "../machine-config.js";
import { alertDialog, choiceDialog, confirmDialog, fileHash, formatBytes, nameDialog } from "../ui.js";
import { baseName, entryNameError, isAncestor, joinPath, parentPath, replacePrefix } from "../files/paths.js";
import { EDIT_LIMIT_BYTES, classifyBytes, encodeText, imageMime } from "../files/kind.js";
import { planMove, planUploadTree } from "../files/plan.js";
import { buildUploadTree, fileNodes } from "../files/tree.js";
import { createZip } from "../zip.js";

const encoder = new TextEncoder();
const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit"
});

export function renderFilesPage(page, route, _actions, { signal }) {
  page.innerHTML = `
    <div id="files-page" class="page-inner files-page">
      <h1 class="sr-only">文件</h1>
      <div class="files-layout">
        <div id="file-scrim" class="file-scrim" hidden></div>
        <aside id="file-explorer" class="file-explorer" aria-label="目录">
          <div class="file-explorer-head">
            <span class="file-explorer-title">目录</span>
            <button id="file-tree-close" class="button button-quiet file-tree-close" type="button">关闭</button>
          </div>
          <div id="file-tree" class="file-tree" role="tree" aria-label="目录树"></div>
        </aside>
        <section class="file-main" aria-label="文件">
          <div class="file-top">
            <button id="file-drawer-open" class="button button-quiet file-drawer-button" type="button" aria-controls="file-explorer" aria-expanded="false">目录</button>
            <nav id="file-breadcrumb" class="file-path" aria-label="当前位置"></nav>
          </div>
          <div id="file-progress" class="file-progress" role="status" aria-live="polite" hidden>
            <span id="file-progress-text"></span>
            <progress id="file-progress-bar"></progress>
            <button id="file-progress-cancel" class="button button-quiet" type="button" hidden>取消</button>
          </div>
          <div id="file-message" class="file-message" role="status" aria-live="polite" hidden></div>
          <div id="file-listing" class="file-listing" hidden>
            <div class="file-toolbar" role="toolbar" aria-label="当前目录操作">
              <button id="file-new-folder" class="button button-quiet" type="button">新建文件夹</button>
              <button id="file-new" class="button button-quiet" type="button">新建文件</button>
              <button id="file-upload" class="button button-quiet" type="button">上传</button>
              <button id="file-upload-folder" class="button button-quiet" type="button">上传文件夹</button>
              <button id="file-paste" class="button button-quiet" type="button" hidden>粘贴</button>
              <button id="file-refresh" class="button button-quiet" type="button">刷新</button>
              <label class="file-sort-label" for="file-sort">排序
                <select id="file-sort">
                  <option value="name">名称</option>
                  <option value="size">大小</option>
                  <option value="mtime">修改时间</option>
                </select>
              </label>
              <input id="file-upload-input" type="file" multiple hidden>
              <input id="file-upload-folder-input" type="file" webkitdirectory multiple hidden>
            </div>
            <div id="file-selection-bar" class="file-selection-bar" hidden>
              <span id="file-selection-count" class="file-selection-count"></span>
              <button id="file-selection-open" class="button button-quiet" type="button">打开</button>
              <button id="file-selection-rename" class="button button-quiet" type="button">重命名</button>
              <button id="file-selection-download" class="button button-quiet" type="button">下载</button>
              <button id="file-selection-cut" class="button button-quiet" type="button">剪切</button>
              <button id="file-selection-delete" class="button button-quiet file-selection-delete" type="button">删除</button>
              <button id="file-selection-clear" class="button button-quiet" type="button">取消选择</button>
            </div>
            <div id="file-list-wrap" class="file-list-wrap">
              <table class="file-table">
                <thead>
                  <tr>
                    <th class="file-col-check" scope="col"><input id="file-select-all" type="checkbox" aria-label="选择全部"></th>
                    <th scope="col">名称</th>
                    <th scope="col" class="file-col-size">大小</th>
                    <th scope="col" class="file-col-time">修改时间</th>
                    <th class="file-col-menu" scope="col"><span class="sr-only">操作</span></th>
                  </tr>
                </thead>
                <tbody id="file-list"></tbody>
              </table>
              <div id="file-loading" class="editor-empty" hidden>正在读取目录…</div>
              <div id="file-empty" class="editor-empty" hidden><p>这个文件夹是空的。</p></div>
            </div>
          </div>
          <div id="file-view" class="file-view" hidden>
            <div class="file-view-bar">
              <button id="file-back" class="button button-quiet" type="button">返回目录</button>
              <div class="file-view-heading">
                <h2 id="file-title" class="file-title"></h2>
                <div id="file-meta" class="file-meta"></div>
              </div>
              <div class="editor-actions">
                <span id="file-state" class="file-state" role="status"></span>
                <button id="file-save" class="button" type="button" disabled>保存</button>
                <button id="file-download" class="button button-quiet" type="button">下载</button>
                <button id="file-rename" class="button button-quiet" type="button">重命名</button>
                <button id="file-delete" class="button button-quiet" type="button">删除</button>
              </div>
            </div>
            <div id="file-hint" class="file-hint" hidden></div>
            <div id="file-info" class="file-info" hidden></div>
            <textarea id="file-editor" spellcheck="false" aria-label="文件内容" hidden></textarea>
          </div>
          <div id="file-missing" class="file-missing editor-empty" hidden></div>
        </section>
      </div>
      <div id="file-row-menu" class="menu-panel file-row-menu" role="menu" hidden></div>
    </div>
  `;

  const $ = (selector) => page.querySelector(selector);
  const host = page.closest("#home");
  const filesPage = $("#files-page");
  const scrimEl = $("#file-scrim");
  const treeEl = $("#file-tree");
  const breadcrumbEl = $("#file-breadcrumb");
  const messageEl = $("#file-message");
  const progressEl = $("#file-progress");
  const progressTextEl = $("#file-progress-text");
  const progressBarEl = $("#file-progress-bar");
  const progressCancelEl = $("#file-progress-cancel");
  const listingEl = $("#file-listing");
  const listWrapEl = $("#file-list-wrap");
  const listEl = $("#file-list");
  const loadingEl = $("#file-loading");
  const emptyEl = $("#file-empty");
  const selectionBarEl = $("#file-selection-bar");
  const selectionCountEl = $("#file-selection-count");
  const selectAllEl = $("#file-select-all");
  const sortSelect = $("#file-sort");
  const pasteButton = $("#file-paste");
  const viewEl = $("#file-view");
  const missingEl = $("#file-missing");
  const editor = $("#file-editor");
  const fileTitleEl = $("#file-title");
  const fileMetaEl = $("#file-meta");
  const fileStateEl = $("#file-state");
  const saveButton = $("#file-save");
  const downloadButton = $("#file-download");
  const renameButton = $("#file-rename");
  const deleteButton = $("#file-delete");
  const hintEl = $("#file-hint");
  const infoEl = $("#file-info");
  const rowMenuEl = $("#file-row-menu");
  const uploadInput = $("#file-upload-input");
  const uploadFolderInput = $("#file-upload-folder-input");
  const drawerOpenButton = $("#file-drawer-open");

  const state = {
    cwd: "",
    entries: [],
    view: "listing",
    selection: new Set(),
    anchor: null,
    expanded: new Set([""]),
    open: null,
    missing: "",
    busy: null,
    loading: false,
    listingError: false,
    listRun: 0,
    treeRun: 0,
    sort: "name",
    clipboard: null,
    drag: null,
    dropTarget: null,
    menuTrigger: null,
    previewUrl: null,
    previewToken: 0
  };

  function isAborted() {
    return signal.aborted || !page.isConnected;
  }

  function isBusy() {
    return state.busy !== null;
  }

  function displayPath(path) {
    return path === "" ? "根" : path;
  }

  function entryPath(name) {
    return joinPath(state.cwd, name);
  }

  function formatTime(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
    try {
      return timeFormatter.format(new Date(ms));
    } catch {
      return "—";
    }
  }

  function describeError(error, fallback = "操作失败") {
    if (error?.name === "AbortError") return "已取消";
    if (error?.name === "QuotaExceededError") return "浏览器存储空间不足";
    if (error?.name === "NotFoundError") return "条目不存在或已被删除";
    if (error?.name === "TypeMismatchError") return "同名条目的类型不符";
    if (error?.name === "NoModificationAllowedError") return "文件暂时被占用";
    return error?.message ? String(error.message) : fallback;
  }

  function clearMessage() {
    messageEl.textContent = "";
    messageEl.hidden = true;
    messageEl.dataset.tone = "";
  }

  function showMessage(text, tone = "error") {
    messageEl.textContent = text;
    messageEl.dataset.tone = tone;
    messageEl.hidden = false;
  }

  function updateHostDirty() {
    if (host !== null) host.dataset.dirty = state.open?.dirty ? "1" : "";
  }

  function revokePreview() {
    state.previewToken += 1;
    if (state.previewUrl !== null) {
      URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = null;
    }
  }

  async function attachPreview(open) {
    revokePreview();
    const token = state.previewToken;
    let file;
    try {
      file = await opfs.readFileAt(state.cwd, open.name);
    } catch {
      return;
    }
    if (isAborted() || state.open !== open || token !== state.previewToken) return;
    const url = URL.createObjectURL(new Blob([file], { type: open.image }));
    if (isAborted() || state.open !== open || token !== state.previewToken) {
      URL.revokeObjectURL(url);
      return;
    }
    state.previewUrl = url;
    const image = document.createElement("img");
    image.className = "file-preview";
    image.src = url;
    image.alt = `${open.name} 的只读预览`;
    image.loading = "lazy";
    infoEl.append(image);
  }

  function setProgressText(text) {
    if (!isBusy()) return;
    progressTextEl.textContent = text;
  }

  function setProgressValue(loaded, total) {
    if (!isBusy()) return;
    progressBarEl.max = Math.max(1, total);
    progressBarEl.value = Math.min(loaded, total);
  }

  function beginBusy(type, text, { controller = null } = {}) {
    if (isBusy()) return null;
    clearMessage();
    const abort = () => controller.abort();
    state.busy = { type, controller, abort: controller === null ? null : abort };
    progressTextEl.textContent = text;
    progressBarEl.removeAttribute("value");
    progressBarEl.removeAttribute("max");
    progressCancelEl.hidden = controller === null;
    progressEl.hidden = false;
    filesPage.dataset.busy = "1";
    for (const element of [treeEl, listingEl, viewEl, missingEl, breadcrumbEl]) element.inert = true;
    closeRowMenu();
    if (controller !== null) {
      signal.addEventListener("abort", abort, { once: true });
    }
    return controller?.signal;
  }

  function endBusy() {
    if (!isBusy()) return;
    if (state.busy.abort !== null) signal.removeEventListener("abort", state.busy.abort);
    state.busy = null;
    progressEl.hidden = true;
    progressBarEl.removeAttribute("value");
    progressBarEl.removeAttribute("max");
    progressCancelEl.hidden = true;
    delete filesPage.dataset.busy;
    for (const element of [treeEl, listingEl, viewEl, missingEl, breadcrumbEl]) element.inert = false;
    updateFileState();
  }

  async function runBusy(type, text, action) {
    if (isBusy()) return undefined;
    beginBusy(type, text);
    try {
      return await action();
    } finally {
      endBusy();
    }
  }

  // ---------- breadcrumb, drawer, mode ----------

  function renderBreadcrumb() {
    breadcrumbEl.replaceChildren();
    const add = (label, path) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "path-part";
      button.dataset.dirPath = path;
      button.textContent = label;
      if (state.view === "listing" && state.cwd === path) button.setAttribute("aria-current", "page");
      breadcrumbEl.append(button);
    };
    add("根", "");
    let current = "";
    for (const part of state.cwd === "" ? [] : state.cwd.split("/")) {
      current = joinPath(current, part);
      add(part, current);
    }
  }

  function setMode(mode) {
    state.view = mode;
    listingEl.hidden = mode !== "listing";
    viewEl.hidden = mode !== "file";
    missingEl.hidden = mode !== "missing";
    renderBreadcrumb();
    updateSelectionUi();
  }

  function openDrawer() {
    filesPage.classList.add("is-tree-open");
    scrimEl.hidden = false;
    drawerOpenButton.setAttribute("aria-expanded", "true");
  }

  function closeDrawer() {
    filesPage.classList.remove("is-tree-open");
    scrimEl.hidden = true;
    drawerOpenButton.setAttribute("aria-expanded", "false");
  }

  // ---------- directory tree ----------

  function addAncestors(path, includeSelf) {
    state.expanded.add("");
    let current = includeSelf ? path : parentPath(path);
    while (current !== "") {
      state.expanded.add(current);
      current = parentPath(current);
    }
  }

  async function renderTree() {
    const run = ++state.treeRun;
    const stale = () => run !== state.treeRun || isAborted();

    async function appendChildren(container, dirPath, depth) {
      let entries;
      try {
        entries = (await opfs.list(dirPath)).filter((entry) => entry.kind === "dir");
      } catch (error) {
        if (stale()) return;
        const message = document.createElement("li");
        message.className = "tree-message";
        message.setAttribute("role", "none");
        message.textContent = `读取失败：${describeError(error)}`;
        container.append(message);
        return;
      }
      if (stale()) return;
      for (const entry of entries) {
        const childPath = joinPath(dirPath, entry.name);
        const item = await buildItem(childPath, entry.name, depth);
        if (stale()) return;
        if (item !== null) container.append(item);
      }
      if (entries.length === 0) {
        const empty = document.createElement("li");
        empty.className = "tree-empty";
        empty.setAttribute("role", "none");
        empty.textContent = "（无子目录）";
        container.append(empty);
      }
    }

    async function buildItem(path, name, depth) {
      const expanded = state.expanded.has(path);
      const item = document.createElement("li");
      item.className = "tree-item";
      item.setAttribute("role", "treeitem");
      item.setAttribute("aria-expanded", String(expanded));
      item.dataset.treePath = path;

      const row = document.createElement("div");
      row.className = "tree-row";
      row.style.setProperty("--depth", String(depth));
      row.dataset.treePath = path;
      row.dataset.dropDir = path;

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "tree-toggle";
      toggle.dataset.treeToggle = path;
      toggle.setAttribute("aria-label", `${expanded ? "收起" : "展开"} ${name}`);
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.textContent = "›";

      const label = document.createElement("button");
      label.type = "button";
      label.className = "tree-label";
      label.dataset.treeDir = path;
      label.textContent = name;
      label.title = displayPath(path);
      if (state.view !== "missing" && state.cwd === path) label.setAttribute("aria-current", "true");

      row.append(toggle, label);
      item.append(row);
      if (expanded) {
        const children = document.createElement("ul");
        children.className = "tree-children";
        children.setAttribute("role", "group");
        await appendChildren(children, path, depth + 1);
        if (stale()) return null;
        item.append(children);
      }
      return item;
    }

    const root = document.createElement("ul");
    root.className = "tree-root";
    root.setAttribute("role", "group");
    const rootItem = await buildItem("", "根", 0);
    if (stale()) return;
    if (rootItem !== null) root.append(rootItem);
    treeEl.replaceChildren(root);
  }

  // ---------- listing ----------

  function sortEntries(entries) {
    const dirs = entries.filter((entry) => entry.kind === "dir");
    const files = entries.filter((entry) => entry.kind === "file");
    const byName = (a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" });
    dirs.sort(byName);
    if (state.sort === "size") {
      files.sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || byName(a, b));
    } else if (state.sort === "mtime") {
      files.sort((a, b) => (b.mtime ?? -1) - (a.mtime ?? -1) || byName(a, b));
    } else {
      files.sort(byName);
    }
    return [...dirs, ...files];
  }

  function selectedEntries() {
    return state.entries.filter((entry) => state.selection.has(entry.name));
  }

  function selectedNames() {
    return [...state.selection];
  }

  function updateSelectionUi() {
    const rows = listEl.querySelectorAll("tr.file-row");
    for (const row of rows) {
      const selected = state.selection.has(row.dataset.name);
      row.classList.toggle("is-selected", selected);
      row.setAttribute("aria-selected", String(selected));
      const checkbox = row.querySelector(".file-check");
      if (checkbox !== null) checkbox.checked = selected;
    }
    const count = state.selection.size;
    selectAllEl.checked = state.entries.length > 0 && count === state.entries.length;
    selectAllEl.indeterminate = count > 0 && count < state.entries.length;
    selectionBarEl.hidden = state.view !== "listing" || count === 0;
    selectionCountEl.textContent = `已选 ${count} 项`;
    $("#file-selection-open").disabled = count !== 1;
    $("#file-selection-rename").disabled = count !== 1;
    $("#file-selection-download").disabled = count === 0;
    $("#file-selection-cut").disabled = count === 0;
    $("#file-selection-delete").disabled = count === 0;
    pasteButton.hidden = state.clipboard === null || state.view !== "listing";
    pasteButton.disabled = state.clipboard === null;
  }

  function buildRow(entry) {
    const selected = state.selection.has(entry.name);
    const row = document.createElement("tr");
    row.className = "file-row";
    row.dataset.name = entry.name;
    row.dataset.kind = entry.kind;
    row.tabIndex = 0;
    row.draggable = true;
    row.setAttribute("aria-selected", String(selected));
    row.title = entryPath(entry.name);
    if (selected) row.classList.add("is-selected");
    if (entry.kind === "dir") row.dataset.dropDir = entryPath(entry.name);

    const checkCell = document.createElement("td");
    checkCell.className = "file-col-check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "file-check";
    checkbox.checked = selected;
    checkbox.setAttribute("aria-label", `选择 ${entry.name}`);
    checkCell.append(checkbox);
    row.append(checkCell);

    const nameCell = document.createElement("td");
    nameCell.className = "file-col-name";
    const icon = document.createElement("span");
    icon.className = `file-entry-icon ${entry.kind}`;
    icon.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "file-entry-name";
    name.textContent = entry.name;
    nameCell.append(icon, name);
    row.append(nameCell);

    const sizeCell = document.createElement("td");
    sizeCell.className = "file-col-size";
    sizeCell.textContent = entry.kind === "file" && typeof entry.size === "number" ? formatBytes(entry.size) : "—";
    row.append(sizeCell);

    const timeCell = document.createElement("td");
    timeCell.className = "file-col-time";
    timeCell.textContent = entry.kind === "file" ? formatTime(entry.mtime) : "—";
    row.append(timeCell);

    const menuCell = document.createElement("td");
    menuCell.className = "file-col-menu";
    const menuButton = document.createElement("button");
    menuButton.type = "button";
    menuButton.className = "file-row-menu-button";
    menuButton.dataset.rowMenu = entry.name;
    menuButton.setAttribute("aria-label", `${entry.name} 的操作`);
    menuButton.setAttribute("aria-haspopup", "menu");
    menuButton.setAttribute("aria-expanded", "false");
    menuButton.textContent = "⋯";
    menuCell.append(menuButton);
    row.append(menuCell);
    return row;
  }

  function renderListingBody() {
    const sorted = sortEntries(state.entries);
    listEl.replaceChildren();
    loadingEl.hidden = !state.loading;
    if (!state.loading) {
      for (const entry of sorted) listEl.append(buildRow(entry));
    }
    emptyEl.hidden = state.loading || state.listingError || state.entries.length > 0;
    updateSelectionUi();
  }

  async function handleListingFailure(error) {
    state.loading = false;
    if (state.cwd !== "" && error?.name === "NotFoundError") {
      const missing = state.cwd;
      const parent = parentPath(missing);
      state.cwd = parent;
      state.selection.clear();
      state.anchor = null;
      addAncestors(parent, true);
      history.replaceState(null, "", fileHash(parent));
      renderBreadcrumb();
      showMessage(`目录已不存在：${displayPath(missing)}`, "error");
      await refreshListing({ showLoading: true });
      await renderTree();
      return;
    }
    state.entries = [];
    state.listingError = true;
    renderListingBody();
    showMessage(`读取目录失败：${describeError(error)}`, "error");
  }

  async function refreshListing({ showLoading = false } = {}) {
    const run = ++state.listRun;
    if (showLoading) {
      state.loading = true;
      renderListingBody();
    }
    let entries;
    try {
      entries = await opfs.list(state.cwd);
    } catch (error) {
      if (run !== state.listRun || isAborted()) return;
      await handleListingFailure(error);
      return;
    }
    if (run !== state.listRun || isAborted()) return;
    state.loading = false;
    state.listingError = false;
    state.entries = entries;
    const names = new Set(entries.map((entry) => entry.name));
    for (const name of [...state.selection]) {
      if (!names.has(name)) state.selection.delete(name);
    }
    if (state.anchor !== null && !names.has(state.anchor)) state.anchor = null;
    closeRowMenu();
    renderListingBody();
  }

  // ---------- file view ----------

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

  function describeFileKind(kind) {
    if (kind === "text") return "文本文件";
    if (kind === "binary") return "二进制文件";
    return "过大的文件";
  }

  function renderFileView() {
    const open = state.open;
    if (open === null) return;
    const path = joinPath(state.cwd, open.name);
    const kindLabel = open.image === null ? describeFileKind(open.kind) : "图片";
    fileTitleEl.textContent = open.name;
    if (!open.exists) {
      fileMetaEl.textContent = `${kindLabel} · 尚未创建`;
    } else {
      const parts = [kindLabel, formatBytes(open.size), `修改于 ${formatTime(open.mtime)}`];
      fileMetaEl.textContent = parts.join(" · ");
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
    if (open.kind === "text") {
      revokePreview();
    }

    editor.hidden = open.kind !== "text";
    updateFileState();
  }

  function updateFileState() {
    const open = state.open;
    if (open === null) {
      fileStateEl.textContent = "";
      fileStateEl.dataset.tone = "";
      updateHostDirty();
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
    updateHostDirty();
  }

  function clearOpen() {
    revokePreview();
    state.open = null;
    editor.value = "";
    editor.hidden = true;
    updateHostDirty();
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

  function focusRow(name) {
    const row = [...listEl.querySelectorAll("tr.file-row")].find((item) => item.dataset.name === name);
    if (row !== undefined) row.focus();
  }

  async function openFileByName(name, { updateHash = true } = {}) {
    if (isBusy()) return;
    let descriptor;
    try {
      descriptor = await readFileDescriptor(name);
    } catch (error) {
      if (isAborted()) return;
      if (error?.name === "NotFoundError") {
        await refreshListing();
        showMessage(`文件不存在：${name}`, "error");
      } else {
        showMessage(`打不开这个文件：${describeError(error)}`, "error");
      }
      return;
    }
    if (isAborted()) return;
    if (descriptor.kind === "dir") {
      await navigateDir(joinPath(state.cwd, name));
      return;
    }
    revokePreview();
    state.open = makeOpen(name, descriptor);
    state.missing = "";
    state.selection.clear();
    state.anchor = null;
    editor.value = descriptor.kind === "text" ? descriptor.text : "";
    closeRowMenu();
    clearMessage();
    if (updateHash) history.replaceState(null, "", fileHash(entryPath(name)));
    addAncestors(state.cwd, true);
    setMode("file");
    renderFileView();
    void renderTree();
  }

  // ---------- virtual machine configs ----------

  function openVirtualConfig(path) {
    const machineName = machineFileFromPath(path);
    if (machineName === null) return false;
    const name = baseName(path);
    const text = MACHINE_DEFAULTS[machineName];
    revokePreview();
    state.cwd = parentPath(path);
    state.missing = "";
    state.open = makeOpen(
      name,
      { kind: "text", text, bom: false, eol: "lf", size: encoder.encode(text).length, mtime: null },
      { exists: false, virtual: true }
    );
    state.selection.clear();
    state.anchor = null;
    editor.value = text;
    addAncestors(state.cwd, true);
    setMode("file");
    renderFileView();
    void renderTree();
    return true;
  }

  // ---------- navigation and missing paths ----------

  async function navigateDir(path) {
    if (isBusy()) return;
    if (!(await confirmDiscard())) return;
    if (isAborted()) return;
    closeRowMenu();
    closeDrawer();
    clearOpen();
    state.cwd = path;
    state.missing = "";
    state.selection.clear();
    state.anchor = null;
    addAncestors(path, true);
    if (location.hash !== fileHash(path)) history.replaceState(null, "", fileHash(path));
    clearMessage();
    setMode("listing");
    await refreshListing({ showLoading: true });
    await renderTree();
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
    setMode("missing");
    renderBreadcrumb();
  }

  // ---------- message helpers for dialogs and errors ----------

  async function alertFailure(title, error) {
    await alertDialog(page, { title, message: describeError(error) });
  }

  // ---------- selection actions ----------

  function selectOnly(name) {
    state.selection = new Set([name]);
    state.anchor = name;
    updateSelectionUi();
  }

  function toggleSelection(name) {
    if (state.selection.has(name)) state.selection.delete(name);
    else state.selection.add(name);
    state.anchor = name;
    updateSelectionUi();
  }

  function selectRange(targetName) {
    const order = sortEntries(state.entries).map((entry) => entry.name);
    const from = state.anchor === null ? order.indexOf(targetName) : order.indexOf(state.anchor);
    const to = order.indexOf(targetName);
    if (from === -1 || to === -1) {
      selectOnly(targetName);
      return;
    }
    const [start, end] = from <= to ? [from, to] : [to, from];
    state.selection = new Set(order.slice(start, end + 1));
    updateSelectionUi();
  }

  function selectAll() {
    state.selection = new Set(state.entries.map((entry) => entry.name));
    state.anchor = state.entries[0]?.name ?? null;
    updateSelectionUi();
  }

  function clearSelection() {
    state.selection.clear();
    updateSelectionUi();
  }

  async function openEntry(name) {
    const entry = state.entries.find((item) => item.name === name);
    if (entry === undefined) return;
    if (entry.kind === "dir") await navigateDir(entryPath(name));
    else await openFileByName(name);
  }

  // ---------- row menu ----------

  function closeRowMenu() {
    if (rowMenuEl === null) return;
    rowMenuEl.hidden = true;
    rowMenuEl.replaceChildren();
    if (state.menuTrigger !== null) {
      state.menuTrigger.setAttribute("aria-expanded", "false");
      state.menuTrigger = null;
    }
  }

  function openRowMenu(name, x, y, trigger) {
    if (isBusy()) return;
    if (!state.selection.has(name)) selectOnly(name);
    closeRowMenu();
    const count = state.selection.size;
    const entries = selectedEntries();
    const hasDir = entries.some((entry) => entry.kind === "dir");
    const addItem = (action, label, danger = false) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `menu-item${danger ? " danger" : ""}`;
      button.dataset.rowMenuAction = action;
      button.setAttribute("role", "menuitem");
      button.textContent = label;
      rowMenuEl.append(button);
    };
    if (count === 1) {
      addItem("open", "打开");
      addItem("rename", "重命名");
    }
    addItem("download", count > 1 || hasDir ? "下载为 zip" : "下载");
    addItem("delete", count > 1 ? `删除 ${count} 项` : "删除", true);
    rowMenuEl.hidden = false;
    rowMenuEl.style.left = "0px";
    rowMenuEl.style.top = "0px";
    const rect = rowMenuEl.getBoundingClientRect();
    rowMenuEl.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    rowMenuEl.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    state.menuTrigger = trigger ?? null;
    if (trigger) trigger.setAttribute("aria-expanded", "true");
    rowMenuEl.querySelector("button")?.focus();
  }

  async function runRowMenuAction(action) {
    const names = selectedNames();
    closeRowMenu();
    if (action === "open" && names.length === 1) await openEntry(names[0]);
    else if (action === "rename" && names.length === 1) await promptRename(names[0]);
    else if (action === "download") await downloadSelection();
    else if (action === "delete") await deleteTargets(names);
  }

  // ---------- uploads and moves ----------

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
    const picked = await choiceDialog(page, {
      title: `上传到 ${displayPath(targetDir)}`,
      message: `有 ${conflicts.length} 个同名条目：${conflictSummary(conflicts)}。`,
      options,
      confirmLabel: "开始上传"
    });
    return picked;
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
    const topSuccess = new Set();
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
            if (action.dir === "") topSuccess.add(action.name);
          } catch (error) {
            const failedPath = joinPath(action.dir, action.name);
            failedDirs.add(failedPath);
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
            if (action.dir === "") topSuccess.add(action.name);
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

    if (targetDir === state.cwd && state.view === "listing" && topSuccess.size > 0) {
      state.selection = new Set(topSuccess);
      state.anchor = [...topSuccess][0] ?? null;
    }
    if (!isAborted()) {
      if (state.view === "listing") await refreshListing();
      void renderTree();
    }

    if (isAborted()) return;
    const summary = [];
    if (writtenFiles > 0) summary.push(`上传 ${writtenFiles} 个文件`);
    if (createdDirs > 0) summary.push(`创建 ${createdDirs} 个文件夹`);
    if (skipped > 0) summary.push(`跳过 ${skipped} 项`);
    if (failures.length > 0) summary.push(`失败 ${failures.length} 项`);
    const target = displayPath(targetDir);
    if (canceled) {
      showMessage(`已取消上传到 ${target}${summary.length > 0 ? `：${summary.join("，")}` : ""}。`, "info");
    } else if (failures.length > 0) {
      const detail = failures
        .slice(0, 6)
        .map((failure) => `${failure.name || "上传"}：${describeError(failure.error)}`)
        .join("\n");
      showMessage(`上传到 ${target} 完成，但有失败：${summary.join("，")}。\n${detail}`, "error");
    } else if (summary.length === 0) {
      showMessage(`没有需要上传的条目。`, "info");
    } else {
      showMessage(`已上传到 ${target}：${summary.join("，")}。`, "success");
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
      if (!isAborted()) showMessage(`读取拖入的内容失败：${describeError(error)}`, "error");
    }
  }

  async function moveItemsToDir(sourceCwd, items, targetDir) {
    if (isBusy() || items.length === 0) return { moved: 0, failed: items };
    if (sourceCwd === targetDir) {
      showMessage("目标就是当前目录，没有移动任何条目。", "info");
      return { moved: 0, failed: [] };
    }
    for (const item of items) {
      const sourcePath = joinPath(sourceCwd, item.name);
      if (item.kind === "dir" && (targetDir === sourcePath || isAncestor(sourcePath, targetDir))) {
        showMessage("不能把文件夹移动到它自己或它的子目录里。", "error");
        return { moved: 0, failed: items };
      }
    }
    beginBusy("move", "正在移动…");
    const failures = [];
    const skippedItems = [];
    const movedDirs = [];
    let keepClipboard = false;
    let moved = 0;
    try {
      let plan = planMove(items, "keep-both", new Map((await opfs.list(targetDir)).map((entry) => [entry.name, entry.kind])));
      if (plan.conflicts.length > 0) {
        const policy = await choiceDialog(page, {
          title: `移动到 ${displayPath(targetDir)}`,
          message: `目标位置已有同名条目：${conflictSummary(plan.conflicts.map((conflict) => ({ ...conflict, dir: "", name: conflict.name })))}。`,
          options: [
            { value: "keep-both", label: "保留两者", hint: "移动过去的条目自动改名。" },
            { value: "skip", label: "跳过同名", hint: "只移动不冲突的条目。" }
          ],
          confirmLabel: "开始移动"
        });
        if (policy === null) return { moved: 0, failed: [], canceled: true };
        plan = planMove(items, policy, new Map((await opfs.list(targetDir)).map((entry) => [entry.name, entry.kind])));
      }
      for (const action of plan.actions) {
        if (isAborted()) break;
        if (action.op === "skip") {
          skippedItems.push({ name: action.name, kind: action.kind });
          continue;
        }
        if (action.op === "error") {
          failures.push({ item: { name: action.name, kind: action.kind }, error: new Error(action.error) });
          continue;
        }
        try {
          await opfs.moveAt(sourceCwd, action.sourceName, targetDir, action.name);
          moved += 1;
          if (action.kind === "dir") {
            movedDirs.push([joinPath(sourceCwd, action.sourceName), joinPath(targetDir, action.name)]);
          }
        } catch (error) {
          failures.push({ item: { name: action.sourceName, kind: action.kind }, error });
        }
      }
    } catch (error) {
      failures.push({ item: { name: "", kind: "file" }, error });
      keepClipboard = true;
    } finally {
      endBusy();
    }
    if (!isAborted()) {
      for (const [oldPath, newPath] of movedDirs) {
        const next = new Set();
        for (const path of state.expanded) {
          if (path === oldPath || isAncestor(oldPath, path)) {
            next.add(path === oldPath ? newPath : replacePrefix(path, oldPath, newPath));
          } else {
            next.add(path);
          }
        }
        state.expanded = next;
      }
      if (state.view === "listing") await refreshListing();
      void renderTree();
    }
    if (moved > 0 && failures.length === 0 && skippedItems.length === 0) {
      showMessage(`已移动 ${moved} 项到 ${displayPath(targetDir)}。`, "success");
    } else if (failures.length > 0) {
      const detail = failures
        .slice(0, 5)
        .map((failure) => `${failure.item?.name || "移动"}：${describeError(failure.error)}`)
        .join("\n");
      showMessage(`移动到 ${displayPath(targetDir)}：成功 ${moved} 项，失败 ${failures.length} 项。\n${detail}`, "error");
    } else if (skippedItems.length > 0) {
      showMessage(`已移动 ${moved} 项到 ${displayPath(targetDir)}，跳过 ${skippedItems.length} 个同名条目。`, "info");
    } else if (moved === 0) {
      showMessage("没有移动任何条目。", "info");
    }
    return {
      moved,
      failed: failures.map((failure) => failure.item).filter((item) => item.name !== ""),
      skipped: skippedItems,
      keepClipboard
    };
  }

  // ---------- create, rename, delete ----------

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
    state.selection = new Set([name]);
    state.anchor = name;
    await refreshListing();
    addAncestors(state.cwd, true);
    await renderTree();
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
    const nextExpanded = new Set();
    for (const path of state.expanded) {
      if (path === oldPath || isAncestor(oldPath, path)) nextExpanded.add(replacePrefix(path, oldPath, newPath));
      else nextExpanded.add(path);
    }
    state.expanded = nextExpanded;
    if (fromFileView && state.open !== null) {
      state.open.name = newName;
      history.replaceState(null, "", fileHash(newPath));
      renderFileView();
      return;
    }
    state.selection = new Set([newName]);
    state.anchor = newName;
    clearMessage();
    await refreshListing();
    void renderTree();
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
      if (fromFileView && state.open?.name === name) kind = "file";
      else {
        const entry = state.entries.find((item) => item.name === name);
        if (entry !== undefined) kind = entry.kind;
      }
      entries.push({ name, kind });
    }
    const targets = entries.map((entry) => `· ${entry.kind === "dir" ? "[文件夹] " : ""}${joinPath(state.cwd, entry.name)}`);
    const hasDir = entries.some((entry) => entry.kind === "dir");
    const dirtyIncluded = state.open?.dirty && names.includes(state.open.name);
    let message = names.length === 1 ? `${joinPath(state.cwd, names[0])} 会被永久删除。` : `以下 ${entries.length} 个条目会被永久删除：\n${targets.join("\n")}`;
    if (hasDir) message += "\n文件夹及其中的全部内容会一并删除。";
    if (dirtyIncluded) message += "\n其中有未保存的内容，也会丢失。";
    const title = names.length > 1 ? `删除这 ${entries.length} 个条目？` : hasDir ? "删除这个文件夹？" : "删除这个文件？";
    const confirmed = await confirmDialog(page, {
      title,
      message,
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
    for (const name of successes) {
      const full = joinPath(state.cwd, name);
      for (const path of [...state.expanded]) {
        if (path === full || isAncestor(full, path)) state.expanded.delete(path);
      }
    }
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
        revokePreview();
        editor.value = "";
        updateHostDirty();
        state.selection.clear();
        state.anchor = null;
        history.replaceState(null, "", fileHash(state.cwd));
        clearMessage();
        setMode("listing");
        await refreshListing({ showLoading: true });
        void renderTree();
        showMessage(`已删除 ${deletedName}。`, "success");
      } else if (failures.length > 0) {
        showMessage(`删除失败：${describeError(failures[0].error)}`, "error");
        updateFileState();
      }
      return;
    }

    state.selection = new Set(failures.map((failure) => failure.name));
    state.anchor = failures[0]?.name ?? null;
    await refreshListing();
    void renderTree();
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

  // ---------- download ----------

  function triggerDownload(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function downloadFile(name) {
    try {
      const file = await opfs.readFileAt(state.cwd, name);
      triggerDownload(file, name);
    } catch (error) {
      await alertFailure("下载失败", error);
    }
  }

  async function downloadSelection() {
    const entries = selectedEntries();
    if (entries.length === 0) return;
    if (entries.length === 1 && entries[0].kind === "file") {
      await downloadFile(entries[0].name);
      return;
    }
    const zipName = entries.length === 1 ? `${entries[0].name}.zip` : `${state.cwd === "" ? "文件" : baseName(state.cwd)}.zip`;
    beginBusy("download", "正在准备下载…");
    try {
      const zipEntries = [];
      for (const entry of entries) {
        const path = entryPath(entry.name);
        if (entry.kind === "dir") {
          for (const [relative, data] of await opfs.readTreeBytes(path)) {
            zipEntries.push({ path: `${entry.name}/${relative}`, data });
          }
        } else {
          zipEntries.push({ path: entry.name, data: await opfs.readBytes(path) });
        }
      }
      const blob = await createZip(zipEntries);
      endBusy();
      triggerDownload(blob, zipName);
    } catch (error) {
      endBusy();
      await alertFailure("下载失败", error);
    }
  }

  // ---------- clipboard (cut) ----------

  function cutSelection() {
    const entries = selectedEntries();
    if (entries.length === 0) return;
    state.clipboard = { cwd: state.cwd, items: entries.map((entry) => ({ name: entry.name, kind: entry.kind })) };
    updateSelectionUi();
    showMessage(`已剪切 ${entries.length} 项。进入目标目录后点“粘贴”。`, "info");
  }

  async function pasteClipboard() {
    if (isBusy() || state.clipboard === null) return;
    const clipboard = state.clipboard;
    if (clipboard.cwd === state.cwd) {
      showMessage("要移动的条目已经在当前目录里。", "info");
      return;
    }
    const result = await moveItemsToDir(clipboard.cwd, clipboard.items, state.cwd);
    if (result.canceled) return;
    if (result.keepClipboard) {
      state.clipboard = clipboard;
    } else {
      const remaining = [...(result.failed ?? []), ...(result.skipped ?? [])];
      state.clipboard = remaining.length === 0 ? null : { cwd: clipboard.cwd, items: remaining };
    }
    updateSelectionUi();
  }

  // ---------- save ----------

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
    const descriptor = await readFileDescriptor(name);
    if (descriptor.kind === "dir") return;
    const current = makeOpen(name, descriptor, { exists: true });
    revokePreview();
    state.open = current;
    editor.value = descriptor.kind === "text" ? descriptor.text : "";
    renderFileView();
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
        renderFileView();
        if (wasVirtual) {
          addAncestors(state.cwd, true);
          void renderTree();
        }
      } catch (error) {
        showMessage(`保存失败：${describeError(error)}`, "error");
      }
    });
  }

  // ---------- opening initial route ----------

  async function openInitial(path) {
    if (path === "") {
      state.cwd = "";
      addAncestors("", true);
      setMode("listing");
      await refreshListing({ showLoading: true });
      await renderTree();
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
      addAncestors("", true);
      renderMissing(path);
      void renderTree();
      return;
    }
    if (isAborted()) return;
    if (stat.kind === "dir") {
      state.cwd = path;
      state.open = null;
      addAncestors(path, true);
      setMode("listing");
      await refreshListing({ showLoading: true });
      await renderTree();
      return;
    }
    state.cwd = parentPath(path);
    state.open = null;
    addAncestors(state.cwd, true);
    setMode("listing");
    void renderTree();
    await openFileByName(baseName(path), { updateHash: false });
    if (state.view === "listing" && !isAborted()) await refreshListing({ showLoading: true });
  }

  // ---------- events ----------

  function rowFromEvent(event) {
    return event.target.closest(".file-row");
  }

  listEl.addEventListener(
    "click",
    (event) => {
      if (isBusy()) return;
      if (event.target.closest(".file-check") || event.target.closest(".file-row-menu-button")) return;
      const row = rowFromEvent(event);
      if (row === null) return;
      const name = row.dataset.name;
      if (event.shiftKey) {
        selectRange(name);
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        toggleSelection(name);
        return;
      }
      if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) {
        void openEntry(name);
        return;
      }
      selectOnly(name);
    },
    { signal }
  );

  listEl.addEventListener(
    "dblclick",
    (event) => {
      if (isBusy()) return;
      if (event.target.closest(".file-check") || event.target.closest(".file-row-menu-button")) return;
      const row = rowFromEvent(event);
      if (row !== null) void openEntry(row.dataset.name);
    },
    { signal }
  );

  listEl.addEventListener(
    "change",
    (event) => {
      if (isBusy()) return;
      const checkbox = event.target.closest(".file-check");
      if (checkbox === null) return;
      const row = checkbox.closest(".file-row");
      if (row !== null) toggleSelection(row.dataset.name);
    },
    { signal }
  );

  selectAllEl.addEventListener(
    "change",
    () => {
      if (isBusy()) return;
      if (selectAllEl.checked) selectAll();
      else clearSelection();
    },
    { signal }
  );

  listEl.addEventListener(
    "keydown",
    (event) => {
      if (isBusy()) return;
      const row = rowFromEvent(event);
      if (row === null) return;
      if (event.target.closest("input, button, summary, textarea, select")) return;
      const name = row.dataset.name;
      const rows = [...listEl.querySelectorAll("tr.file-row")];
      const index = rows.indexOf(row);
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const next =
          event.key === "ArrowDown"
            ? rows[Math.min(rows.length - 1, index + 1)]
            : event.key === "ArrowUp"
              ? rows[Math.max(0, index - 1)]
              : event.key === "Home"
                ? rows[0]
                : rows[rows.length - 1];
        next?.focus();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        void openEntry(name);
      } else if (event.key === " ") {
        event.preventDefault();
        toggleSelection(name);
      } else if (event.key === "F2") {
        event.preventDefault();
        if (!state.selection.has(name)) selectOnly(name);
        void promptRename(name);
      } else if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        void deleteTargets(selectedNames());
      } else if (event.key === "Escape") {
        event.preventDefault();
        clearSelection();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        selectAll();
      } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        if (!state.selection.has(name)) selectOnly(name);
        const rect = row.getBoundingClientRect();
        openRowMenu(name, rect.left + 12, rect.bottom, null);
      }
    },
    { signal }
  );

  listEl.addEventListener(
    "contextmenu",
    (event) => {
      const row = rowFromEvent(event);
      if (row === null || isBusy()) return;
      event.preventDefault();
      const name = row.dataset.name;
      if (!state.selection.has(name)) selectOnly(name);
      const trigger = row.querySelector(".file-row-menu-button");
      openRowMenu(name, event.clientX, event.clientY, trigger);
    },
    { signal }
  );

  page.addEventListener(
    "click",
    (event) => {
      const action = event.target.closest("[data-row-menu-action]");
      if (action !== null) {
        void runRowMenuAction(action.dataset.rowMenuAction);
        return;
      }
      if (!rowMenuEl.hidden) {
        if (rowMenuEl.contains(event.target)) return;
        const trigger = event.target.closest(".file-row-menu-button");
        if (trigger === null) closeRowMenu();
      }
      const menuButton = event.target.closest(".file-row-menu-button");
      if (menuButton !== null) {
        if (isBusy()) return;
        const rect = menuButton.getBoundingClientRect();
        openRowMenu(menuButton.dataset.rowMenu, rect.left, rect.bottom + 4, menuButton);
        return;
      }
      const toggle = event.target.closest(".tree-toggle");
      if (toggle !== null) {
        if (isBusy()) return;
        const path = toggle.dataset.treeToggle;
        if (state.expanded.has(path)) state.expanded.delete(path);
        else state.expanded.add(path);
        void renderTree();
        return;
      }
      const treeLabel = event.target.closest(".tree-label");
      if (treeLabel !== null) {
        if (isBusy()) return;
        void navigateDir(treeLabel.dataset.treeDir);
        return;
      }
      const crumb = event.target.closest(".path-part");
      if (crumb !== null) {
        if (isBusy()) return;
        void navigateDir(crumb.dataset.dirPath);
      }
    },
    { signal }
  );

  treeEl.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && filesPage.classList.contains("is-tree-open")) {
        closeDrawer();
        drawerOpenButton.focus();
      }
    },
    { signal }
  );

  // ---------- upload inputs ----------

  $("#file-upload").addEventListener(
    "click",
    () => {
      if (!isBusy()) uploadInput.click();
    },
    { signal }
  );
  $("#file-upload-folder").addEventListener(
    "click",
    () => {
      if (!isBusy()) uploadFolderInput.click();
    },
    { signal }
  );
  uploadInput.addEventListener(
    "change",
    () => {
      const files = [...(uploadInput.files ?? [])];
      uploadInput.value = "";
      if (files.length === 0) return;
      void uploadNodes(state.cwd, fileNodes(files));
    },
    { signal }
  );
  uploadFolderInput.addEventListener(
    "change",
    () => {
      const files = [...(uploadFolderInput.files ?? [])];
      uploadFolderInput.value = "";
      if (files.length === 0) return;
      void uploadNodes(state.cwd, buildUploadTree(files));
    },
    { signal }
  );

  // ---------- drag and drop ----------

  function clearDropHighlight() {
    if (state.dropTarget !== null) {
      state.dropTarget.classList.remove("is-drop-target");
      state.dropTarget = null;
    }
  }

  function setDropHighlight(element) {
    if (state.dropTarget === element) return;
    clearDropHighlight();
    if (element !== null) {
      state.dropTarget = element;
      element.classList.add("is-drop-target");
    }
  }

  function dropTargetFor(event) {
    const treeRow = event.target.closest("#file-tree [data-drop-dir]");
    if (treeRow !== null) return { dir: treeRow.dataset.dropDir, element: treeRow };
    const listRow = event.target.closest("#file-list tr.file-row");
    if (listRow !== null) {
      if (listRow.dataset.kind === "dir") {
        return { dir: joinPath(state.cwd, listRow.dataset.name), element: listRow };
      }
      return { dir: state.cwd, element: listWrapEl };
    }
    if (event.target.closest("#file-list-wrap") !== null) return { dir: state.cwd, element: listWrapEl };
    return null;
  }

  function dragoverHandler(event) {
    if (isBusy()) return;
    const types = [...(event.dataTransfer?.types ?? [])];
    if (state.drag === null && !types.includes("Files")) return;
    const target = dropTargetFor(event);
    if (target === null) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = state.drag !== null ? "move" : "copy";
    setDropHighlight(target.element);
  }

  function dragleaveHandler(event) {
    if (state.dropTarget === null) return;
    if (event.relatedTarget !== null && state.dropTarget.contains(event.relatedTarget)) return;
    clearDropHighlight();
  }

  listEl.addEventListener(
    "dragstart",
    (event) => {
      if (isBusy()) {
        event.preventDefault();
        return;
      }
      const row = rowFromEvent(event);
      if (row === null) return;
      const name = row.dataset.name;
      if (!state.selection.has(name)) selectOnly(name);
      const items = selectedEntries().map((entry) => ({ name: entry.name, kind: entry.kind }));
      if (items.length === 0) return;
      state.drag = { cwd: state.cwd, items };
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", items.map((item) => item.name).join("\n"));
      }
    },
    { signal }
  );

  listingEl.addEventListener("dragover", dragoverHandler, { signal });
  listingEl.addEventListener("dragleave", dragleaveHandler, { signal });
  treeEl.addEventListener("dragover", dragoverHandler, { signal });
  treeEl.addEventListener("dragleave", dragleaveHandler, { signal });

  function dropHandler(event) {
    if (isBusy()) return;
    const target = dropTargetFor(event);
    if (target === null) return;
    const types = [...(event.dataTransfer?.types ?? [])];
    if (state.drag === null && !types.includes("Files")) return;
    event.preventDefault();
    clearDropHighlight();
    if (state.drag !== null) {
      const drag = state.drag;
      state.drag = null;
      void moveItemsToDir(drag.cwd, drag.items, target.dir);
      return;
    }
    const captured = captureDrop(event.dataTransfer);
    void uploadDropped(captured, target.dir);
  }

  listingEl.addEventListener("drop", dropHandler, { signal });
  treeEl.addEventListener("drop", dropHandler, { signal });
  page.addEventListener(
    "dragend",
    () => {
      state.drag = null;
      clearDropHighlight();
    },
    { signal }
  );
  page.addEventListener(
    "dragleave",
    (event) => {
      if (event.relatedTarget === null) clearDropHighlight();
    },
    { signal }
  );

  // ---------- toolbar and view actions ----------

  $("#file-new-folder").addEventListener("click", () => void promptNewFolder(), { signal });
  $("#file-new").addEventListener("click", () => void promptNewFile(), { signal });
  $("#file-refresh").addEventListener(
    "click",
    async () => {
      if (isBusy()) return;
      clearMessage();
      await refreshListing();
      void renderTree();
    },
    { signal }
  );
  sortSelect.addEventListener(
    "change",
    () => {
      state.sort = sortSelect.value;
      closeRowMenu();
      renderListingBody();
    },
    { signal }
  );
  pasteButton.addEventListener("click", () => void pasteClipboard(), { signal });
  $("#file-selection-open").addEventListener("click", () => void runRowMenuAction("open"), { signal });
  $("#file-selection-rename").addEventListener("click", () => void runRowMenuAction("rename"), { signal });
  $("#file-selection-download").addEventListener("click", () => void runRowMenuAction("download"), { signal });
  $("#file-selection-cut").addEventListener("click", () => cutSelection(), { signal });
  $("#file-selection-delete").addEventListener("click", () => void runRowMenuAction("delete"), { signal });
  $("#file-selection-clear").addEventListener("click", () => clearSelection(), { signal });

  editor.addEventListener(
    "input",
    () => {
      if (state.open === null || state.open.kind !== "text") return;
      state.open.dirty = editor.value !== state.open.savedText;
      if (messageEl.dataset.tone === "error") clearMessage();
      updateFileState();
    },
    { signal }
  );
  saveButton.addEventListener("click", () => void saveOpen(), { signal });
  downloadButton.addEventListener(
    "click",
    () => {
      if (state.open?.exists) void downloadFile(state.open.name);
    },
    { signal }
  );
  renameButton.addEventListener("click", () => void promptRenameOpen(), { signal });
  deleteButton.addEventListener(
    "click",
    () => {
      if (state.open?.exists) void deleteTargets([state.open.name], { fromFileView: true });
    },
    { signal }
  );
  $("#file-back").addEventListener("click", () => void navigateDir(state.cwd), { signal });

  $("#file-drawer-open").addEventListener("click", () => openDrawer(), { signal });
  $("#file-tree-close").addEventListener("click", () => closeDrawer(), { signal });
  scrimEl.addEventListener("click", () => closeDrawer(), { signal });

  progressCancelEl.addEventListener(
    "click",
    () => {
      if (state.busy?.controller !== null && state.busy?.controller !== undefined) {
        state.busy.controller.abort();
        setProgressText("正在取消…");
      }
    },
    { signal }
  );

  missingEl.addEventListener(
    "click",
    (event) => {
      if (event.target.closest("[data-go-root]") !== null) void navigateDir("");
    },
    { signal }
  );

  // ---------- row-menu keyboard and outside close ----------

  page.addEventListener(
    "keydown",
    (event) => {
      if (rowMenuEl.hidden) return;
      if (event.key === "Escape") {
        const trigger = state.menuTrigger;
        closeRowMenu();
        trigger?.focus();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = [...rowMenuEl.querySelectorAll("button")];
        if (items.length === 0) return;
        const index = items.indexOf(document.activeElement);
        event.preventDefault();
        const next = event.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
        items[next]?.focus();
      }
    },
    { signal }
  );

  window.addEventListener(
    "resize",
    () => {
      closeRowMenu();
      closeDropHighlight();
    },
    { signal }
  );
  listWrapEl.addEventListener("scroll", () => closeRowMenu(), { signal });
  treeEl.addEventListener("scroll", () => closeRowMenu(), { signal });
  window.addEventListener("scroll", () => closeRowMenu(), { signal });

  // ---------- page lifecycle ----------

  window.addEventListener(
    "beforeunload",
    (event) => {
      if (!state.open?.dirty) return;
      event.preventDefault();
      event.returnValue = "";
    },
    { signal }
  );

  async function refreshFromExternals() {
    if (isBusy() || isAborted()) return;
    if (document.querySelector("dialog[open]") !== null) return;
    if (state.view === "listing") await refreshListing();
    void renderTree();
  }

  window.addEventListener("focus", () => void refreshFromExternals(), { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) void refreshFromExternals();
    },
    { signal }
  );

  // ---------- global keyboard shortcuts ----------

  page.addEventListener(
    "keydown",
    (event) => {
      if (isBusy()) return;
      if (document.querySelector("dialog[open]") !== null) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']")) return;
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (state.view === "listing" && key === "x" && state.selection.size > 0) {
        event.preventDefault();
        cutSelection();
      } else if (state.view === "listing" && key === "v" && state.clipboard !== null) {
        event.preventDefault();
        void pasteClipboard();
      }
    },
    { signal }
  );

  void openInitial(typeof route.path === "string" ? route.path : "");
}
