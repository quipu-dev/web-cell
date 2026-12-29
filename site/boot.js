/**
 * The site's boot layer: the cell route, cell creation/import/export, machine
 * model config, vendor blob URLs, the esbuild worker and mounting a cell
 * bundle. Site pages live behind renderSite; this module never imports cell
 * code and stays small enough to be rewritten from outside.
 */
import * as opfs from "./opfs.js";
import { disposeSite, renderSite } from "./home.js";
import { MACHINE_FILES } from "./machine-config.js";
import * as zip from "./zip.js";
import * as templateCache from "./template-cache.js";

const OFFICIAL_URL = "https://api.deepseek.com";

const VENDOR_ORDER = [
  "react.js",
  "react-jsx-runtime.js",
  "react-dom.js",
  "react-dom-client.js",
  "react-markdown.js",
  "remark-gfm.js"
];

const VENDOR_TOKENS = {
  "__VENDOR:react": "react.js",
  "__VENDOR:react/jsx-runtime": "react-jsx-runtime.js",
  "__VENDOR:react-dom": "react-dom.js",
  "__VENDOR:react-dom/client": "react-dom-client.js"
};

const homeEl = document.getElementById("home");
const cellEl = document.getElementById("cell");
const cellRoot = document.getElementById("cell-root");
const cellError = document.getElementById("cell-error");
const cellErrorText = document.getElementById("cell-error-text");
const cellLoading = document.getElementById("cell-loading");
const cellLoadingDetail = document.getElementById("cell-loading-detail");
const cellStyle = document.getElementById("cell-style");
const cellReload = document.getElementById("cell-reload");

function parseCredentials(raw) {
  const map = new Map();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    map.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 1).trim());
  }
  return map;
}

function setCredential(raw, name, value) {
  const lines = raw === "" ? [] : raw.replace(/\n$/, "").split("\n");
  let found = false;
  const next = lines.map((line) => {
    const trimmed = line.trim();
    const index = trimmed.indexOf("=");
    if (trimmed.startsWith("#") || index <= 0) return line;
    if (trimmed.slice(0, index).trim() !== name) return line;
    found = true;
    return `${name}=${value}`;
  });
  if (!found) next.push(`${name}=${value}`);
  return `${next.join("\n")}\n`;
}

async function readMachineFile(name) {
  try {
    return await opfs.readText(`config/${name}`);
  } catch {
    return undefined;
  }
}

async function writeMachineFile(name, text) {
  await opfs.writeText(`config/${name}`, text);
}

async function readJsonMachine(name) {
  try {
    const parsed = JSON.parse((await readMachineFile(name)) ?? "{}");
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through
  }
  return {};
}

/**
 * Read the machine config for the settings quick form and validate its
 * semantics (the host's own parser is the authority inside a cell; this is the
 * settings page's early warning so a saved file that the cell would refuse
 * shows up before opening a cell).
 */
