import * as opfs from "../opfs.js";
import { alertDialog, fileHash } from "../ui.js";
import { joinPath, parentPath } from "../files/paths.js";
import { buildUploadTree, fileNodes } from "../files/tree.js";
import { sortEntries } from "../files/browse.js";
import { createSelectionModel } from "../files/selection.js";
import { filesPageMarkup } from "../files/markup.js";
import { buildRow, renderBreadcrumb as renderBreadcrumbView } from "../files/listing-view.js";
import { createRowMenu } from "../files/row-menu.js";
import { createFileView } from "../files/file-view.js";
import { createUploader } from "../files/upload.js";
import { createMover } from "../files/move.js";
import { createDownloader } from "../files/download.js";
import { createEntryActions } from "../files/entry-actions.js";
import { createSaver } from "../files/save.js";
import { createNavigator } from "../files/navigator.js";
import { createDropTargets } from "../files/drop.js";
import { displayPath } from "../files/format.js";

export function renderFilesPage(page, route, _actions, { signal }) {
  page.innerHTML = filesPageMarkup();

  const $ = (selector) => page.querySelector(selector);
  const host = page.closest("#home");
  const filesPage = $("#files-page");
  const breadcrumbEl = $("#file-breadcrumb");
  const selectModeButton = $("#file-select-mode");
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
  const selectionOpenButton = $("#file-selection-open");
  const selectionRenameButton = $("#file-selection-rename");
  const selectionDownloadButton = $("#file-selection-download");
  const selectionCutButton = $("#file-selection-cut");
  const selectionDeleteButton = $("#file-selection-delete");
  const selectionClearButton = $("#file-selection-clear");
  const selectAllEl = $("#file-select-all");
  const sortSelect = $("#file-sort");
  const pasteButton = $("#file-paste");
  const viewEl = $("#file-view");
  const missingEl = $("#file-missing");
  const editor = $("#file-editor");
  const rowMenuEl = $("#file-row-menu");
  const uploadInput = $("#file-upload-input");
  const uploadFolderInput = $("#file-upload-folder-input");

  const compactQuery = window.matchMedia("(max-width: 720px)");
  const selection = createSelectionModel();
  const state = {
    cwd: "",
    entries: [],
    view: "listing",
    open: null,
    missing: "",
    busy: null,
    loading: false,
    listingError: false,
    listRun: 0,
    sort: "name",
    clipboard: null,
    drag: null,
    dropTarget: null,
    compact: compactQuery.matches
  };

  const rowMenu = createRowMenu({
    menuEl: rowMenuEl,
    signal,
    onAction: (action, names) => void runRowMenuAction(action, names)
  });

  const fileView = createFileView(
    {
      editor,
      fileTitleEl: $("#file-title"),
      fileMetaEl: $("#file-meta"),
      fileStateEl: $("#file-state"),
      saveButton: $("#file-save"),
      downloadButton: $("#file-download"),
      renameButton: $("#file-rename"),
      deleteButton: $("#file-delete"),
      hintEl: $("#file-hint"),
      infoEl: $("#file-info")
    },
    {
      getOpen: () => state.open,
      getCwd: () => state.cwd,
      isBusy,
      onDirtyChange: updateHostDirty
    }
  );

  const navigator = createNavigator({
    page,
    state,
    selection,
    fileView,
    editor,
    missingEl,
    isBusy,
    isAborted,
    clearMessage,
    showMessage,
    describeError,
    refreshListing,
    setMode,
    closeRowMenu,
    closePathMenus,
    updateHostDirty
  });

  const uploader = createUploader({
    page,
    isBusy,
    isAborted,
    beginBusy,
    endBusy,
    setProgressText,
    setProgressValue,
    showMessage,
    describeError,
    displayPath,
    refreshAfterChange
  });

  const mover = createMover({ page, isBusy, isAborted, beginBusy, endBusy, showMessage, describeError, displayPath, refreshAfterChange });

  const downloader = createDownloader({
    page,
    getCwd: () => state.cwd,
    isBusy,
    beginBusy,
    endBusy,
    describeError
  });

  const dropTargets = createDropTargets({
    page,
    signal,
    listEl,
    listingEl,
    listWrapEl,
    state,
    selection,
    entriesForNames,
    isBusy,
    mover,
    uploader
  });

  const entryActions = createEntryActions({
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
    openFileByName: (name, options) => navigator.openFileByName(name, options),
    setMode,
    updateHostDirty
  });

  const saver = createSaver({
    page,
    state,
    editor,
    fileView,
    isBusy,
    runBusy,
    clearMessage,
    showMessage,
    describeError,
    entryPath,
    readFileDescriptor: navigator.readFileDescriptor,
    makeOpen: navigator.makeOpen
  });

  function isAborted() {
    return signal.aborted || !page.isConnected;
  }

  function isBusy() {
    return state.busy !== null;
  }

  function entryPath(name) {
    return joinPath(state.cwd, name);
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
    for (const element of [listingEl, viewEl, missingEl, breadcrumbEl]) element.inert = true;
    closeRowMenu();
    closePathMenus();
    if (controller !== null) signal.addEventListener("abort", abort, { once: true });
    updateSelectionUi();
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
    for (const element of [listingEl, viewEl, missingEl, breadcrumbEl]) element.inert = false;
    fileView.update();
    updateSelectionUi();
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

  async function refreshAfterChange() {
    if (isAborted()) return;
    if (state.view === "listing") await refreshListing();
  }

  // ---------- breadcrumb and mode ----------

  function renderBreadcrumb() {
    renderBreadcrumbView(breadcrumbEl, {
      cwd: state.cwd,
      view: state.view,
      compact: state.compact
    });
  }

  function closePathMenus(restoreFocus = false) {
    const openMore = breadcrumbEl.querySelector('.path-more[aria-expanded="true"]');
    for (const menu of breadcrumbEl.querySelectorAll(".path-menu")) {
      menu.hidden = true;
    }
    for (const more of breadcrumbEl.querySelectorAll(".path-more")) {
      more.setAttribute("aria-expanded", "false");
    }
    if (restoreFocus && openMore instanceof HTMLElement) openMore.focus();
  }

  function pathMenuOpen() {
    return breadcrumbEl.querySelector(".path-menu:not([hidden])") !== null;
  }

  function togglePathMenu(more) {
    if (isBusy()) return;
    const menu = more.nextElementSibling;
    if (!(menu instanceof HTMLElement)) return;
    const wasOpen = !menu.hidden;
    closePathMenus();
    if (wasOpen) return;
    closeRowMenu();
    menu.hidden = false;
    more.setAttribute("aria-expanded", "true");
  }

  function setMode(mode) {
    state.view = mode;
    if (mode !== "listing") selection.leave();
    listingEl.hidden = mode !== "listing";
    viewEl.hidden = mode !== "file";
    missingEl.hidden = mode !== "missing";
    selectModeButton.hidden = mode !== "listing";
    closePathMenus();
    renderBreadcrumb();
    updateSelectionUi();
  }

  // ---------- listing ----------

  function sortedNames() {
    return sortEntries(state.entries, state.sort).map((entry) => entry.name);
  }

  function entriesForNames(names) {
    return names
      .map((name) => state.entries.find((entry) => entry.name === name))
      .filter((entry) => entry !== undefined);
  }

  function selectedEntries() {
    return entriesForNames(selection.names());
  }

  function updateSelectionUi() {
    const active = selection.isActive();
    const rows = listEl.querySelectorAll("tr.file-row");
    for (const row of rows) {
      const selected = active && selection.has(row.dataset.name);
      row.classList.toggle("is-selected", selected);
      row.setAttribute("aria-selected", String(selected));
      const checkbox = row.querySelector(".file-check");
      if (checkbox !== null) {
        checkbox.checked = selected;
        checkbox.disabled = !active || isBusy();
      }
    }
    const count = active ? selection.size : 0;
    selectAllEl.checked = active && state.entries.length > 0 && count === state.entries.length;
    selectAllEl.indeterminate = active && count > 0 && count < state.entries.length;
    selectAllEl.disabled = !active || isBusy();
    selectionBarEl.hidden = !active || state.view !== "listing";
    selectionCountEl.textContent = `已选 ${count} 项`;
    selectionOpenButton.disabled = count !== 1;
    selectionRenameButton.disabled = count !== 1;
    selectionDownloadButton.disabled = count === 0;
    selectionCutButton.disabled = count === 0;
    selectionDeleteButton.disabled = count === 0;
    selectionClearButton.disabled = count === 0;
    selectModeButton.hidden = state.view !== "listing";
    selectModeButton.disabled = isBusy() || state.view !== "listing";
    selectModeButton.setAttribute("aria-pressed", String(active));
    selectModeButton.textContent = active ? "完成" : "选择";
    filesPage.dataset.selecting = active ? "1" : "";
    pasteButton.hidden = state.clipboard === null || state.view !== "listing";
    pasteButton.disabled = state.clipboard === null;
  }

  function renderListingBody() {
    const sorted = sortEntries(state.entries, state.sort);
    listEl.replaceChildren();
    loadingEl.hidden = !state.loading;
    if (!state.loading) {
      for (const entry of sorted) listEl.append(buildRow(entry, entryPath(entry.name)));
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
      selection.leave();
      history.replaceState(null, "", fileHash(parent));
      renderBreadcrumb();
      showMessage(`目录已不存在：${displayPath(missing)}`, "error");
      await refreshListing({ showLoading: true });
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
    selection.sync(names);
    closeRowMenu();
    renderListingBody();
  }

  function focusRow(name) {
    const row = [...listEl.querySelectorAll("tr.file-row")].find((item) => item.dataset.name === name);
    if (row !== undefined) row.focus();
  }

  // ---------- message helpers for dialogs and errors ----------

  async function alertFailure(title, error) {
    await alertDialog(page, { title, message: describeError(error) });
  }

  // ---------- selection and row actions ----------

  function enterSelectionMode() {
    if (isBusy() || state.view !== "listing") return;
    closeRowMenu();
    closePathMenus();
    selection.enter();
    updateSelectionUi();
  }

  function exitSelectionMode() {
    selection.leave();
    updateSelectionUi();
  }

  function selectRange(name) {
    selection.selectRange(sortedNames(), name);
    updateSelectionUi();
  }

  function selectAll() {
    selection.selectAll(sortedNames());
    updateSelectionUi();
  }

  function clearSelection() {
    selection.clear();
    updateSelectionUi();
  }

  function closeRowMenu() {
    rowMenu.close();
  }

  function menuNamesForRow(name) {
    if (!selection.isActive()) return [name];
    if (!selection.has(name)) {
      selection.add(name);
      updateSelectionUi();
    }
    return selection.names();
  }

  function openRowMenuFor(names, x, y, trigger) {
    if (isBusy() || names.length === 0) return;
    closePathMenus();
    const entries = entriesForNames(names);
    const hasDir = entries.some((entry) => entry.kind === "dir");
    rowMenu.open(names, x, y, trigger, {
      canOpen: names.length === 1,
      canRename: names.length === 1,
      downloadLabel: names.length > 1 || hasDir ? "下载为 zip" : "下载",
      deleteLabel: names.length > 1 ? `删除 ${names.length} 项` : "删除"
    });
  }

  async function runRowMenuAction(action, names) {
    if (action === "open" && names.length === 1) await navigator.openEntry(names[0]);
    else if (action === "rename" && names.length === 1) await entryActions.promptRename(names[0]);
    else if (action === "download") await downloadNames(names);
    else if (action === "delete") await entryActions.deleteTargets(names);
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
    const result = await mover.moveItemsToDir(clipboard.cwd, clipboard.items, state.cwd);
    if (result.canceled) return;
    if (result.keepClipboard) {
      state.clipboard = clipboard;
    } else {
      const remaining = [...(result.failed ?? []), ...(result.skipped ?? [])];
      state.clipboard = remaining.length === 0 ? null : { cwd: clipboard.cwd, items: remaining };
    }
    updateSelectionUi();
  }

  // ---------- downloads ----------

  async function downloadNames(names) {
    await downloader.downloadEntries(entriesForNames(names));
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
      if (!selection.isActive()) {
        void navigator.openEntry(name);
        return;
      }
      if (event.shiftKey) {
        selectRange(name);
        return;
      }
      selection.toggle(name);
      updateSelectionUi();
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
      if (row === null) return;
      selection.set(row.dataset.name, checkbox.checked);
      updateSelectionUi();
    },
    { signal }
  );

  selectAllEl.addEventListener(
    "change",
    () => {
      if (isBusy() || !selection.isActive()) return;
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
        if (selection.isActive()) {
          selection.toggle(name);
          updateSelectionUi();
        } else {
          void navigator.openEntry(name);
        }
      } else if (event.key === " ") {
        if (selection.isActive()) {
          event.preventDefault();
          selection.toggle(name);
          updateSelectionUi();
        }
      } else if (event.key === "F2") {
        event.preventDefault();
        if (selection.isActive()) {
          const names = selection.names();
          if (names.length === 1) void entryActions.promptRename(names[0]);
        } else {
          void entryActions.promptRename(name);
        }
      } else if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        const names = selection.isActive() ? selection.names() : [name];
        if (names.length > 0) void entryActions.deleteTargets(names);
      } else if (event.key === "Escape") {
        if (selection.isActive()) {
          event.preventDefault();
          exitSelectionMode();
        }
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        if (selection.isActive()) {
          event.preventDefault();
          selectAll();
        }
      } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const names = menuNamesForRow(name);
        const rect = row.getBoundingClientRect();
        openRowMenuFor(names, rect.left + 12, rect.bottom, null);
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
      const names = menuNamesForRow(name);
      const trigger = row.querySelector(".file-row-menu-button");
      openRowMenuFor(names, event.clientX, event.clientY, trigger);
    },
    { signal }
  );

  selectModeButton.addEventListener(
    "click",
    () => {
      if (isBusy() || state.view !== "listing") return;
      if (selection.isActive()) exitSelectionMode();
      else enterSelectionMode();
    },
    { signal }
  );

  breadcrumbEl.addEventListener(
    "click",
    (event) => {
      const more = event.target.closest(".path-more");
      if (more !== null) {
        togglePathMenu(more);
        return;
      }
      const target = event.target.closest("[data-dir-path]");
      if (target === null) return;
      if (isBusy()) return;
      closePathMenus();
      void navigator.navigateDir(target.dataset.dirPath);
    },
    { signal }
  );

  page.addEventListener(
    "click",
    (event) => {
      if (!rowMenuEl.hidden && !rowMenuEl.contains(event.target)) {
        const trigger = event.target.closest(".file-row-menu-button");
        if (trigger === null) closeRowMenu();
      }
      const menuButton = event.target.closest(".file-row-menu-button");
      if (menuButton !== null) {
        if (isBusy()) return;
        const name = menuButton.dataset.rowMenu;
        const names = menuNamesForRow(name);
        const rect = menuButton.getBoundingClientRect();
        openRowMenuFor(names, rect.left, rect.bottom + 4, menuButton);
        return;
      }
      if (event.target.closest(".path-fold") === null) closePathMenus();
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
      void uploader.uploadNodes(state.cwd, fileNodes(files));
    },
    { signal }
  );
  uploadFolderInput.addEventListener(
    "change",
    () => {
      const files = [...(uploadFolderInput.files ?? [])];
      uploadFolderInput.value = "";
      if (files.length === 0) return;
      void uploader.uploadNodes(state.cwd, buildUploadTree(files));
    },
    { signal }
  );

  // ---------- toolbar and view actions ----------

  $("#file-new-folder").addEventListener("click", () => void entryActions.promptNewFolder(), { signal });
  $("#file-new").addEventListener("click", () => void entryActions.promptNewFile(), { signal });
  $("#file-refresh").addEventListener(
    "click",
    async () => {
      if (isBusy()) return;
      clearMessage();
      await refreshListing();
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
  selectionOpenButton.addEventListener("click", () => void runRowMenuAction("open", selection.names()), { signal });
  selectionRenameButton.addEventListener("click", () => void runRowMenuAction("rename", selection.names()), { signal });
  selectionDownloadButton.addEventListener("click", () => void runRowMenuAction("download", selection.names()), { signal });
  selectionCutButton.addEventListener("click", () => cutSelection(), { signal });
  selectionDeleteButton.addEventListener("click", () => void runRowMenuAction("delete", selection.names()), { signal });
  selectionClearButton.addEventListener("click", () => clearSelection(), { signal });

  editor.addEventListener(
    "input",
    () => {
      if (state.open === null || state.open.kind !== "text") return;
      state.open.dirty = editor.value !== state.open.savedText;
      if (messageEl.dataset.tone === "error") clearMessage();
      fileView.update();
    },
    { signal }
  );
  $("#file-save").addEventListener("click", () => void saver.saveOpen(), { signal });
  $("#file-download").addEventListener(
    "click",
    () => {
      if (state.open?.exists) void downloader.downloadFile(state.open.name);
    },
    { signal }
  );
  $("#file-rename").addEventListener("click", () => void entryActions.promptRenameOpen(), { signal });
  $("#file-delete").addEventListener(
    "click",
    () => {
      if (state.open?.exists) void entryActions.deleteTargets([state.open.name], { fromFileView: true });
    },
    { signal }
  );
  $("#file-back").addEventListener("click", () => void navigator.navigateDir(state.cwd), { signal });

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
      if (event.target.closest("[data-go-root]") !== null) void navigator.navigateDir("");
    },
    { signal }
  );

  // ---------- menu and selection keyboard ----------

  page.addEventListener(
    "keydown",
    (event) => {
      if (!rowMenuEl.hidden) {
        if (event.key === "Escape") {
          const trigger = rowMenu.trigger();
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
          return;
        }
      }
      if (pathMenuOpen()) {
        if (event.key === "Escape") {
          event.preventDefault();
          closePathMenus(true);
          return;
        }
      }
      if (event.key === "Escape" && selection.isActive()) {
        if (document.querySelector("dialog[open]") !== null) return;
        const target = event.target;
        if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable='true']")) return;
        event.preventDefault();
        exitSelectionMode();
      }
    },
    { signal }
  );

  window.addEventListener(
    "resize",
    () => {
      closeRowMenu();
      dropTargets.clearDropHighlight();
    },
    { signal }
  );
  compactQuery.addEventListener(
    "change",
    () => {
      state.compact = compactQuery.matches;
      renderBreadcrumb();
    },
    { signal }
  );
  listWrapEl.addEventListener("scroll", () => closeRowMenu(), { signal });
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
      if (state.view === "listing" && key === "x" && selection.isActive() && selection.size > 0) {
        event.preventDefault();
        cutSelection();
      } else if (state.view === "listing" && key === "v" && state.clipboard !== null) {
        event.preventDefault();
        void pasteClipboard();
      }
    },
    { signal }
  );

  void navigator.openInitial(typeof route.path === "string" ? route.path : "");
}
