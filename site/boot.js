/**
 * The site's boot layer: routing (`#/` home, `#/cell/<id>` a cell), machine
 * model config, cell creation/import/export, vendor blob URLs, the esbuild
 * worker and mounting a cell bundle. It never imports cell code and stays
 * small enough to be rewritten from outside.
 */
import * as opfs from "./opfs.js";
import { renderHome } from "./home.js";

const MACHINE_KEY = "webcell.machine";
const DEFAULT_MACHINE = { baseURL: "https://api.deepseek.com", model: "deepseek-flash", apiKey: "" };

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

function getMachine() {
  try {
    const raw = JSON.parse(localStorage.getItem(MACHINE_KEY) ?? "null");
    if (raw !== null && typeof raw === "object") return { ...DEFAULT_MACHINE, ...raw };
  } catch {
    // fall through to defaults
  }
  return { ...DEFAULT_MACHINE };
}

function setMachine(config) {
  localStorage.setItem(MACHINE_KEY, JSON.stringify(config));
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

async function loadVendor(cellId) {
  const urls = {};
  for (const name of VENDOR_ORDER) {
    let text;
    try {
      text = await opfs.readText(`cells/${cellId}/vendor/${name}`);
    } catch {
      throw new Error(`缺少 cells/${cellId}/vendor/${name}（回主页对该 cell 点「修复」）`);
    }
    const pairs = Object.entries(VENDOR_TOKENS).sort((a, b) => b[0].length - a[0].length);
    for (const [token, dep] of pairs) {
      if (urls[dep] !== undefined) text = text.split(token).join(urls[dep]);
    }
    urls[name] = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  }
  return {
    react: urls["react.js"],
    "react/jsx-runtime": urls["react-jsx-runtime.js"],
    "react-dom": urls["react-dom.js"],
    "react-dom/client": urls["react-dom-client.js"],
    "react-markdown": urls["react-markdown.js"],
    "remark-gfm": urls["remark-gfm.js"]
  };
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
  let vendorUrls;
  try {
    vendorUrls = await loadVendor(cellId);
  } catch (error) {
    showCellError(`读取 vendor 失败：${error.message}`);
    return;
  }
  const name = await readName(cellId);
  const build = getBuilder();
  const ctx = {
    cellId,
    name,
    readMachineConfig: getMachine,
    saveMachineConfig: setMachine,
    buildSource: async () => {
      const outcome = await build.build(cellId, vendorUrls);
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
  state.vendorUrls = vendorUrls;
  const first = await build.build(cellId, vendorUrls);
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

async function writeTemplate(id) {
  const manifest = JSON.parse(await fetchText("/template-manifest.json"));
  for (const path of manifest.files) {
    await opfs.writeText(`cells/${id}/${path}`, await fetchText(`/template/${path}`));
  }
  const vendorManifest = JSON.parse(await fetchText("/vendor-manifest.json"));
  for (const file of vendorManifest.files) {
    await opfs.writeText(`cells/${id}/vendor/${file}`, await fetchText(`/vendor/${file}`));
  }
  await opfs.writeText(`cells/${id}/deps.json`, "{}\n");
}

async function createCell(name) {
  const id = crypto.randomUUID();
  try {
    await writeTemplate(id);
    const agent = JSON.parse(await opfs.readText(`cells/${id}/agent.json`));
    agent.id = id;
    agent.name = name;
    await opfs.writeText(`cells/${id}/agent.json`, `${JSON.stringify(agent, null, 2)}\n`);
  } catch (error) {
    await opfs.remove(`cells/${id}`).catch(() => undefined);
    throw error;
  }
  location.hash = `#/cell/${id}`;
}

/** External repair from the site's own template: fill missing files, always refresh vendor. */
async function repairCell(id) {
  const manifest = JSON.parse(await fetchText("/template-manifest.json"));
  const vendorManifest = JSON.parse(await fetchText("/vendor-manifest.json"));
  let added = 0;
  for (const path of manifest.files) {
    if (await opfs.exists(`cells/${id}/${path}`)) continue;
    await opfs.writeText(`cells/${id}/${path}`, await fetchText(`/template/${path}`));
    added += 1;
  }
  for (const file of vendorManifest.files) {
    await opfs.writeText(`cells/${id}/vendor/${file}`, await fetchText(`/vendor/${file}`));
    added += 1;
  }
  if (!(await opfs.exists(`cells/${id}/deps.json`))) {
    await opfs.writeText(`cells/${id}/deps.json`, "{}\n");
    added += 1;
  }
  return added;
}

async function exportCell(id, name) {
  const files = await opfs.readTree(`cells/${id}`);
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
  getMachine,
  setMachine,
  openCell: (id) => {
    location.hash = `#/cell/${encodeURIComponent(id)}`;
  },
  createCell,
  repairCell,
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
    void renderHome(homeEl, actions);
  }
}

document.getElementById("cell-back").addEventListener("click", () => {
  location.hash = "#/";
});

// A small debug hook for probes and the console (create/export/import cells).
window.__softlet = { createCell, repairCell, importCell, exportCell, deleteCell, openCell, getMachine, setMachine, debug: () => current };

window.addEventListener("hashchange", route);
route();