async function readQuickMachine() {
  const issues = [];
  let models = {};
  const modelsRaw = await readMachineFile("models.json");
  if (modelsRaw !== undefined && modelsRaw.trim() !== "") {
    try {
      const parsed = JSON.parse(modelsRaw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) models = parsed;
      else issues.push("models.json 顶层必须是对象");
    } catch (error) {
      issues.push(`models.json 不是合法 JSON：${error.message}`);
    }
  }
  let settings = {};
  const settingsRaw = await readMachineFile("settings.json");
  if (settingsRaw !== undefined && settingsRaw.trim() !== "") {
    try {
      const parsed = JSON.parse(settingsRaw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed;
      else issues.push("settings.json 顶层必须是对象");
    } catch (error) {
      issues.push(`settings.json 不是合法 JSON：${error.message}`);
    }
  }
  const providers = models.providers !== null && typeof models.providers === "object" && !Array.isArray(models.providers) ? models.providers : {};
  for (const [id, entry] of Object.entries(providers)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push(`models.json: providers.${id} 必须是对象`);
      continue;
    }
    if (typeof entry.baseURL !== "string" || !/^https?:\/\//.test(entry.baseURL)) {
      issues.push(`models.json: providers.${id}.baseURL 必须是 http(s) 地址`);
    }
    if (typeof entry.apiKeyEnv !== "string" || entry.apiKeyEnv.trim() === "") {
      issues.push(`models.json: providers.${id}.apiKeyEnv 不能为空`);
    }
    if (!Array.isArray(entry.models) || entry.models.length === 0) {
      issues.push(`models.json: providers.${id}.models 至少要有一个模型`);
    }
  }
  const credentials = parseCredentials((await readMachineFile("credentials.env")) ?? "");
  const providerId = typeof settings.defaultProvider === "string" ? settings.defaultProvider : "default";
  const provider = providers[providerId] !== null && typeof providers[providerId] === "object" && !Array.isArray(providers[providerId]) ? providers[providerId] : undefined;
  if (settingsRaw !== undefined && settingsRaw.trim() !== "") {
    if (provider === undefined) {
      issues.push(`settings.json: defaultProvider ${String(settings.defaultProvider ?? "（空）")} 不在 models.json 里`);
    } else if (!Array.isArray(provider.models) || !provider.models.some((entry) => entry && entry.id === settings.defaultModel)) {
      issues.push(`settings.json: defaultModel ${String(settings.defaultModel ?? "（空）")} 不在 providers.${providerId}.models 里`);
    }
  }
  const baseURL = typeof provider?.baseURL === "string" ? provider.baseURL : OFFICIAL_URL;
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel : "deepseek-flash";
  const keyName = typeof provider?.apiKeyEnv === "string" ? provider.apiKeyEnv : "DEEPSEEK_API_KEY";
  const apiKey = credentials.get(keyName) ?? "";
  if (provider !== undefined && apiKey === "") issues.push(`credentials.env: 缺少 ${keyName}`);
  return { baseURL, model, apiKey, issues };
}

async function saveQuickMachine({ baseURL, model, apiKey }) {
  const url = (baseURL || OFFICIAL_URL).trim().replace(/\/+$/, "");
  const official = url === OFFICIAL_URL;
  const apiKeyEnv = official ? "DEEPSEEK_API_KEY" : "DEFAULT_API_KEY";
  const models = await readJsonMachine("models.json");
  if (models.providers === null || typeof models.providers !== "object" || Array.isArray(models.providers)) models.providers = {};
  const existing =
    models.providers.default !== null && typeof models.providers.default === "object" ? models.providers.default : {};
  const rest = Array.isArray(existing.models) ? existing.models.filter((entry) => entry && entry.id !== model) : [];
  models.providers.default = {
    ...existing,
    name: typeof existing.name === "string" ? existing.name : "默认",
    baseURL: url,
    apiKeyEnv,
    models: [{ id: model }, ...rest]
  };
  await writeMachineFile("models.json", `${JSON.stringify(models, null, 2)}\n`);
  const settings = await readJsonMachine("settings.json");
  settings.defaultProvider = "default";
  settings.defaultModel = model;
  await writeMachineFile("settings.json", `${JSON.stringify(settings, null, 2)}\n`);
  if (typeof apiKey === "string" && apiKey !== "") {
    const raw = (await readMachineFile("credentials.env")) ?? "";
    await writeMachineFile("credentials.env", setCredential(raw, apiKeyEnv, apiKey));
  }
}

/** One-time move of the old localStorage machine config into config/ files. */
async function migrateLegacyMachine() {
  let raw = null;
  try {
    raw = localStorage.getItem("webcell.machine");
  } catch {
    return;
  }
  if (raw === null) return;
  try {
    const legacy = JSON.parse(raw);
    const hasFiles =
      (await readMachineFile("models.json")) !== undefined ||
      (await readMachineFile("settings.json")) !== undefined ||
      (await readMachineFile("credentials.env")) !== undefined;
    if (!hasFiles && legacy !== null && typeof legacy === "object") {
      await saveQuickMachine({
        baseURL: typeof legacy.baseURL === "string" && legacy.baseURL.trim() !== "" ? legacy.baseURL : OFFICIAL_URL,
        model: typeof legacy.model === "string" && legacy.model.trim() !== "" ? legacy.model : "deepseek-flash",
        apiKey: typeof legacy.apiKey === "string" ? legacy.apiKey : ""
      });
    }
    localStorage.removeItem("webcell.machine");
  } catch {
    // best effort; the files can still be edited by hand
  }
}

