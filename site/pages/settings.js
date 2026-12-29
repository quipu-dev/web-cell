import { MACHINE_FILES, MACHINE_PURPOSES, machineFilePath } from "../machine-config.js";
import { escapeHtml, fileHash, formatBytes } from "../ui.js";

export function renderSettingsPage(page, _route, actions, { signal }) {
  page.innerHTML = `
    <div id="settings-page" class="page-inner settings-page">
      <h1 class="sr-only">设置</h1>
      <p class="page-scope">仅对当前浏览器生效。</p>
      <section class="settings-section" aria-labelledby="model-title">
        <h2 id="model-title">模型</h2>
        <div id="model-issues" class="notice" role="alert" hidden></div>
        <div class="form-grid">
          <label class="field-row" for="model-base-url">
            <span>服务地址</span>
            <input id="model-base-url" type="text" placeholder="https://api.deepseek.com" autocomplete="off">
          </label>
          <label class="field-row" for="model-model">
            <span>模型</span>
            <input id="model-model" type="text" placeholder="deepseek-flash" autocomplete="off">
          </label>
          <label class="field-row" for="model-key">
            <span>API Key</span>
            <input id="model-key" type="password" placeholder="sk-..." autocomplete="off">
          </label>
        </div>
        <div class="form-actions">
          <button id="model-save" class="button button-primary" type="button">保存</button>
          <span id="model-note" class="field-note" role="status"></span>
        </div>
      </section>

      <section class="settings-section" aria-labelledby="config-title">
        <h2 id="config-title">高级配置</h2>
        <p class="section-note">原文件在文件页编辑。</p>
        <ul class="config-links" id="advanced-config">
          ${MACHINE_FILES.map(
            (name) => `
              <li>
                <a class="config-link" href="${fileHash(machineFilePath(name))}" data-file="${escapeHtml(name)}">
                  <span class="config-file">${escapeHtml(name)}</span>
                  <span class="config-purpose">${escapeHtml(MACHINE_PURPOSES[name])}</span>
                </a>
              </li>
            `
          ).join("")}
        </ul>
      </section>

      <section class="settings-section" aria-labelledby="storage-title">
        <h2 id="storage-title">存储</h2>
        <div id="storage-status" class="storage-status">正在读取存储状态…</div>
      </section>

      <section class="settings-section" aria-labelledby="template-title">
        <h2 id="template-title">新建细胞模板</h2>
        <p class="section-note">只影响之后新建的细胞，已有细胞不变。</p>
        <div class="template-row">
          <span id="template-text" aria-live="polite">读取模板状态…</span>
          <button id="template-action" class="button" type="button" hidden></button>
          <button id="template-check" class="button" type="button">检查更新</button>
        </div>
      </section>
    </div>
  `;

  const $ = (selector) => page.querySelector(selector);
  const baseUrl = $("#model-base-url");
  const model = $("#model-model");
  const key = $("#model-key");
  const modelNote = $("#model-note");
  const modelIssues = $("#model-issues");
  const storageStatus = $("#storage-status");

  let modelBusy = false;

  function setModelNote(text, tone = "") {
    modelNote.textContent = text;
    modelNote.dataset.tone = tone;
  }

  function renderIssues(issues) {
    modelIssues.replaceChildren();
    if (!Array.isArray(issues) || issues.length === 0) {
      modelIssues.hidden = true;
      return;
    }
    const title = document.createElement("strong");
    title.textContent = "配置检查";
    const list = document.createElement("ul");
    for (const issue of issues) {
      const item = document.createElement("li");
      item.textContent = issue;
      list.append(item);
    }
    modelIssues.append(title, list);
    modelIssues.hidden = false;
  }

  async function loadQuickMachine() {
    try {
      const machine = await actions.readQuickMachine();
      if (signal.aborted || !page.isConnected) return;
      baseUrl.value = machine.baseURL;
      model.value = machine.model;
      key.value = machine.apiKey;
      renderIssues(machine.issues);
    } catch (error) {
      if (!signal.aborted && page.isConnected) renderIssues([error.message]);
    }
  }

  for (const input of [baseUrl, model, key]) {
    input.addEventListener(
      "input",
      () => {
        setModelNote("");
      },
      { signal }
    );
  }

  $("#model-save").addEventListener(
    "click",
    async () => {
      if (modelBusy) return;
      modelBusy = true;
      const button = $("#model-save");
      button.disabled = true;
      setModelNote("正在保存…");
      try {
        await actions.saveQuickMachine({
          baseURL: baseUrl.value.trim() || "https://api.deepseek.com",
          model: model.value.trim() || "deepseek-flash",
          apiKey: key.value.trim()
        });
        if (signal.aborted || !page.isConnected) return;
        await loadQuickMachine();
        setModelNote("已保存", "saved");
      } catch (error) {
        if (!signal.aborted && page.isConnected) setModelNote(`保存失败：${error.message}`, "error");
      } finally {
        modelBusy = false;
        if (!signal.aborted && page.isConnected) button.disabled = false;
      }
    },
    { signal }
  );

  async function renderStorage() {
    if (signal.aborted || !page.isConnected) return;
    let persisted = false;
    let estimate;
    try {
      persisted = await navigator.storage.persisted();
      estimate = await navigator.storage.estimate();
    } catch {
      storageStatus.textContent = "浏览器没有提供存储信息。";
      return;
    }
    if (signal.aborted || !page.isConnected) return;
    const used = estimate?.usage;
    const quota = estimate?.quota;
    const capacity =
      typeof quota === "number"
        ? ` / 可用约 ${formatBytes(quota)}`
        : "";
    const persistence = persisted ? "已持久存储。" : "未申请持久存储，空间紧张时浏览器可能清理。";
    storageStatus.replaceChildren();
    const text = document.createElement("span");
    text.textContent = `浏览器存储已用 ${formatBytes(used)}${capacity}。${persistence}`;
    storageStatus.append(text);
    if (!persisted) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button";
      button.textContent = "申请持久存储";
      button.addEventListener(
        "click",
        async () => {
          button.disabled = true;
          try {
            await navigator.storage.persist();
            await renderStorage();
          } catch (error) {
            if (signal.aborted || !page.isConnected) return;
            storageStatus.textContent = `申请失败：${error.message}`;
          }
        },
        { signal }
      );
      storageStatus.append(button);
    }
  }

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
      templateText.textContent =
        info.error === null || info.error === undefined
          ? "新建细胞模板尚未缓存"
          : `新建细胞模板尚未缓存：${info.error}`;
      templateActionSet(info.latestVersion === null ? "重试" : "预取模板", "prefetch");
      return;
    }
    if (info.latestVersion === null) {
      templateText.textContent = `新建细胞模板 ${shortVersion(info.cachedVersion)} 已缓存${
        info.error ? ` · 检查更新失败：${info.error}` : ""
      }`;
      templateActionSet("", "none");
      return;
    }
    if (info.latestVersion === info.cachedVersion) {
      templateText.textContent = `新建细胞模板 ${shortVersion(info.cachedVersion)} 已缓存`;
      templateActionSet("", "none");
      return;
    }
    templateText.textContent = `新建细胞模板有更新：${shortVersion(info.cachedVersion)} → ${shortVersion(
      info.latestVersion
    )}（已在用的细胞不受影响）`;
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
      if (!signal.aborted && page.isConnected) {
        templateText.textContent = `读取模板状态失败：${error.message}`;
        templateActionSet("重试", "prefetch");
      }
      templateChecking = false;
      return;
    }
    templateChecking = false;
    if (signal.aborted || !page.isConnected) return;
    templateRender(info);
    if (
      info.cachedVersion === null &&
      info.latestVersion !== null &&
      autoPrefetch &&
      !templateBusy
    ) {
      await runPrefetchTemplate();
    }
  }

  async function runPrefetchTemplate() {
    if (templateBusy) return;
    templateBusy = true;
    templateControls();
    templateText.textContent = "正在预取新建细胞模板…";
    try {
      await actions.prefetchTemplate((progress) => {
        if (signal.aborted || !page.isConnected) return;
        const phase = progress.phase === "download" ? "正在下载模板" : "正在写入模板";
        templateText.textContent = `${phase} ${progress.done}/${progress.total}`;
      });
    } catch (error) {
      if (!signal.aborted && page.isConnected) {
        templateText.textContent = `预取模板失败：${error.message}`;
        templateBusy = false;
        templateChecking = false;
        templateActionSet("重试", "prefetch");
      }
      templateBusy = false;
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
    templateText.textContent = "正在下载新建细胞模板更新…";
    try {
      await actions.installTemplateUpdate((progress) => {
        if (signal.aborted || !page.isConnected) return;
        const phase = progress.phase === "download" ? "正在下载模板更新" : "正在校验模板更新";
        templateText.textContent = `${phase} ${progress.done}/${progress.total}`;
      });
    } catch (error) {
      if (!signal.aborted && page.isConnected) {
        templateText.textContent = `模板更新失败，继续用已缓存版本：${error.message}`;
        templateBusy = false;
        templateActionSet("下载更新", "update");
      }
      templateBusy = false;
      return;
    }
    templateBusy = false;
    templateActionSet("", "none");
    await refreshTemplate({ autoPrefetch: false });
  }

  templateAction.addEventListener(
    "click",
    () => {
      if (templateBusy) return;
      if (templateActionMode === "update") void runUpdateTemplate();
      else if (templateActionMode === "prefetch") void runPrefetchTemplate();
    },
    { signal }
  );
  templateCheck.addEventListener(
    "click",
    () => {
      if (templateBusy || templateChecking) return;
      void refreshTemplate();
    },
    { signal }
  );

  void loadQuickMachine();
  void renderStorage();
  void refreshTemplate();
}
