import * as opfs from "../opfs.js";
import { alertDialog, bindMenus, confirmDialog, escapeHtml, fileHash, writeClipboard } from "../ui.js";

const COPY_LABEL = { idle: "复制 ID", copied: "已复制", failed: "复制失败" };

export function renderCellsPage(page, _route, actions, { signal }) {
  page.innerHTML = `
    <div id="cells-page" class="page-inner cells-page">
      <h1 class="sr-only">细胞</h1>
      <div class="cells-head">
        <div id="template-notice" class="template-notice" hidden>
          <a href="#/settings">新细胞模板有更新</a>
        </div>
        <div class="cells-actions">
          <button id="new-cell" class="button button-primary" type="button">新建细胞</button>
          <button id="import-cell" class="button" type="button">导入备份</button>
          <input id="import-file" type="file" accept=".zip,application/zip" hidden>
        </div>
      </div>
      <div id="cell-list" class="cells-list" aria-live="polite">
        <div class="empty">正在读取细胞…</div>
      </div>
      <dialog id="new-cell-dialog" class="site-dialog" aria-labelledby="new-cell-title">
        <form id="new-cell-form" class="dialog-form" novalidate>
          <h2 id="new-cell-title">新建细胞</h2>
          <p class="dialog-copy">使用新建细胞模板，创建后留在细胞列表。</p>
          <label class="field-block" for="new-cell-name">名称</label>
          <input id="new-cell-name" name="name" type="text" placeholder="例如：研究笔记" autocomplete="off" required>
          <p id="new-cell-pending-note" class="field-hint" hidden>创建期间请不要刷新或关闭页面。</p>
          <div id="new-cell-progress" class="create-progress" hidden>
            <progress id="new-cell-progress-bar" max="1" value="0"></progress>
            <span id="new-cell-progress-text" role="status"></span>
          </div>
          <p id="new-cell-error" class="form-error" role="alert" hidden></p>
          <div class="dialog-actions">
            <button id="new-cell-cancel" class="button" type="button">取消</button>
            <button id="new-cell-submit" class="button button-primary" type="submit">创建</button>
          </div>
        </form>
      </dialog>
    </div>
  `;

  const $ = (selector) => page.querySelector(selector);
  const listEl = $("#cell-list");
  const importButton = $("#import-cell");
  const importInput = $("#import-file");
  const newCellButton = $("#new-cell");
  const dialog = $("#new-cell-dialog");
  const form = $("#new-cell-form");
  const nameInput = $("#new-cell-name");
  const submitButton = $("#new-cell-submit");
  const cancelButton = $("#new-cell-cancel");
  const progress = $("#new-cell-progress");
  const progressBar = $("#new-cell-progress-bar");
  const progressText = $("#new-cell-progress-text");
  const pendingNote = $("#new-cell-pending-note");
  const errorEl = $("#new-cell-error");

  let cellsById = new Map();
  let highlightId = null;
  let creating = false;

  bindMenus(page, signal);

  function closeMenu(button) {
    const menu = button.closest("details.menu");
    if (menu !== null) menu.open = false;
  }

  function showCreateError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearCreateError() {
    errorEl.textContent = "";
    errorEl.hidden = true;
  }

  function highlightCell(id) {
    highlightId = id;
    const row = [...listEl.querySelectorAll(".cell-row")].find((item) => item.dataset.cellId === id);
    if (row === undefined) return;
    row.classList.add("is-new");
    const clear = () => {
      row.classList.remove("is-new");
      highlightId = null;
    };
    page.addEventListener("pointerdown", clear, { once: true, signal });
    page.addEventListener("keydown", clear, { once: true, signal });
  }

  function renderEmpty() {
    listEl.innerHTML = `
      <div class="empty-state">
        <p class="empty-title">还没有细胞</p>
        <p>细胞是一页能由 agent 改写、并记住会话的浏览器页面。</p>
      </div>
    `;
  }

  async function refreshCells() {
    if (signal.aborted || !page.isConnected) return;
    let entries = [];
    try {
      entries = (await opfs.list("cells")).filter((entry) => entry.kind === "dir" && !entry.name.startsWith("."));
    } catch {
      entries = [];
    }
    if (signal.aborted || !page.isConnected) return;

    cellsById = new Map();
    const cells = [];
    for (const entry of entries) {
      let name = entry.name;
      try {
        const identity = JSON.parse(await opfs.readText(`cells/${entry.name}/agent.json`));
        if (typeof identity.name === "string" && identity.name !== "") name = identity.name;
      } catch {
        // The directory name still identifies the cell.
      }
      cells.push({ id: entry.name, name });
      cellsById.set(entry.name, { id: entry.name, name });
    }
    if (signal.aborted || !page.isConnected) return;

    if (cells.length === 0) {
      renderEmpty();
      return;
    }
    listEl.innerHTML = `
      <ul class="cell-list">
        ${cells
          .map(
            (cell) => `
              <li class="cell-row${cell.id === highlightId ? " is-new" : ""}" data-cell-id="${escapeHtml(cell.id)}">
                <a class="cell-open" href="#/cell/${encodeURIComponent(cell.id)}">
                  <span class="cell-name">${escapeHtml(cell.name)}</span>
                </a>
                <details class="menu">
                  <summary class="menu-trigger" aria-label="细胞操作">⋯</summary>
                  <div class="menu-panel">
                    <a class="menu-item" href="${fileHash(`cells/${cell.id}`)}">文件</a>
                    <button class="menu-item" type="button" data-act="copy-id">${COPY_LABEL.idle}</button>
                    <button class="menu-item" type="button" data-act="export">导出备份</button>
                    <hr class="menu-rule">
                    <button class="menu-item danger" type="button" data-act="delete">删除</button>
                  </div>
                </details>
              </li>
            `
          )
          .join("")}
      </ul>
    `;
    if (highlightId !== null) highlightCell(highlightId);
  }

  function openNewCellDialog() {
    if (dialog.open) return;
    form.reset();
    clearCreateError();
    progress.hidden = true;
    pendingNote.hidden = true;
    progressBar.value = 0;
    progressBar.max = 1;
    progressText.textContent = "";
    submitButton.disabled = false;
    cancelButton.disabled = false;
    dialog.showModal();
    nameInput.focus();
  }

  newCellButton.addEventListener("click", openNewCellDialog, { signal });
  cancelButton.addEventListener(
    "click",
    () => {
      if (!creating) dialog.close("cancel");
    },
    { signal }
  );
  dialog.addEventListener(
    "cancel",
    (event) => {
      if (creating) event.preventDefault();
    },
    { signal }
  );
  form.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      if (creating) return;
      const name = nameInput.value.trim();
      if (name === "") {
        showCreateError("请填写细胞名称。");
        nameInput.focus();
        return;
      }
      clearCreateError();
      creating = true;
      submitButton.disabled = true;
      cancelButton.disabled = true;
      progress.hidden = false;
      pendingNote.hidden = false;
      progressBar.max = 1;
      progressBar.value = 0;
      progressText.textContent = "正在准备创建…";
      const beforeUnload = (event) => {
        event.preventDefault();
        event.returnValue = "";
      };
      window.addEventListener("beforeunload", beforeUnload);
      try {
        const id = await actions.createCell(name, (update) => {
          const total = typeof update.total === "number" && update.total > 0 ? update.total : 1;
          const done = typeof update.done === "number" ? update.done : 0;
          progressBar.max = total;
          progressBar.value = done;
          const phase = update.phase === "download" ? "正在下载新细胞模板" : "正在准备细胞文件";
          progressText.textContent = `${phase} ${done}/${total}`;
        });
        creating = false;
        dialog.close("created");
        if (!signal.aborted && page.isConnected) {
          highlightId = id;
          await refreshCells();
        }
      } catch (error) {
        creating = false;
        progress.hidden = true;
        pendingNote.hidden = true;
        submitButton.disabled = false;
        cancelButton.disabled = false;
        showCreateError(`新建失败：${error.message}`);
      } finally {
        creating = false;
        window.removeEventListener("beforeunload", beforeUnload);
      }
    },
    { signal }
  );

  importButton.addEventListener(
    "click",
    () => {
      if (!importButton.disabled) importInput.click();
    },
    { signal }
  );
  importInput.addEventListener(
    "change",
    async () => {
      const file = importInput.files?.[0];
      if (file === undefined) return;
      importButton.disabled = true;
      importButton.setAttribute("aria-busy", "true");
      importButton.textContent = "导入中…";
      try {
        const id = await actions.importCell(file);
        if (!signal.aborted && page.isConnected) {
          highlightId = id;
          await refreshCells();
        }
      } catch (error) {
        if (!signal.aborted && page.isConnected) {
          await alertDialog(page, { title: "导入失败", message: error.message });
        }
      } finally {
        importInput.value = "";
        if (!signal.aborted && page.isConnected) {
          importButton.disabled = false;
          importButton.removeAttribute("aria-busy");
          importButton.textContent = "导入备份";
        }
      }
    },
    { signal }
  );

  listEl.addEventListener(
    "click",
    async (event) => {
      const button = event.target.closest("button[data-act]");
      if (button === null) return;
      const row = button.closest(".cell-row");
      if (row === null) return;
      const id = row.dataset.cellId;
      const cell = cellsById.get(id);
      if (cell === undefined) return;
      const action = button.dataset.act;
      if (action === "copy-id") {
        const menu = button.closest("details");
        const copied = await writeClipboard(cell.id);
        if (signal.aborted || !page.isConnected || menu?.open !== true) return;
        button.textContent = copied ? COPY_LABEL.copied : COPY_LABEL.failed;
        button.dataset.state = copied ? "copied" : "failed";
        return;
      }
      closeMenu(button);
      if (action === "export") {
        try {
          await actions.exportCell(cell.id, cell.name);
        } catch (error) {
          if (!signal.aborted && page.isConnected) {
            await alertDialog(page, { title: "导出失败", message: error.message });
          }
        }
        return;
      }
      if (action === "delete") {
        const confirmed = await confirmDialog(page, {
          title: `删除「${cell.name}」？`,
          message: "这个细胞的源码、会话和记忆会一起删除，且不可恢复。",
          confirmLabel: "删除",
          danger: true
        });
        if (!confirmed || signal.aborted || !page.isConnected) return;
        try {
          await actions.deleteCell(cell.id);
          if (highlightId === cell.id) highlightId = null;
          await refreshCells();
        } catch (error) {
          if (!signal.aborted && page.isConnected) {
            await alertDialog(page, { title: "删除失败", message: error.message });
          }
        }
      }
    },
    { signal }
  );

  listEl.addEventListener(
    "toggle",
    (event) => {
      const menu = event.target;
      if (!(menu instanceof HTMLDetailsElement) || !menu.matches("details.menu") || menu.open) return;
      const copy = menu.querySelector('[data-act="copy-id"]');
      if (copy === null) return;
      copy.textContent = COPY_LABEL.idle;
      delete copy.dataset.state;
    },
    { capture: true, signal }
  );

  async function refreshTemplateNotice() {
    try {
      const status = await actions.templateStatus();
      if (!signal.aborted && page.isConnected && status.updateAvailable) {
        const notice = $("#template-notice");
        if (notice !== null) notice.hidden = false;
      }
    } catch {
      // The settings page owns the detailed template error.
    }
  }

  void (async () => {
    await refreshCells();
    await refreshTemplateNotice();
  })();
}