async function appendLog(cellId, line) {
  let raw = "";
  try {
    raw = await opfs.readText(`cells/${cellId}/data/run.log`);
  } catch {
    raw = "";
  }
  const next = `${raw}${raw === "" || raw.endsWith("\n") ? "" : "\n"}${new Date().toISOString()} ${line}\n`;
  await opfs.writeText(`cells/${cellId}/data/run.log`, next.slice(-200_000));
}

async function readName(cellId) {
  try {
    const identity = JSON.parse(await opfs.readText(`cells/${cellId}/agent.json`));
    if (typeof identity.name === "string" && identity.name !== "") return identity.name;
  } catch {
    // fall through
  }
  return cellId;
}

// ---------- vendor blob URLs ----------

/** Replace `__VENDOR:<spec>` tokens with the blob URLs of the vendor files they name. */
function fillVendorTokens(text, vendorFiles) {
  const pairs = Object.entries(VENDOR_TOKENS).sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [token, file] of pairs) {
    if (vendorFiles[file] !== undefined) out = out.split(token).join(vendorFiles[file]);
  }
  return out;
}

async function loadVendor(cellId) {
  const files = {};
  for (const name of VENDOR_ORDER) {
    let text;
    try {
      text = await opfs.readText(`cells/${cellId}/vendor/${name}`);
    } catch {
      throw new Error(`缺少 cells/${cellId}/vendor/${name}：这个细胞的闭包不完整（可在“文件”页查看）`);
    }
    files[name] = URL.createObjectURL(new Blob([fillVendorTokens(text, files)], { type: "text/javascript" }));
  }
  const bare = {
    react: files["react.js"],
    "react/jsx-runtime": files["react-jsx-runtime.js"],
    "react-dom": files["react-dom.js"],
    "react-dom/client": files["react-dom-client.js"],
    "react-markdown": files["react-markdown.js"],
    "remark-gfm": files["remark-gfm.js"]
  };
  return { files, bare };
}

/**
 * Installed dependency chunks (`deps.json`) as bare-specifier blob URLs. Read
 * fresh on every build so a package installed mid-session resolves on the
 * next `apply`.
 */
