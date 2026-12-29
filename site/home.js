/**
 * The homepage: cell list, machine model config, and a simple OPFS file
 * browser. It never imports cell code; it is the external repair entry.
 */
import * as opfs from "./opfs.js";

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

export async function renderHome(container, actions) {
  container.innerHTML = `
    <div class="top">
      <h1>Softlet</h1>
      <span class="hint">纯前端细胞：数据在浏览器 OPFS 里，源码可被 agent 自己修改</span>
      <button id="new-cell" type="button">新建 cell</button>
      <button id="import-cell" type="button">导入</button>
      <input id="import-file" type="file" accept=".zip,application/zip" hidden>
      <button id="toggle-machine" type="button">机器配置</button>
    </div>
    <div id="storage-line"></div>
    <div id="template-line">
      <span id="template-text">读取模板状态…</span>
      <button id="template-action" type="button" hidden></button>
      <button id="template-check" type="button">检查更新</button>
    </div>
    <section id="machine-section" hidden>
      <h2>机器配置（这台浏览器，OPFS 的 config/）</h2>
      <div class="panel">
        <div class="tabs" id="machine-tabs">
          <button data-tab="quick" type="button">快速设置</button>
          <button data-tab="AGENTS.md" type="button">AGENTS.md</button>
          <button data-tab="models.json" type="button">models.json</button>
          <button data-tab="settings.json" type="button">settings.json</button>
          <button data-tab="credentials.env" type="button">credentials.env</button>
        </div>
        <div id="machine-quick">
          <div id="machine-issues" class="issues" hidden></div>
          <label>Base URL <input id="machine-base-url" type="text" placeholder="https://api.deepseek.com"></label>
          <label>模型 <input id="machine-model" type="text" placeholder="deepseek-flash"></label>
          <label>API Key <input id="machine-key" type="password" placeholder="sk-..."></label>
          <div><button id="save-machine" type="button">保存</button> <span id="machine-note" class="empty"></span></div>
          <div class="empty">快速设置会写入 config/models.json 的 default provider、config/settings.json 的默认选择，以及 config/credentials.env 里对应的密钥。需要多个 provider 或更多字段时，直接编辑上面几个文件。</div>
        </div>
        <div id="machine-file" hidden>
          <div class="path" id="machine-file-path"></div>
          <textarea id="machine-file-editor" spellcheck="false"></textarea>
          <div class="actions">
            <button id="machine-file-save" type="button">保存</button>
            <span id="machine-file-note" class="empty"></span>
          </div>
          <div class="empty" id="machine-file-hint"></div>
        </div>
      </div>
    </section>
    <div id="home-status" class="status" role="status" hidden></div>
    <section>
      <h2>细胞</h2>
      <div id="cell-list" class="cells"></div>
    </section>
    <section id="files-section">
      <h2>文件（OPFS）</h2>
      <div class="files-layout">
        <div id="file-tree" class="tree"></div>
        <div class="editor">
          <div id="file-path" class="path">未选择文件</div>
          <textarea id="file-editor" spellcheck="false"></textarea>
          <div class="actions">
            <button id="file-save" type="button">保存</button>
            <button id="file-delete" type="button" class="danger">删除</button>
            <button id="file-new" type="button">新建文件</button>
            <button id="file-upload" type="button">上传</button>
            <input id="file-upload-input" type="file" hidden>
            <button id="file-download" type="button">下载</button>
            <button id="file-refresh" type="button">刷新</button>
            <span id="file-note" class="empty"></span>
          </div>
        </div>
      </div>
    </section>
  `;

  const $ = (sel) => container.querySelector(sel);

  // ---------- machine config ----------
  const MACHINE_DEFAULTS = {
    "AGENTS.md": "# 机器级约定\n\n这里的约定会进入每个 cell 的 project_instructions 块（机器级在前）。\n",
    "models.json": `${JSON.stringify(
      {
        providers: {
          official: {
            name: "DeepSeek 官方",
            baseURL: "https://api.deepseek.com",
            apiKeyEnv: "DEEPSEEK_API_KEY",
            models: [{ id: "deepseek-flash", reasoning: true }, { id: "deepseek-chat" }]
          }
        }
      },
      null,
      2
    )}\n`,
    "settings.json": `${JSON.stringify({ defaultProvider: "official", defaultModel: "deepseek-flash" }, null, 2)}\n`,
    "credentials.env": "DEEPSEEK_API_KEY=\n"
  };
  const MACHINE_HINTS = {
    "AGENTS.md": "机器级约定：进入每个 cell 的 project_instructions 块，排在细胞自己的 AGENTS.md 之前。",
    "models.json": "服务目录：providers.<id> 的 baseURL、apiKeyEnv、可选 sessionHeader 和 models 元数据；不含密钥。",
    "settings.json": "机器默认：defaultProvider / defaultModel / 可选 defaultThinkingLevel（auto/off/low/medium/high/max）。选不到时聊天会禁用并报错，不回落官方端点。",
    "credentials.env": "密钥：每行 NAME=value，供 models.json 的 apiKeyEnv 引用。不进细胞目录、不随导出包走。"
  };

  let machineTab = "quick";
  let machineFileCache = new Map();

  const machineNote = (text) => {
    const note = $("#machine-note");
    if (note === null) return;
    note.textContent = text;
    setTimeout(() => {
      if (note.textContent === text) note.textContent = "";
    }, 2000);
  };
  const machineFileNote = (text) => {
    const note = $("#machine-file-note");
    if (note === null) return;
    note.textContent = text;
    setTimeout(() => {
      if (note.textContent === text) note.textContent = "";
    }, 2000);
  };

  async function loadQuickMachine() {
    const machine = await actions.readQuickMachine();
    $("#machine-base-url").value = machine.baseURL;
    $("#machine-model").value = machine.model;
    $("#machine-key").value = machine.apiKey;
    const issues = $("#machine-issues");
    const list = Array.isArray(machine.issues) ? machine.issues : [];
    issues.textContent = list.length === 0 ? "" : `配置检查：\n- ${list.join("\n- ")}`;
    issues.hidden = list.length === 0;
  }

  async function showMachineTab(tab) {
    machineTab = tab;
    for (const button of container.querySelectorAll("#machine-tabs button")) {
      button.classList.toggle("active", button.dataset.tab === tab);
    }
    const quick = $("#machine-quick");
    const fileBox = $("#machine-file");
    if (tab === "quick") {
      quick.hidden = false;
      fileBox.hidden = true;
      await loadQuickMachine();
      return;
    }
    quick.hidden = true;
    fileBox.hidden = false;
    $("#machine-file-path").textContent = `config/${tab}`;
    $("#machine-file-hint").textContent = MACHINE_HINTS[tab] ?? "";
    let text = machineFileCache.get(tab);
    if (text === undefined) {
      text = await actions.readMachineFile(tab);
      if (text === undefined) {
        text = MACHINE_DEFAULTS[tab] ?? "";
        machineFileNote("文件还不存在，保存后创建");
      }
      machineFileCache.set(tab, text);
    }
    $("#machine-file-editor").value = text;
  }

  $("#toggle-machine").addEventListener("click", async () => {
    const section = $("#machine-section");
    section.hidden = !section.hidden;
    if (!section.hidden) await showMachineTab(machineTab);
  });
  for (const button of container.querySelectorAll("#machine-tabs button")) {
    button.addEventListener("click", () => void showMachineTab(button.dataset.tab));
  }
  $("#save-machine").addEventListener("click", async () => {
    try {
      await actions.saveQuickMachine({
        baseURL: $("#machine-base-url").value.trim() || "https://api.deepseek.com",
        model: $("#machine-model").value.trim() || "deepseek-flash",
        apiKey: $("#machine-key").value.trim()
      });
      machineFileCache = new Map();
      machineNote("已保存");
    } catch (error) {
      machineNote(`保存失败：${error.message}`);
    }
  });
  $("#machine-file-save").addEventListener("click", async () => {
    const tab = machineTab;
    if (tab === "quick") return;
    const text = $("#machine-file-editor").value;
    if (tab.endsWith(".json")) {
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("顶层必须是 JSON 对象");
      } catch (error) {
        machineFileNote(`不是合法 JSON：${error.message}`);
        return;
      }
    }
    try {
      await actions.writeMachineFile(tab, text);
      machineFileCache.set(tab, text);
      machineFileNote("已保存");
      await loadQuickMachine();
    } catch (error) {
      machineFileNote(`保存失败：${error.message}`);
    }
  });

  // ---------- cells ----------
  async function refreshCells() {
    const listEl = $("#cell-list");
    listEl.innerHTML = "";
    let entries = [];
    try {
      entries = (await opfs.list("cells")).filter((entry) => entry.kind === "dir" && !entry.name.startsWith("."));
    } catch {
      entries = [];
    }
    if (entries.length === 0) {
      listEl.innerHTML = `<div class="empty">还没有 cell。点「新建 cell」从模板铸一个。</div>`;
      return;
    }
    for (const entry of entries) {
      let name = entry.name;
      try {
        const identity = JSON.parse(await opfs.readText(`cells/${entry.name}/agent.json`));
        if (typeof identity.name === "string" && identity.name !== "") name = identity.name;
      } catch {
        // name falls back to id
      }
      const card = document.createElement("div");
      card.className = "cell-card";
      card.innerHTML = `
        <span class="name">${escapeHtml(name)}</span>
        <span class="id">${escapeHtml(entry.name)}</span>
        <span class="spacer"></span>
        <button data-act="open" type="button">打开</button>
        <button data-act="reload" type="button" title="重新构建并挂载（修好源码后重开）">重载</button>
        <button data-act="files" type="button">文件</button>
        <button data-act="export" type="button" title="把整个 cell 文件夹打包成 zip">导出 zip</button>
        <button data-act="delete" type="button" class="danger">删除</button>
      `;
      card.querySelector('[data-act="open"]').addEventListener("click", () => actions.openCell(entry.name));
      card.querySelector('[data-act="reload"]').addEventListener("click", () => actions.reloadCell(entry.name));
      card.querySelector('[data-act="files"]').addEventListener("click", () => {
        $("#files-section").scrollIntoView({ behavior: "smooth" });
        void selectFile(`cells/${entry.name}/agent.json`);
      });
      card.querySelector('[data-act="export"]').addEventListener("click", () => void actions.exportCell(entry.name, name));
      card.querySelector('[data-act="delete"]').addEventListener("click", async () => {
        if (!confirm(`删除 cell「${name}」及其全部记忆？`)) return;
        await actions.deleteCell(entry.name);
        await refreshCells();
        await renderTree();
      });
      listEl.appendChild(card);
    }
  }

  function formatBytes(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "?";
    if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${value} B`;
  }

  async function renderStorage() {
    const line = $("#storage-line");
    if (line === null) return;
    let persisted = false;
    let estimate;
    try {
      persisted = await navigator.storage.persisted();
      estimate = await navigator.storage.estimate();
    } catch {
      // storage manager unavailable (private mode etc.): nothing to show
      return;
    }
    const used = estimate?.usage;
    const quota = estimate?.quota;
    line.innerHTML = "";
    const text = document.createElement("span");
    text.textContent = `OPFS 已用 ${formatBytes(used)}${typeof quota === "number" ? ` / 可用约 ${formatBytes(quota)}` : ""} · ${persisted ? "已持久存储" : "未申请持久存储（空间紧张时浏览器可能清理）"}`;
    line.appendChild(text);
    if (!persisted) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "申请持久存储";
      button.addEventListener("click", async () => {
        try {
          await navigator.storage.persist();
          await renderStorage();
        } catch (error) {
          text.textContent = `申请失败：${error.message}`;
        }
      });
      line.appendChild(button);
    }
  }

  const statusEl = $("#home-status");
  const newCellButton = $("#new-cell");
  let creating = false;

  function showStatus(text, tone) {
    statusEl.textContent = text;
    statusEl.dataset.tone = tone ?? "info";
    statusEl.hidden = false;
  }
  const beforeUnload = (event) => {
    event.preventDefault();
    event.returnValue = "";
  };

  newCellButton.addEventListener("click", async () => {
    if (creating) return;
    const name = prompt("新 cell 的名字", "my-cell");
    if (name === null) return;
    creating = true;
    newCellButton.disabled = true;
    showStatus(`正在创建 cell「${name.trim() || "cell"}」… 请不要刷新或关闭页面`, "busy");
    window.addEventListener("beforeunload", beforeUnload);
    try {
      await actions.createCell(name.trim() || "cell", (progress) => {
        const phase = progress.phase === "download" ? "正在下载首份模板" : "正在准备 cell 文件";
        showStatus(
          `正在创建 cell「${name.trim() || "cell"}」… ${phase} ${progress.done}/${progress.total}，请不要刷新或关闭页面`,
          "busy"
        );
      });
      await refreshCells();
      await renderTree();
      showStatus(`已创建 cell「${name.trim() || "cell"}」，在下面的卡片里打开。`, "info");
    } catch (error) {
      showStatus(`新建 cell 失败：${error.message}`, "error");
      await refreshCells();
      await renderTree();
    } finally {
      creating = false;
      newCellButton.disabled = false;
      window.removeEventListener("beforeunload", beforeUnload);
    }
  });
  $("#import-cell").addEventListener("click", () => $("#import-file").click());
  $("#import-file").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      await actions.importCell(file);
    } catch (error) {
      showStatus(`导入失败：${error.message}`, "error");
    }
    event.target.value = "";
    await refreshCells();
    await renderTree();
  });

  // ---------- file browser ----------
  const treeEl = $("#file-tree");
  const editorEl = $("#file-editor");
  const pathEl = $("#file-path");
  const noteEl = $("#file-note");
  let selectedPath = "";
  let selectedKind = "";

  function note(text) {
    noteEl.textContent = text;
    setTimeout(() => {
      if (noteEl.textContent === text) noteEl.textContent = "";
    }, 2500);
  }

  async function selectFile(path) {
    try {
      const text = await opfs.readText(path);
      selectedPath = path;
      selectedKind = "file";
      pathEl.textContent = path;
      editorEl.value = text;
      for (const node of treeEl.querySelectorAll(".node.selected")) node.classList.remove("selected");
      const node = [...treeEl.querySelectorAll(".node")].find((el) => el.dataset.path === path);
      if (node) node.classList.add("selected");
    } catch (error) {
      note(`打不开：${error.message}`);
    }
  }

  async function addDir(path, parent, depth) {
    let entries = [];
    try {
      entries = await opfs.list(path);
    } catch {
      return;
    }
    for (const entry of entries) {
      const row = document.createElement("div");
      const full = path === "" ? entry.name : `${path}/${entry.name}`;
      row.className = `node ${entry.kind === "dir" ? "dir" : "file"}`;
      row.style.paddingLeft = `${4 + depth * 12}px`;
      row.dataset.path = full;
      row.dataset.kind = entry.kind;
      row.textContent = `${entry.kind === "dir" ? "▸" : "·"} ${entry.name}`;
      parent.appendChild(row);
      if (entry.kind === "dir") {
        let childBox = null;
        row.addEventListener("click", async () => {
          if (childBox !== null) {
            childBox.remove();
            childBox = null;
            row.textContent = `▸ ${entry.name}`;
            return;
          }
          childBox = document.createElement("div");
          parent.insertBefore(childBox, row.nextSibling);
          await addDir(full, childBox, depth + 1);
          row.textContent = `▾ ${entry.name}`;
        });
      } else {
        row.addEventListener("click", () => void selectFile(full));
      }
    }
  }

  async function renderTree() {
    treeEl.innerHTML = "";
    await addDir("", treeEl, 0);
  }

  $("#file-save").addEventListener("click", async () => {
    if (selectedPath === "" || selectedKind !== "file") return note("先选一个文件");
    await opfs.writeText(selectedPath, editorEl.value);
    note("已保存");
  });
  $("#file-delete").addEventListener("click", async () => {
    if (selectedPath === "") return note("先选一个文件");
    if (!confirm(`删除 ${selectedPath}？`)) return;
    await opfs.remove(selectedPath);
    selectedPath = "";
    pathEl.textContent = "未选择文件";
    editorEl.value = "";
    await renderTree();
    await refreshCells();
  });
  $("#file-new").addEventListener("click", async () => {
    const path = prompt("新文件路径（从 cells/ 开始）", "cells/");
    if (path === null || path.trim() === "") return;
    await opfs.writeText(path.trim(), "");
    await renderTree();
    await selectFile(path.trim());
  });
  $("#file-upload").addEventListener("click", () => $("#file-upload-input").click());
  $("#file-upload-input").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const base = selectedPath.includes("/") ? selectedPath.slice(0, selectedPath.lastIndexOf("/")) : "cells";
    const target = prompt("写到哪个路径？", `${base}/${file.name}`);
    event.target.value = "";
    if (target === null || target.trim() === "") return;
    await opfs.writeText(target.trim(), await file.text());
    await renderTree();
    await selectFile(target.trim());
  });
  $("#file-download").addEventListener("click", () => {
    if (selectedPath === "" || selectedKind !== "file") return note("先选一个文件");
    const blob = new Blob([editorEl.value], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = selectedPath.split("/").pop() ?? "file.txt";
    link.click();
    URL.revokeObjectURL(url);
  });
  $("#file-refresh").addEventListener("click", async () => {
    await renderTree();
    await refreshCells();
  });

  // ---------- template cache ----------
  const templateText = $("#template-text");
  const templateAction = $("#template-action");
  const templateCheck = $("#template-check");
  let templateBusy = false;
  let templateChecking = false;
  let templateActionMode = "none";

  const shortVersion = (version) =>
    typeof version === "string" && version.length > 10 ? `${version.slice(0, 8)}…` : String(version ?? "");

  function templateControls() {
    templateAction.disabled = templateBusy || templateChecking || templateActionMode === "none";
    templateCheck.disabled = templateBusy || templateChecking;
  }

  function templateActionSet(label, mode) {
    templateActionMode = label === "" ? "none" : mode;
    templateAction.hidden = label === "";
    templateAction.textContent = label;
    templateControls();
  }

  function templateRender(info) {
    if (info.cachedVersion === null) {
      templateText.textContent = info.error === null || info.error === undefined ? "模板尚未缓存" : `模板尚未缓存：${info.error}`;
      templateActionSet(info.latestVersion === null ? "重试" : "预取模板", "prefetch");
      return;
    }
    if (info.latestVersion === null) {
      templateText.textContent = `模板 ${shortVersion(info.cachedVersion)} 已缓存${info.error ? ` · 检查更新失败：${info.error}` : ""}`;
      templateActionSet("", "none");
      return;
    }
    if (info.latestVersion === info.cachedVersion) {
      templateText.textContent = `模板 ${shortVersion(info.cachedVersion)} 已缓存`;
      templateActionSet("", "none");
      return;
    }
    templateText.textContent = `模板有更新：${shortVersion(info.cachedVersion)} → ${shortVersion(info.latestVersion)}（已缓存版本继续用于新建）`;
    templateActionSet("下载更新", "update");
  }

  async function refreshTemplate({ autoPrefetch = true } = {}) {
    if (templateChecking) return;
    templateChecking = true;
    templateControls();
    let info;
    try {
      info = await actions.templateStatus();
    } catch (error) {
      templateChecking = false;
      templateText.textContent = `读取模板状态失败：${error.message}`;
      templateActionSet("重试", "prefetch");
      return;
    }
    templateChecking = false;
    templateRender(info);
    if (info.cachedVersion === null && info.latestVersion !== null && autoPrefetch && !templateBusy) {
      await runPrefetchTemplate();
    }
  }

  async function runPrefetchTemplate() {
    if (templateBusy) return;
    templateBusy = true;
    templateControls();
    templateText.textContent = "正在预取首份模板…";
    try {
      await actions.prefetchTemplate((progress) => {
        const phase = progress.phase === "download" ? "正在下载首份模板" : "正在写入首份模板";
        templateText.textContent = `${phase} ${progress.done}/${progress.total}`;
      });
    } catch (error) {
      templateText.textContent = `预取模板失败：${error.message}`;
      templateBusy = false;
      templateActionSet("重试", "prefetch");
      return;
    }
    templateBusy = false;
    templateActionSet("", "none");
    await refreshTemplate({ autoPrefetch: false });
  }

  async function runUpdateTemplate() {
    if (templateBusy) return;
    templateBusy = true;
    templateControls();
    templateText.textContent = "正在下载模板更新…";
    try {
      await actions.installTemplateUpdate((progress) => {
        const phase = progress.phase === "download" ? "正在下载模板更新" : "正在校验模板更新";
        templateText.textContent = `${phase} ${progress.done}/${progress.total}`;
      });
    } catch (error) {
      templateText.textContent = `模板更新失败，继续用已缓存版本：${error.message}`;
      templateBusy = false;
      templateActionSet("下载更新", "update");
      return;
    }
    templateBusy = false;
    templateActionSet("", "none");
    await refreshTemplate({ autoPrefetch: false });
  }

  templateAction.addEventListener("click", () => {
    if (templateBusy) return;
    if (templateActionMode === "update") void runUpdateTemplate();
    else if (templateActionMode === "prefetch") void runPrefetchTemplate();
  });
  templateCheck.addEventListener("click", () => {
    if (templateBusy || templateChecking) return;
    void refreshTemplate();
  });

  await refreshCells();
  await renderTree();
  await renderStorage();
  void refreshTemplate();
}
