/**
 * The site's boot layer: routing (`#/` home, `#/cell/<id>` a cell), machine
 * model config, cell creation/import/export, vendor blob URLs, the esbuild
 * worker and mounting a cell bundle. It never imports cell code and stays
 * small enough to be rewritten from outside.
 */
import * as opfs from "./opfs.js";
import { renderHome } from "./home.js";

const OFFICIAL_URL = "https://api.deepseek.com";
const MACHINE_FILES = ["AGENTS.md", "models.json", "settings.json", "credentials.env"];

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
const cellStyle = document.getElementById("cell-style");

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

async function readQuickMachine() {
  const models = await readJsonMachine("models.json");
  const settings = await readJsonMachine("settings.json");
  const credentials = parseCredentials((await readMachineFile("credentials.env")) ?? "");
  const providerId = typeof settings.defaultProvider === "string" ? settings.defaultProvider : "default";
  const providers = models.providers !== null && typeof models.providers === "object" ? models.providers : {};
  const provider = providers[providerId] !== null && typeof providers[providerId] === "object" ? providers[providerId] : undefined;
  const baseURL = typeof provider?.baseURL === "string" ? provider.baseURL : OFFICIAL_URL;
  const model = typeof settings.defaultModel === "string" ? settings.defaultModel : "deepseek-flash";
  const keyName = typeof provider?.apiKeyEnv === "string" ? provider.apiKeyEnv : "DEEPSEEK_API_KEY";
  return { baseURL, model, apiKey: credentials.get(keyName) ?? "" };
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

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return await response.text();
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
      throw new Error(`缺少 cells/${cellId}/vendor/${name}：这个 cell 的闭包不完整（可用主页文件浏览器查看）`);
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

function disposeCurrent() {
  const old = current;
  current = null;
  try {
    old?.handle?.dispose?.();
  } catch {
    // the old generation is being replaced anyway
  }
  resetRoot();
  cellError.hidden = true;
}

function showCellError(text) {
  cellError.textContent = text;
  cellError.hidden = false;
}

async function mountBundle(state, entryUrl, css) {
  if (current !== state) return;
  cellStyle.textContent = css ?? "";
  try {
    const module = await import(entryUrl);
    if (typeof module.mount !== "function") throw new Error("bundle 没有导出 mount(container, ctx)");
    state.handle = await module.mount(cellRoot, state.ctx);
    cellError.hidden = true;
  } catch (error) {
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
  let vendor;
  try {
    vendor = await loadVendor(cellId);
  } catch (error) {
    showCellError(`读取 vendor 失败：${error.message}`);
    return;
  }
  const name = await readName(cellId);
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
    }
  };
  state.ctx = ctx;
  state.vendorUrls = vendor.bare;
  const first = await build.build(cellId, await bareUrls());
  if (!first.ok) {
    showCellError(`构建失败：\n${first.log}`);
    await appendLog(cellId, `open build failed: ${String(first.log).slice(0, 500)}`);
    return;
  }
  const entryUrl = URL.createObjectURL(new Blob([first.js], { type: "text/javascript" }));
  state.latestBuild = { entryUrl, css: first.css ?? "" };
  await mountBundle(state, entryUrl, first.css ?? "");
}

// ---------- create / import / export ----------

async function writeTemplate(base, onProgress) {
  const manifest = JSON.parse(await fetchText("/template-manifest.json"));
  const vendorManifest = JSON.parse(await fetchText("/vendor-manifest.json"));
  const total = manifest.files.length + vendorManifest.files.length;
  let done = 0;
  const step = () => {
    done += 1;
    onProgress?.({ done, total });
  };
  for (const path of manifest.files) {
    await opfs.writeText(`${base}/${path}`, await fetchText(`/template/${path}`));
    step();
  }
  for (const file of vendorManifest.files) {
    await opfs.writeText(`${base}/vendor/${file}`, await fetchText(`/vendor/${file}`));
    step();
  }
  await opfs.writeText(`${base}/deps.json`, "{}\n");
}

async function createCell(name, onProgress) {
  const id = crypto.randomUUID();
  const temp = `cells/.creating-${id}`;
  try {
    await writeTemplate(temp, onProgress);
    const agent = JSON.parse(await opfs.readText(`${temp}/agent.json`));
    agent.id = id;
    agent.name = name;
    await opfs.writeText(`${temp}/agent.json`, `${JSON.stringify(agent, null, 2)}\n`);
    await opfs.move(temp, `cells/${id}`);
  } catch (error) {
    await opfs.remove(temp).catch(() => undefined);
    throw error;
  }
  location.hash = `#/cell/${id}`;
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

async function exportCell(id, name) {
  const files = await opfs.readTree(`cells/${id}`);
  // config.json is local config (like the reference's gitignored file), not part of the closure.
  delete files["config.json"];
  const bundle = { format: "web-cell/1", id, name, exportedAt: new Date().toISOString(), files };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name || id}.webcell.json`;
  link.click();
  URL.revokeObjectURL(url);
}

async function importCell(file) {
  const bundle = JSON.parse(await file.text());
  if (!bundle || bundle.format !== "web-cell/1" || typeof bundle.files !== "object" || bundle.files === null) {
    throw new Error("不是 web-cell 导出包");
  }
  const id = crypto.randomUUID();
  for (const [relative, text] of Object.entries(bundle.files)) {
    await opfs.writeText(`cells/${id}/${relative}`, String(text));
  }
  let agent = {};
  try {
    agent = JSON.parse(String(bundle.files["agent.json"] ?? "{}"));
  } catch {
    agent = {};
  }
  agent.id = id;
  agent.name = `${typeof agent.name === "string" && agent.name !== "" ? agent.name : "imported"} (copy)`;
  await opfs.writeText(`cells/${id}/agent.json`, `${JSON.stringify(agent, null, 2)}\n`);
  return id;
}

async function deleteCell(id) {
  await opfs.remove(`cells/${id}`);
}

// ---------- routing ----------

const actions = {
  readMachineFile,
  writeMachineFile,
  readQuickMachine,
  saveQuickMachine,
  openCell: (id) => {
    location.hash = `#/cell/${encodeURIComponent(id)}`;
  },
  createCell,
  importCell,
  exportCell,
  deleteCell
};

function route() {
  const match = location.hash.match(/^#\/cell\/([^/]+)/);
  if (match) {
    void openCell(decodeURIComponent(match[1]));
  } else {
    disposeCurrent();
    cellEl.hidden = true;
    homeEl.hidden = false;
    void cleanupCreating().then(() => renderHome(homeEl, actions));
  }
}

document.getElementById("cell-back").addEventListener("click", () => {
  location.hash = "#/";
});

// A small debug hook for probes and the console (create/export/import cells).
window.__softlet = {
  createCell,
  importCell,
  exportCell,
  deleteCell,
  openCell,
  readMachineFile,
  writeMachineFile,
  readQuickMachine,
  saveQuickMachine,
  MACHINE_FILES,
  debug: () => current
};

window.addEventListener("hashchange", route);
void migrateLegacyMachine().finally(route);