async function loadDependencies(cellId, vendorFiles, cache) {
  let raw = "{}";
  try {
    raw = await opfs.readText(`cells/${cellId}/deps.json`);
  } catch {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const packages =
    parsed !== null && typeof parsed === "object" && parsed.packages !== null && typeof parsed.packages === "object"
      ? parsed.packages
      : {};
  const bare = {};
  for (const [specifier, meta] of Object.entries(packages)) {
    const chunk = meta !== null && typeof meta === "object" && typeof meta.chunk === "string" ? meta.chunk : "";
    if (chunk === "") continue;
    let text;
    try {
      text = await opfs.readText(`cells/${cellId}/${chunk}`);
    } catch {
      continue;
    }
    const key = `${specifier}:${chunk}`;
    const cached = cache.get(key);
    if (cached !== undefined && cached.text === text) {
      bare[specifier] = cached.url;
      continue;
    }
    if (cached !== undefined) URL.revokeObjectURL(cached.url);
    const url = URL.createObjectURL(new Blob([fillVendorTokens(text, vendorFiles)], { type: "text/javascript" }));
    cache.set(key, { text, url });
    bare[specifier] = url;
  }
  return bare;
}

// ---------- esbuild worker ----------

let builder = null;
function getBuilder() {
  if (builder !== null) return builder;
  const worker = new Worker("/esbuild-worker.js", { type: "module" });
  let next = 1;
  const pending = new Map();
  worker.onmessage = (event) => {
    const message = event.data;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter.resolve(message);
  };
  worker.onerror = (event) => {
    for (const waiter of pending.values()) waiter.resolve({ ok: false, log: `构建 Worker 错误：${event.message || "未知"}` });
    pending.clear();
  };
  builder = {
    build(cellId, vendorUrls) {
      const id = next++;
      return new Promise((resolve) => {
        pending.set(id, { resolve });
        worker.postMessage({ id, cellId, vendorUrls });
      });
    }
  };
  return builder;
}

// ---------- cell mounting ----------

let current = null;

function resetRoot() {
  const host = globalThis.__webCellPageHost;
  if (host && host.root) {
    try {
      host.root.unmount();
    } catch {
      // already unmounted
    }
  }
  delete globalThis.__webCellPageHost;
  cellRoot.innerHTML = "";
}

function goHome() {
  location.hash = "#/";
}

function setLoadingText(text) {
  if (cellLoadingDetail !== null) cellLoadingDetail.textContent = text;
}

function showLoading(text) {
  if (cellError !== null) cellError.hidden = true;
  if (cellReload !== null) cellReload.hidden = true;
  if (cellLoading !== null) cellLoading.hidden = false;
  setLoadingText(text);
}

function hideLoading() {
  if (cellLoading !== null) cellLoading.hidden = true;
  setLoadingText("");
}

function disposeCurrent() {
  const old = current;
  current = null;
  try {
    old?.handle?.dispose?.();
  } catch {
    // the old generation is being replaced anyway
  }
  resetRoot();
  if (cellError !== null) cellError.hidden = true;
  if (cellReload !== null) cellReload.hidden = true;
  hideLoading();
  // Cell CSS is page-global while a cell is mounted; it must not style the
  // site page or the next boot surface.
  cellStyle.textContent = "";
}

function showCellError(text) {
  hideLoading();
  if (cellErrorText !== null) cellErrorText.textContent = text;
  if (cellError !== null) cellError.hidden = false;
  if (cellReload !== null) cellReload.hidden = false;
}

async function mountBundle(state, entryUrl, css) {
  if (current !== state) return;
  cellStyle.textContent = css ?? "";
  try {
    const module = await import(entryUrl);
    if (current !== state) return;
    if (typeof module.mount !== "function") throw new Error("bundle 没有导出 mount(container, ctx)");
    const handle = await module.mount(cellRoot, state.ctx);
    if (current !== state) {
      try {
        handle?.dispose?.();
      } catch {
        // the page is already being replaced
      }
      return;
    }
    state.handle = handle;
    if (cellError !== null) cellError.hidden = true;
    if (cellReload !== null) cellReload.hidden = true;
    hideLoading();
  } catch (error) {
    if (current !== state) return;
    cellStyle.textContent = "";
    resetRoot();
    showCellError(`加载失败：\n${error?.stack || error}`);
    await appendLog(state.cellId, `load failed: ${error?.message || error}`);
  }
}

async function swapToLatest(state) {
  if (current !== state || state.latestBuild === null) return;
  const old = state.handle;
  state.handle = null;
  try {
    old?.dispose?.();
  } catch {
    // ignore
  }
  await mountBundle(state, state.latestBuild.entryUrl, state.latestBuild.css);
}

async function openCell(cellId) {
  disposeCurrent();
  homeEl.hidden = true;
  cellEl.hidden = false;
  resetRoot();
  const state = { cellId, handle: null, latestBuild: null, ctx: null, vendorUrls: null };
  current = state;
  showLoading("正在读取闭包…");
  let vendor;
  try {
    vendor = await loadVendor(cellId);
  } catch (error) {
    if (current !== state) return;
    showCellError(`读取 vendor 失败：\n${error.message}`);
    return;
  }
  if (current !== state) return;
  const name = await readName(cellId);
  if (current !== state) return;
  document.title = `${name} · Softlet`;
  const build = getBuilder();
  const depsCache = new Map();
  const bareUrls = async () => ({
    ...vendor.bare,
    ...(await loadDependencies(cellId, vendor.files, depsCache))
  });
  const ctx = {
    cellId,
    name,
    buildSource: async () => {
      const outcome = await build.build(cellId, await bareUrls());
      if (!outcome.ok) return { ok: false, log: outcome.log };
      const entryUrl = URL.createObjectURL(new Blob([outcome.js], { type: "text/javascript" }));
      state.latestBuild = { entryUrl, css: outcome.css ?? "" };
      return { ok: true, log: outcome.log ?? "" };
    },
    requestReload: () => {
      void swapToLatest(state);
    },
    goHome: () => {
      goHome();
    }
  };
  state.ctx = ctx;
  state.vendorUrls = vendor.bare;
  setLoadingText("正在构建页面…");
  let first;
  try {
    first = await build.build(cellId, await bareUrls());
  } catch (error) {
    if (current !== state) return;
    showCellError(`构建失败：\n${error?.stack || error}`);
    await appendLog(cellId, `open build failed: ${String(error?.message || error).slice(0, 500)}`);
    return;
  }
  if (current !== state) return;
  if (!first.ok) {
    showCellError(`构建失败：\n${first.log}`);
    await appendLog(cellId, `open build failed: ${String(first.log).slice(0, 500)}`);
    return;
  }
  const entryUrl = URL.createObjectURL(new Blob([first.js], { type: "text/javascript" }));
  state.latestBuild = { entryUrl, css: first.css ?? "" };
  setLoadingText("正在启动页面…");
  await mountBundle(state, entryUrl, first.css ?? "");
}

// ---------- create / import / export ----------

async function createCell(name, onProgress) {
  const id = crypto.randomUUID();
  const temp = `cells/.creating-${id}`;
  try {
    // Ask for persistent storage while the click still counts as a user gesture.
    if (typeof navigator.storage?.persist === "function") {
      await navigator.storage.persist().catch(() => false);
    }
    await templateCache.materializeTemplate(temp, onProgress);
    const agent = JSON.parse(await opfs.readText(`${temp}/agent.json`));
    agent.id = id;
    agent.name = name;
    await opfs.writeText(`${temp}/agent.json`, `${JSON.stringify(agent, null, 2)}\n`);
    await opfs.move(temp, `cells/${id}`);
  } catch (error) {
    await opfs.remove(temp).catch(() => undefined);
    throw error;
  }
  return id;
}

/** Drop half-written cells left by a refresh during creation. */
async function cleanupCreating() {
  let entries = [];
  try {
    entries = await opfs.list("cells");
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.kind === "dir" && entry.name.startsWith(".creating-")) {
      await opfs.remove(`cells/${entry.name}`).catch(() => undefined);
    }
  }
}

