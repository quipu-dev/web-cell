/**
 * The site's boot layer: the cell route, cell creation/import/export, machine
 * model config, vendor blob URLs, the esbuild worker and the stable runtime
 * that swaps host and page generations. Site pages live behind renderSite;
 * this module never imports cell code and stays small enough to be rewritten
 * from outside.
 */
import * as opfs from "./opfs.js";
import {
  cellBuildInputKey,
  readCellBuild,
  removeCellBuild,
  renderCellBuild,
  writeCellBuild
} from "./build-cache.js";
import { acquireCellLease } from "./cell-lease.js";
import { createCellLinkBroker } from "./cell-link.js";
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
const cellErrorTitle = document.getElementById("cell-error-title");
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

// ---------- browser tests ----------

let testBuilder = null;
let testFrameSeq = 0;

const TEST_FRAME_READY_MS = 15_000;
const TEST_FRAME_RUN_MS = 120_000;
// The runner document is injected instead of navigated to a .html URL:
// Cloudflare Pages redirects .html paths, and a redirected response cannot
// be returned for a navigation request through the service worker.
const TEST_FRAME_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <base href="/" />
  </head>
  <body>
    <script type="module" src="/test/runner.js"></script>
  </body>
</html>`;

function getTestBuilder() {
  if (testBuilder !== null) return testBuilder;
  const worker = new Worker("/test-worker.js", { type: "module" });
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
    for (const waiter of pending.values()) {
      waiter.resolve({ ok: false, log: `测试构建 Worker 错误：${event.message || "未知"}` });
    }
    pending.clear();
  };
  testBuilder = {
    bundle(message) {
      const id = next++;
      return new Promise((resolve) => {
        pending.set(id, { resolve });
        worker.postMessage({ ...message, id });
      });
    }
  };
  return testBuilder;
}

function testErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function testAbortError() {
  const error = new Error("测试已停止");
  error.name = "AbortError";
  return error;
}

async function testRuntimeUrl(state) {
  if (state.testRuntimeUrl !== null) return state.testRuntimeUrl;
  if (state.testRuntimePromise === null) {
    state.testRuntimePromise = (async () => {
      const response = await fetch("/test/react-dom-server.js");
      if (!response.ok) throw new Error(`读取测试运行时失败：HTTP ${response.status}`);
      const text = await response.text();
      const url = URL.createObjectURL(new Blob([fillVendorTokens(text, state.vendorFiles)], { type: "text/javascript" }));
      if (state.disposed) {
        URL.revokeObjectURL(url);
        throw new Error("细胞已关闭");
      }
      state.testRuntimeUrl = url;
      return url;
    })().finally(() => {
      state.testRuntimePromise = null;
    });
  }
  return state.testRuntimePromise;
}

function runInFrame(state, bundleUrl, options, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(testAbortError());
      return;
    }
    const iframe = document.createElement("iframe");
    const id = ++testFrameSeq;
    let ready = false;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
      if (timer !== null) clearTimeout(timer);
      state.testCleanups.delete(cancel);
      try {
        iframe.remove();
      } catch {
        // the document may already be gone
      }
    };
    const finish = (error, value) => {
      if (settled) return;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const armTimeout = (ms, message) => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => finish(new Error(message)), ms);
    };
    const cancel = () => finish(testAbortError());
    const onAbort = () => cancel();
    const onMessage = (event) => {
      if (event.origin !== location.origin) return;
      if (event.source !== iframe.contentWindow) return;
      const data = event.data;
      if (data === null || typeof data !== "object") return;
      if (data.type === "ready" && !ready) {
        ready = true;
        armTimeout(TEST_FRAME_RUN_MS, "测试 iframe 执行超时");
        try {
          iframe.contentWindow?.postMessage(
            { type: "run", id, bundleUrl, options },
            location.origin
          );
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
      if (data.type === "result" && data.id === id) {
        if (data.ok === true) finish(undefined, data.result);
        else finish(new Error(data.error === undefined ? "测试执行失败" : String(data.error)));
      }
    };

    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    iframe.style.cssText =
      "position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none;";
    window.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
    state.testCleanups.add(cancel);
    armTimeout(TEST_FRAME_READY_MS, "测试 iframe 未就绪");
    document.body.appendChild(iframe);
    try {
      const doc = iframe.contentDocument;
      if (doc === null) throw new Error("测试 iframe 无法初始化");
      doc.open();
      doc.write(TEST_FRAME_HTML);
      doc.close();
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function runTestFile(state, entry, options = {}) {
  const started = performance.now();
  const file = entry;
  const signal = options.signal;
  const empty = { file, total: 0, passed: 0, failed: 0, durationMs: 0, failures: [] };
  if (signal?.aborted) throw testAbortError();
  if (state.disposed) return { ...empty, loadError: "细胞已关闭" };

  let built;
  try {
    const [vendorUrls, runtimeUrl] = await Promise.all([state.bareUrls(), testRuntimeUrl(state)]);
    if (signal?.aborted) throw testAbortError();
    built = await getTestBuilder().bundle({
      cellId: state.cellId,
      entry,
      vendorUrls,
      extraUrls: {
        "react-dom/server": runtimeUrl,
        "react-dom/server.browser": runtimeUrl
      },
      shimSource: String(options.shimSource ?? "")
    });
  } catch (error) {
    if (signal?.aborted) throw testAbortError();
    return { ...empty, loadError: `构建测试失败：${testErrorMessage(error)}` };
  }
  if (signal?.aborted) throw testAbortError();
  if (!built || built.ok !== true) {
    return { ...empty, loadError: `构建测试失败：\n${built?.log || "未知错误"}` };
  }

  const url = URL.createObjectURL(new Blob([built.js], { type: "text/javascript" }));
  try {
    const result = await runInFrame(
      state,
      url,
      options.name === undefined ? {} : { name: options.name },
      signal
    );
    const total = Math.max(0, Math.floor(Number(result?.total) || 0));
    const passed = Math.max(0, Math.floor(Number(result?.passed) || 0));
    const failed = Math.max(0, Math.floor(Number(result?.failed) || 0));
    const failures = Array.isArray(result?.failures)
      ? result.failures.map((failure) => ({
          name: String(failure?.name ?? ""),
          message: String(failure?.message ?? "")
        }))
      : [];
    const out = {
      file,
      total,
      passed,
      failed,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      failures
    };
    if (total === 0) out.loadError = "测试文件没有注册任何用例";
    return out;
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw testAbortError();
    return { ...empty, loadError: `加载测试失败：${testErrorMessage(error)}` };
  } finally {
    URL.revokeObjectURL(url);
  }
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
  if (old !== null) {
    old.disposed = true;
    try {
      old.pageHandle?.dispose?.();
    } catch {
      // the page is already gone
    }
    try {
      old.pageEnd?.dispose?.();
    } catch {
      // the page end is going away with the route
    }
    for (const host of [old.host, old.pendingHost]) {
      if (host === null || host === undefined) continue;
      try {
        host.off?.();
      } catch {
        // the old generation is being replaced anyway
      }
      try {
        host.instance.dispose();
      } catch {
        // the old generation is being replaced anyway
      }
      try {
        host.end?.dispose?.();
      } catch {
        // the old generation is being replaced anyway
      }
    }
    if (old.pagePending !== null) URL.revokeObjectURL(old.pagePending.entryUrl);
    for (const cancel of [...old.testCleanups]) {
      try {
        cancel();
      } catch {
        // the run is already gone
      }
    }
    old.testCleanups.clear();
    if (old.testRuntimeUrl !== null) URL.revokeObjectURL(old.testRuntimeUrl);
    old.testRuntimeUrl = null;
    old.listeners.clear();
    old.pageUpdateListeners.clear();
    try {
      old.link?.dispose?.();
    } catch {
      // the route is leaving; the channel ends are already detached
    }
    try {
      old.lease?.release?.();
    } catch {
      // the browser may already have released the lock
    }
  }
  resetRoot();
  delete globalThis.__webCell;
  if (cellError !== null) cellError.hidden = true;
  if (cellReload !== null) cellReload.hidden = true;
  hideLoading();
  // Cell CSS is page-global while a cell is mounted; it must not style the
  // site page or the next boot surface.
  cellStyle.textContent = "";
}

function showCellError(text, title = "这个细胞加载失败了") {
  hideLoading();
  if (cellErrorTitle !== null) cellErrorTitle.textContent = title;
  if (cellErrorText !== null) cellErrorText.textContent = text;
  if (cellError !== null) cellError.hidden = false;
  if (cellReload !== null) cellReload.hidden = false;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function toolsOf(host) {
  return host.tools.tools.map((tool) => tool.name);
}

function emitPageUpdate(state) {
  const update = { available: state.pagePending !== null, revision: state.revision };
  for (const listener of state.pageUpdateListeners) {
    try {
      listener(update);
    } catch (error) {
      console.error("page update listener failed", error);
    }
  }
}

function forwardHostEvent(state, host, event) {
  if (state.disposed || state.host === null || state.host.instance !== host) return;
  if (
    event.type === "turn" &&
    event.running === false &&
    state.pendingHost !== null &&
    state.pendingHost.fromTool === true
  ) {
    // The calling turn is being handed off: the new host resumes it, so the
    // reader must not see an idle gap between the generations.
    return;
  }
  for (const listener of state.listeners) {
    try {
      listener(event);
    } catch (error) {
      console.error("cell listener failed", error);
    }
  }
  if (event.type === "turn" && event.running === false && state.pendingHost !== null && state.pendingHost.fromTool !== true) {
    void activatePendingHost(state);
  }
}

function hostContext(state, link) {
  return {
    cellId: state.cellId,
    name: state.name,
    link,
    buildSource: () => buildCellSource(state),
    installGeneration: (options) => installGeneration(state, options),
    finishHandoff: () => activatePendingHost(state),
    runTestFile: (entry, options) => runTestFile(state, entry, options),
    goHome: () => goHome()
  };
}

async function importHost(state, js) {
  const end = state.link.host();
  let instance = null;
  const url = URL.createObjectURL(new Blob([js], { type: "text/javascript" }));
  try {
    let module;
    try {
      module = await import(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (typeof module.createHost !== "function") throw new Error("宿主入口没有导出 createHost(ctx)");
    instance = module.createHost(hostContext(state, end.link));
    if (typeof instance.load !== "function" || typeof instance.activate !== "function") {
      throw new Error("宿主实例缺少 load()/activate()");
    }
    await instance.load();
    return { instance, end };
  } catch (error) {
    try {
      instance?.dispose?.();
    } catch {
      // the host failed before it could be used
    }
    end.dispose();
    throw error;
  }
}

function setPagePending(state, build) {
  if (build.pageDigest === state.loadedPageDigest) {
    if (state.pagePending !== null && !state.updatingPage) URL.revokeObjectURL(state.pagePending.entryUrl);
    state.pagePending = null;
    return false;
  }
  if (state.pagePending !== null && state.pagePending.digest === build.pageDigest) return true;
  if (state.pagePending !== null && !state.updatingPage) URL.revokeObjectURL(state.pagePending.entryUrl);
  state.pagePending = {
    entryUrl: URL.createObjectURL(new Blob([build.page], { type: "text/javascript" })),
    css: build.css,
    digest: build.pageDigest
  };
  return true;
}

async function buildCellSource(state) {
  state.pendingBuild = null;
  const built = await buildCellArtifacts(state);
  if (!built.ok) return { ok: false, log: built.log };
  state.pendingBuild = {
    host: built.host,
    page: built.page,
    css: built.css,
    hostDigest: built.hostDigest,
    pageDigest: built.pageDigest,
    log: built.log
  };
  return {
    ok: true,
    log: built.log,
    changedHost: built.hostDigest !== state.artifactHostDigest,
    changedPage: built.pageDigest !== state.artifactPageDigest
  };
}

async function finishBuild(rendered, log) {
  const hostDigest = await sha256Hex(rendered.host);
  const pageDigest = await sha256Hex(`${rendered.page}\n/* css */\n${rendered.css}`);
  return {
    ok: true,
    host: rendered.host,
    page: rendered.page,
    css: rendered.css,
    hostDigest,
    pageDigest,
    log
  };
}

/**
 * The one place that turns a cell's source into rendered host/page artifacts.
 * A cache hit returns before `getBuilder()` runs, so an unchanged cell skips
 * the esbuild-wasm worker entirely. Cache reads and writes are best effort:
 * the build result still serves when the cache is unavailable or corrupt.
 */
async function buildCellArtifacts(state) {
  const bindings = await state.bareUrls();
  const bindingNames = Object.keys(bindings);
  let key = null;
  let cached = null;
  try {
    key = await cellBuildInputKey(state.cellId, bindingNames);
    cached = await readCellBuild(state.cellId, key);
  } catch {
    // Nothing to reuse; fall through to the ordinary build.
  }
  if (cached !== null) {
    try {
      return await finishBuild(renderCellBuild(cached, bindings), cached.log);
    } catch {
      // The record no longer matches the current bindings. Drop it and rebuild.
      await removeCellBuild(state.cellId);
    }
  }
  let outcome;
  try {
    outcome = await getBuilder().build(state.cellId, bindings);
  } catch (error) {
    return { ok: false, log: error instanceof Error ? error.stack ?? error.message : String(error) };
  }
  if (!outcome.ok) return { ok: false, log: outcome.log ?? "构建失败" };
  const raw = { host: outcome.host, page: outcome.page, css: outcome.css ?? "" };
  const log = outcome.log ?? "";
  let rendered;
  try {
    rendered = renderCellBuild(raw, bindings);
  } catch (error) {
    return { ok: false, log: error instanceof Error ? error.message : String(error) };
  }
  if (key !== null) {
    try {
      const after = await cellBuildInputKey(state.cellId, bindingNames);
      if (after === key) await writeCellBuild(state.cellId, key, { ...raw, log });
    } catch {
      // Caching is best effort; the build itself already succeeded.
    }
  }
  return await finishBuild(rendered, log);
}

async function installGeneration(state, options = {}) {
  const build = state.pendingBuild;
  if (build === null) return { ok: false, text: "没有可安装的构建" };
  state.pendingBuild = null;
  const hostChanged = build.hostDigest !== state.artifactHostDigest;
  const pageChanged = build.pageDigest !== state.artifactPageDigest;
  if (!hostChanged && !pageChanged) {
    return {
      ok: true,
      hostChanged: false,
      pageChanged: build.pageDigest !== state.loadedPageDigest,
      tools: state.host === null ? [] : toolsOf(state.host.instance),
      revision: state.revision
    };
  }
  let instance = null;
  let end = null;
  if (hostChanged) {
    try {
      const imported = await importHost(state, build.host);
      instance = imported.instance;
      end = imported.end;
    } catch (error) {
      return { ok: false, text: error instanceof Error ? error.stack ?? error.message : String(error) };
    }
  }
  const previousTools = state.host === null ? [] : toolsOf(state.host.instance);
  const tools = instance === null ? previousTools : toolsOf(instance);
  const addedTools = tools.filter((name) => !previousTools.includes(name));
  const removedTools = previousTools.filter((name) => !tools.includes(name));
  state.artifactHostDigest = build.hostDigest;
  state.artifactPageDigest = build.pageDigest;
  state.revision += 1;
  setPagePending(state, build);
  if (hostChanged) {
    const wasFromTool = state.pendingHost !== null && state.pendingHost.fromTool === true;
    if (state.pendingHost !== null) {
      state.pendingHost.instance.dispose();
      state.pendingHost.end?.dispose?.();
    }
    state.pendingHost = {
      instance,
      end,
      digest: build.hostDigest,
      tools,
      fromTool: options.fromTool === true || wasFromTool
    };
  }
  emitPageUpdate(state);
  return {
    ok: true,
    revision: state.revision,
    hostChanged,
    pageChanged: build.pageDigest !== state.loadedPageDigest,
    tools,
    addedTools,
    removedTools
  };
}

async function activatePendingHost(state) {
  if (state.disposed || state.activating) return;
  const pending = state.pendingHost;
  if (pending === null) return;
  state.activating = true;
  const old = state.host;
  state.pendingHost = null;
  const off = pending.instance.subscribe((event) => forwardHostEvent(state, pending.instance, event));
  state.host = { instance: pending.instance, digest: pending.digest, off, end: pending.end };
  pending.end.attach();
  try {
    await pending.instance.activate();
  } catch (error) {
    if (state.disposed) {
      pending.instance.dispose();
      pending.end.dispose();
      state.activating = false;
      return;
    }
    if (state.host !== null && state.host.instance === pending.instance) {
      off();
      state.host = old;
      old?.end?.attach?.();
    }
    pending.instance.dispose();
    pending.end.dispose();
    state.activating = false;
    await appendLog(state.cellId, `generation activate failed: ${String(error?.message || error).slice(0, 500)}`);
    return;
  }
  if (old !== null) {
    old.off?.();
    old.instance.dispose();
    old.end?.dispose?.();
  }
  state.activating = false;
  if (state.pendingHost !== null) void activatePendingHost(state);
}

async function updatePage(state) {
  if (state.pagePending === null || state.updatingPage) return false;
  const pending = state.pagePending;
  state.updatingPage = true;
  let pageEnd = null;
  const previousCss = cellStyle.textContent ?? "";
  const preload = document.createElement("style");
  preload.media = "not all";
  preload.textContent = pending.css;
  document.head.appendChild(preload);
  try {
    const module = await import(pending.entryUrl);
    if (state.disposed) return false;
    if (typeof module.mount !== "function") throw new Error("页面入口没有导出 mount(container, cell)");
    cellStyle.textContent = pending.css;
    preload.remove();
    pageEnd = state.link.page();
    const handle = await module.mount(cellRoot, withPageLink(state.cell, pageEnd.link));
    if (state.disposed) {
      try {
        handle?.dispose?.();
      } catch {
        // the page is closing
      }
      pageEnd.dispose();
      return false;
    }
    const oldHandle = state.pageHandle;
    const oldEnd = state.pageEnd;
    state.pageHandle = handle;
    state.pageEnd = pageEnd;
    pageEnd.attach();
    oldEnd?.dispose?.();
    state.loadedPageDigest = pending.digest;
    if (state.pagePending === pending) {
      state.pagePending = null;
      URL.revokeObjectURL(pending.entryUrl);
    } else {
      URL.revokeObjectURL(pending.entryUrl);
    }
    emitPageUpdate(state);
    try {
      oldHandle?.dispose?.();
    } catch {
      // the old page is already unmounted
    }
    return true;
  } catch (error) {
    pageEnd?.dispose?.();
    preload.remove();
    cellStyle.textContent = previousCss;
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    state.updatingPage = false;
  }
}

/** A page generation sees the stable facade plus just its own end of the link. */
function withPageLink(cell, link) {
  const pageCell = Object.create(cell);
  Object.defineProperty(pageCell, "link", {
    value: link,
    enumerable: true
  });
  return pageCell;
}

function createCellFacade(state) {
  const forward = (name) => (...args) => {
    const host = state.host;
    if (host === null) return Promise.reject(new Error("宿主尚未就绪"));
    return host.instance[name](...args);
  };
  const cell = {
    get cellId() {
      return state.cellId;
    },
    get name() {
      return state.host?.instance.name ?? state.name;
    },
    get sessionId() {
      return state.host?.instance.sessionId ?? "";
    },
    get running() {
      return state.host?.instance.running === true;
    },
    get link() {
      return state.pageEnd?.link;
    },
    get vfs() {
      return state.host?.instance.vfs;
    },
    get tools() {
      return state.host?.instance.tools;
    },
    records: forward("records"),
    subscribe(listener) {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    pageUpdate() {
      return { available: state.pagePending !== null, revision: state.revision };
    },
    onPageUpdate(listener) {
      state.pageUpdateListeners.add(listener);
      return () => state.pageUpdateListeners.delete(listener);
    },
    updatePage: () => updatePage(state),
    goHome: () => goHome(),
    applyNow: async () => {
      const host = state.host;
      if (host === null) throw new Error("宿主尚未就绪");
      const result = await host.instance.applyNow();
      if (result.ok === true && state.pendingHost !== null && host.instance.running !== true) {
        await activatePendingHost(state);
      }
      return result;
    }
  };
  const methods = [
    "history",
    "listSessions",
    "send",
    "steer",
    "stop",
    "cancelTool",
    "continueTurn",
    "selectSession",
    "newSession",
    "deleteSession",
    "renameSession",
    "getConfig",
    "getCatalog",
    "saveModel",
    "followDefault",
    "saveDefaults",
    "saveMaxFailures",
    "admitAttachment",
    "attachmentUrl"
  ];
  for (const name of methods) cell[name] = forward(name);
  return cell;
}

async function openCell(cellId) {
  disposeCurrent();
  homeEl.hidden = true;
  cellEl.hidden = false;
  resetRoot();
  const state = {
    cellId,
    name: cellId,
    disposed: false,
    lease: null,
    link: createCellLinkBroker(),
    pageHandle: null,
    pageEnd: null,
    host: null,
    pendingHost: null,
    pendingBuild: null,
    pagePending: null,
    artifactHostDigest: "",
    artifactPageDigest: "",
    loadedPageDigest: "",
    revision: 0,
    listeners: new Set(),
    pageUpdateListeners: new Set(),
    updatingPage: false,
    activating: false,
    bareUrls: null,
    cell: null,
    vendorFiles: null,
    testRuntimeUrl: null,
    testRuntimePromise: null,
    testCleanups: new Set()
  };
  current = state;
  const lease = await acquireCellLease(cellId);
  if (current !== state) {
    lease.release();
    return;
  }
  if (!lease.supported) {
    showCellError(
      "此浏览器不支持 Web Locks，不能保证同一个细胞只在一个标签页中打开。",
      "无法打开这个细胞"
    );
    return;
  }
  if (!lease.granted) {
    showCellError(
      "这个细胞已在另一个标签页中打开。请在那个标签页关闭它，然后点「重新加载页面」再试。",
      "这个细胞正在另一个标签页中打开"
    );
    return;
  }
  state.lease = lease;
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
  state.vendorFiles = vendor.files;
  const name = await readName(cellId);
  if (current !== state) return;
  state.name = name;
  document.title = `${name} · Softlet`;
  const depsCache = new Map();
  state.bareUrls = async () => ({
    ...vendor.bare,
    ...(await loadDependencies(cellId, vendor.files, depsCache))
  });
  state.cell = createCellFacade(state);
  setLoadingText("正在构建页面…");
  let first;
  try {
    first = await buildCellArtifacts(state);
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
  state.artifactHostDigest = first.hostDigest;
  state.artifactPageDigest = first.pageDigest;
  state.loadedPageDigest = first.pageDigest;
  setLoadingText("正在启动宿主…");
  let host;
  let hostEnd = null;
  try {
    const imported = await importHost(state, first.host);
    host = imported.instance;
    hostEnd = imported.end;
    if (current !== state) {
      host.dispose();
      hostEnd.dispose();
      return;
    }
    const off = host.subscribe((event) => forwardHostEvent(state, host, event));
    state.host = { instance: host, digest: first.hostDigest, off, end: hostEnd };
    hostEnd.attach();
    await host.activate();
  } catch (error) {
    if (current !== state) return;
    state.host?.off?.();
    state.host?.end?.dispose?.();
    host?.dispose?.();
    state.host = null;
    showCellError(`宿主启动失败：\n${error?.stack || error}`);
    await appendLog(cellId, `host activate failed: ${String(error?.message || error).slice(0, 500)}`);
    return;
  }
  if (current !== state) return;
  setLoadingText("正在启动页面…");
  let pageEnd = null;
  try {
    const url = URL.createObjectURL(new Blob([first.page], { type: "text/javascript" }));
    let module;
    try {
      module = await import(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (typeof module.mount !== "function") throw new Error("页面入口没有导出 mount(container, cell)");
    cellStyle.textContent = first.css ?? "";
    pageEnd = state.link.page();
    const handle = await module.mount(cellRoot, withPageLink(state.cell, pageEnd.link));
    if (current !== state) {
      try {
        handle?.dispose?.();
      } catch {
        // the page is already being replaced
      }
      pageEnd.dispose();
      return;
    }
    state.pageHandle = handle;
    state.pageEnd = pageEnd;
    pageEnd.attach();
    if (cellError !== null) cellError.hidden = true;
    if (cellReload !== null) cellReload.hidden = true;
    hideLoading();
  } catch (error) {
    pageEnd?.dispose?.();
    if (current !== state) return;
    cellStyle.textContent = "";
    resetRoot();
    showCellError(`页面启动失败：\n${error?.stack || error}`);
    await appendLog(cellId, `page activate failed: ${String(error?.message || error).slice(0, 500)}`);
  }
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
  await removeCellBuild(id);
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