/** Export the whole cell folder as a zip (binary safe; config.json included). */
async function exportCell(id, name) {
  const label = String(name || id).replace(/[\\/]+/g, "_").trim() || id;
  const tree = await opfs.readTreeBytes(`cells/${id}`);
  const entries = tree
    .filter(([relative]) => relative !== "" && !relative.split("/").some((part) => part === "" || part === ".."))
    .map(([relative, data]) => ({ path: `${label}/${relative}`, data }));
  const blob = await zip.createZip(entries);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${label}.webcell.zip`;
  link.click();
  URL.revokeObjectURL(url);
  return blob;
}

function safeRelativePath(raw) {
  const path = String(raw).replace(/\\/g, "/");
  if (path.startsWith("/") || path.includes(":")) throw new Error(`非法路径：${raw}`);
  const parts = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") throw new Error(`非法路径：${raw}`);
    parts.push(part);
  }
  if (parts.length === 0) throw new Error(`非法路径：${raw}`);
  return parts.join("/");
}

/**
 * Import a cell zip under a new id. Entry paths may be bare (`src/...`) or
 * wrapped in one top-level folder (as export writes them); the wrapper is
 * stripped. Files are written as bytes so attachments and other binaries
 * survive.
 */
async function importCell(file) {
  const archive = new Uint8Array(await file.arrayBuffer());
  const entries = [...(await zip.readZip(archive)).entries()].map(([path, data]) => [safeRelativePath(path), data]);
  if (entries.length === 0) throw new Error("zip 里没有文件");
  const firstSegments = new Set(entries.map(([path]) => path.split("/")[0]));
  const wrapped = firstSegments.size === 1 && [...firstSegments][0] !== undefined && entries.every(([path]) => path.includes("/"));
  const id = crypto.randomUUID();
  let agent = {};
  for (const [rawPath, data] of entries) {
    const relative = wrapped ? rawPath.split("/").slice(1).join("/") : rawPath;
    if (relative === "") continue;
    if (relative === "agent.json") {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(data));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) agent = parsed;
      } catch {
        agent = {};
      }
      continue;
    }
    await opfs.writeBytes(`cells/${id}/${relative}`, data);
  }
  agent.id = id;
  agent.name = `${typeof agent.name === "string" && agent.name !== "" ? agent.name : "imported"} (copy)`;
  await opfs.writeText(`cells/${id}/agent.json`, `${JSON.stringify(agent, null, 2)}\n`);
  return id;
}

async function deleteCell(id) {
  await opfs.remove(`cells/${id}`);
}

/** Open a cell fresh from disk; reloads the page when it is already open. */
function reloadCell(id) {
  const target = `#/cell/${encodeURIComponent(id)}`;
  if (location.hash === target) location.reload();
  else location.hash = target;
}

// ---------- routing ----------

let initialTemplatePromise = null;

/** Fetch the first template snapshot quietly; settings still owns retries and progress. */
function ensureInitialTemplate() {
  if (initialTemplatePromise !== null) return initialTemplatePromise;
  initialTemplatePromise = (async () => {
    try {
      const status = await templateCache.templateStatus();
      if (status.cachedVersion === null && status.latestVersion !== null) {
        await templateCache.prefetchTemplate();
      }
    } catch {
      // The settings page displays the actionable error; creation retries on demand.
    } finally {
      initialTemplatePromise = null;
    }
  })();
  return initialTemplatePromise;
}

const actions = {
  readMachineFile,
  writeMachineFile,
  readQuickMachine,
  saveQuickMachine,
  openCell: (id) => {
    location.hash = `#/cell/${encodeURIComponent(id)}`;
  },
  reloadCell,
  createCell,
  importCell,
  exportCell,
  deleteCell,
  templateStatus: () => templateCache.templateStatus(),
  prefetchTemplate: (onProgress) => templateCache.prefetchTemplate(onProgress),
  installTemplateUpdate: (onProgress) => templateCache.installTemplateUpdate(onProgress),
  ensureInitialTemplate
};

function route() {
  const match = location.hash.match(/^#\/cell\/([^/]+)/);
  if (match) {
    disposeSite();
    void openCell(decodeURIComponent(match[1]));
  } else {
    disposeCurrent();
    cellEl.hidden = true;
    homeEl.hidden = false;
    renderSite(homeEl, actions);
    void cleanupCreating();
  }
}

document.getElementById("cell-loading-home")?.addEventListener("click", goHome);
document.getElementById("cell-error-home")?.addEventListener("click", goHome);

cellReload?.addEventListener("click", () => location.reload());

// A small debug hook for probes and the console (create/export/import cells).
window.__softlet = {
  createCell,
  importCell,
  exportCell,
  deleteCell,
  openCell,
  reloadCell,
  readMachineFile,
  writeMachineFile,
  readQuickMachine,
  saveQuickMachine,
  templateStatus: () => templateCache.templateStatus(),
  prefetchTemplate: (onProgress) => templateCache.prefetchTemplate(onProgress),
  installTemplateUpdate: (onProgress) => templateCache.installTemplateUpdate(onProgress),
  MACHINE_FILES,
  debug: () => current
};

window.addEventListener("hashchange", route);
void migrateLegacyMachine().finally(route);
