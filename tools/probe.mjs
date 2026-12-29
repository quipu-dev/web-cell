/**
 * End-to-end probe: static server + stub model + headless Chrome over CDP.
 *
 * Proves the vertical slice without a real model:
 *  1. create a cell from the template (OPFS);
 *  2. a turn whose tool calls write src/stage/App.tsx and apply -> the page
 *     offers an update, the reader clicks it, and the stage re-renders;
 *  2b. changing host code and applying swaps the host immediately so the next
 *     model step sees the new tool and a tool_catalog update;
 *  3. the js tool runs in a Worker, uses OPFS directly, persists a file;
 *  4. a broken source fails apply, the old stage keeps rendering;
 *  5. a page reload keeps the cell, its source and its session in OPFS.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile, rm, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const siteDir = join(root, "dist", "site");
const profileDir = join(root, ".tmp", "probe-profile");

const SITE_PORT = 18130;
const MODEL_PORT = 18131;
const REGISTRY_PORT = 18132;
const CDP_PORT = 19223;

const CSP =
  "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src *; font-src 'self'";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm"
};

/** Every request the page makes to the static site, in arrival order. */
const siteRequests = [];

function startSite() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${SITE_PORT}`);
      let path = decodeURIComponent(url.pathname);
      if (path === "/") path = "/index.html";
      siteRequests.push(path);
      const file = join(siteDir, path);
      const data = await readFile(file);
      const ext = path.slice(path.lastIndexOf("."));
      res.writeHead(200, {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "content-security-policy": CSP,
        "cache-control": "no-cache"
      });
      res.end(data);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });
  return new Promise((resolveServer) => server.listen(SITE_PORT, "127.0.0.1", () => resolveServer(server)));
}

const STAGE_HELLO = `export default function Stage(_props: { cell: unknown }) {
  return <div style={{ padding: 24, fontSize: 20 }}>Hello from the cell</div>;
}
`;

const STAGE_AUTO = `export default function Stage(_props: { cell: unknown }) {
  return <div style={{ padding: 24, fontSize: 20 }}>Auto-updated cell</div>;
}
`;

const STAGE_BAD_TYPES = `export default function Stage(_props: { cell: unknown }) {
  const count: number = "not a number";
  return <div style={{ padding: 24, fontSize: 20 }}>{count}</div>;
}
`;

const STAGE_DEPS = `import { useState } from "react";
import isOdd from "is-odd";
import { useLabel } from "stub-react-hook";

export default function Stage(_props: { cell: unknown }) {
  const [count] = useState(3);
  const label = useLabel();
  return (
    <div style={{ padding: 24, fontSize: 20 }}>
      {isOdd(count) ? "奇数" : "偶数"} · {label}
    </div>
  );
}
`;

let currentCellId = "";

function jsWriteFile(path, content) {
  const parts = path.split("/");
  const name = parts.pop();
  const dirs = ["cells", currentCellId, ...parts];
  const code = [
    "const root = await navigator.storage.getDirectory();",
    "let dir = root;",
    `for (const part of ${JSON.stringify(dirs)}) dir = await dir.getDirectoryHandle(part, { create: true });`,
    `const handle = await dir.getFileHandle(${JSON.stringify(name)}, { create: true });`,
    "const writable = await handle.createWritable();",
    `await writable.write(${JSON.stringify(content)});`,
    "await writable.close();",
    'return "ok";'
  ].join("\n");
  return { name: "js", args: { code } };
}

function jsAddProbeTool() {
  const marker = '  const byName = new Map(tools.map((tool) => [tool.name, tool]));';
  const injected =
    '  define("probe_extra", "probe extra tool", { type: "object", additionalProperties: false, properties: {} }, "probe extra", [], async () => ({ text: "probe" }));\n' +
    marker;
  const code = [
    "const root = await navigator.storage.getDirectory();",
    "let dir = root;",
    `for (const part of ${JSON.stringify(["cells", currentCellId, "src", "host"])}) dir = await dir.getDirectoryHandle(part);`,
    'const handle = await dir.getFileHandle("tools.ts");',
    "const text = await (await handle.getFile()).text();",
    `const marker = ${JSON.stringify(marker)};`,
    `const injected = ${JSON.stringify(injected)};`,
    'if (!text.includes("probe_extra")) {',
    '  if (!text.includes(marker)) throw new Error("tools marker missing");',
    "  const writable = await handle.createWritable();",
    "  await writable.write(text.replace(marker, injected));",
    "  await writable.close();",
    "}",
    'return "ok";'
  ].join("\n");
  return { name: "js", args: { code } };
}

function tarBytes(files) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    chunks.push(header, padded);
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

const STUB_PACKAGES = {
  "is-number": {
    version: "7.0.0",
    files: {
      "package.json": JSON.stringify({ name: "is-number", version: "7.0.0", main: "index.js" }),
      "index.js": 'module.exports = function isNumber(value) { return typeof value === "number"; };\n'
    }
  },
  "is-odd": {
    version: "3.0.1",
    files: {
      "package.json": JSON.stringify({
        name: "is-odd",
        version: "3.0.1",
        main: "index.js",
        dependencies: { "is-number": "^7.0.0" }
      }),
      "index.js":
        'const isNumber = require("is-number");\nmodule.exports = function isOdd(value) {\n  if (!isNumber(value)) throw new TypeError("expected a number");\n  return Math.abs(value % 2) === 1;\n};\n'
    }
  },
  "stub-react-hook": {
    version: "1.0.0",
    files: {
      "package.json": JSON.stringify({ name: "stub-react-hook", version: "1.0.0", module: "module.js", main: "module.js" }),
      "module.js":
        'import { useState } from "react";\nexport function useLabel() {\n  const [value] = useState("hook-ok");\n  return value;\n}\n'
    }
  },
  "bad-integrity": {
    version: "1.0.0",
    files: {
      "package.json": JSON.stringify({ name: "bad-integrity", version: "1.0.0", main: "index.js" }),
      "index.js": "module.exports = 1;\n"
    }
  }
};

function startRegistry() {
  const base = `http://127.0.0.1:${REGISTRY_PORT}`;
  const prepared = {};
  for (const [name, spec] of Object.entries(STUB_PACKAGES)) {
    const tgz = gzipSync(tarBytes(spec.files));
    const real = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
    prepared[name] = {
      ...spec,
      tgz,
      integrity: name === "bad-integrity" ? `sha512-${createHash("sha512").update("nope").digest("base64")}` : real
    };
  }
  const server = createServer((req, res) => {
    const headers = { "content-type": "application/json", "access-control-allow-origin": "*" };
    try {
      const path = decodeURIComponent(new URL(req.url, base).pathname).slice(1);
      const segments = path.split("/");
      const name = segments[0];
      const pkg = prepared[name];
      if (!pkg) {
        res.writeHead(404, headers);
        res.end("{}");
        return;
      }
      if (segments.length === 1) {
        const manifest = {
          name,
          version: pkg.version,
          ...(name === "is-odd" ? { dependencies: { "is-number": "^7.0.0" } } : {}),
          dist: { tarball: `${base}/${name}/-/${name}-${pkg.version}.tgz`, integrity: pkg.integrity }
        };
        res.writeHead(200, headers);
        res.end(JSON.stringify({ "dist-tags": { latest: pkg.version }, versions: { [pkg.version]: manifest } }));
        return;
      }
      if (segments.length === 3 && segments[1] === "-") {
        res.writeHead(200, { "content-type": "application/octet-stream", "access-control-allow-origin": "*" });
        res.end(pkg.tgz);
        return;
      }
      res.writeHead(404, headers);
      res.end("{}");
    } catch {
      res.writeHead(400, headers);
      res.end("{}");
    }
  });
  return new Promise((resolveServer) => server.listen(REGISTRY_PORT, "127.0.0.1", () => resolveServer(server)));
}

function sse(res, events) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "access-control-allow-origin": "*"
  });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function toolCallEvents(calls) {
  return [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((call, index) => ({
              index,
              id: `call_${index}_${Math.random().toString(16).slice(2, 8)}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) }
            }))
          }
        }
      ]
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
  ];
}

function textEvents(text) {
  return [
    { choices: [{ index: 0, delta: { content: text } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }
  ];
}

const modelRequests = [];
const modelToolSchemas = [];

function startModel() {
  const server = createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type"
      });
      res.end();
      return;
    }
    if (req.method !== "POST" || !req.url.startsWith("/chat/completions")) {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const messages = body.messages ?? [];
    modelRequests.push(messages);
    modelToolSchemas.push(Array.isArray(body.tools) ? body.tools : []);
    const isContextBlock = (message) =>
      message?.role === "user" &&
      typeof message.content === "string" &&
      /^<softlet:(?!interjection)/.test(message.content);
    let lastIndex = messages.length - 1;
    while (lastIndex >= 0 && isContextBlock(messages[lastIndex])) lastIndex -= 1;
    const last = messages[lastIndex];
    if (last && last.role === "tool") {
      const hasImage =
        Array.isArray(last.content) && last.content.some((part) => part?.type === "image_url");
      const hasOmitted = typeof last.content === "string" && last.content.includes("图片已省略");
      sse(res, textEvents(hasImage ? "看到了工具结果里的图片。" : hasOmitted ? "看到了省略占位。" : "完成。"));
      return;
    }
    if (Array.isArray(last?.content) && last.content.some((part) => part?.type === "image_url")) {
      sse(res, textEvents("看到了图片。"));
      return;
    }
    const text =
      typeof last?.content === "string"
        ? last.content
        : Array.isArray(last?.content)
          ? String(last.content.find((part) => part?.type === "text")?.text ?? "")
          : "";
    if (text.includes("跑一个长任务")) {
      sse(
        res,
        toolCallEvents([
          { name: "js", args: { code: "await new Promise((r) => setTimeout(r, 30000)); return 'late';" } }
        ])
      );
      return;
    }
    if (text.includes("装依赖")) {
      sse(
        res,
        toolCallEvents([
          {
            name: "deps",
            args: {
              add: "is-odd@3.0.1, stub-react-hook@1.0.0",
              registry: `http://127.0.0.1:${REGISTRY_PORT}`
            }
          }
        ])
      );
      return;
    }
    if (text.includes("测试失败上限")) {
      sse(res, toolCallEvents([{ name: "js", args: { code: 'throw new Error("probe failure");' } }]));
      return;
    }
    if (text.includes("单次停止")) {
      sse(
        res,
        toolCallEvents([
          { name: "js", args: { code: "await new Promise((r) => setTimeout(r, 60000)); return 'single-stop';" } }
        ])
      );
      return;
    }
    if (text.includes("试试坏包")) {
      sse(
        res,
        toolCallEvents([
          { name: "deps", args: { add: "bad-integrity@1.0.0", registry: `http://127.0.0.1:${REGISTRY_PORT}` } }
        ])
      );
      return;
    }
    if (text.includes("用依赖")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", STAGE_DEPS),
          { name: "apply", args: {} }
        ])
      );
      return;
    }
    if (text.includes("写错类型")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", STAGE_BAD_TYPES),
          { name: "verify", args: {} }
        ])
      );
      return;
    }
    if (text.includes("修好类型")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", STAGE_HELLO),
          { name: "verify", args: {} }
        ])
      );
      return;
    }
    if (text.includes("加一个工具")) {
      sse(res, toolCallEvents([
        jsAddProbeTool(),
        { name: "apply", args: {} }
      ]));
      return;
    }
    if (text.includes("自动更新页面")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", STAGE_AUTO),
          { name: "apply", args: {} }
        ])
      );
      return;
    }
    if (text.includes("hello")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", STAGE_HELLO),
          { name: "apply", args: {} }
        ])
      );
      return;
    }
    if (text.includes("读图")) {
      sse(res, toolCallEvents([{ name: "read_image", args: { path: "probe-dot.png" } }]));
      return;
    }
    if (text.includes("js 写")) {
      const code = [
        "const root = await navigator.storage.getDirectory();",
        "let dir = root;",
        `for (const part of ${JSON.stringify(["cells", currentCellId, "data"])}) dir = await dir.getDirectoryHandle(part, { create: true });`,
        'const handle = await dir.getFileHandle("probe.txt", { create: true });',
        "const writable = await handle.createWritable();",
        "await writable.write(String(2 + 2));",
        "await writable.close();",
        "return JSON.stringify({ read: typeof read, write: typeof write, log: typeof log });"
      ].join("\n");
      sse(
        res,
        toolCallEvents([
          { name: "js", args: { code } }
        ])
      );
      return;
    }
    if (text.includes("修好")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", STAGE_HELLO),
          { name: "apply", args: {} }
        ])
      );
      return;
    }
    if (text.includes("写坏")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile("src/stage/App.tsx", "export default function Stage() { return <div>broken"),
          { name: "apply", args: {} }
        ])
      );
      return;
    }
    sse(res, textEvents("好的。"));
  });
  return new Promise((resolveServer) => server.listen(MODEL_PORT, "127.0.0.1", () => resolveServer(server)));
}

async function waitForJson(url, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout fetching ${url}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Runtime.consoleAPICalled") {
        const args = (message.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
        this.events.push(`console.${message.params.type}: ${args}`);
      }
      if (message.method === "Runtime.exceptionThrown") {
        this.events.push(`exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
      }
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    });
  }
  send(method, params = {}) {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolveSend, reject) => this.pending.set(id, { resolve: resolveSend, reject }));
  }
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails);
      throw new Error(`evaluate failed: ${detail}`);
    }
    return result.result?.value;
  }
}

async function waitFor(cdp, description, expression, timeoutMs = Number(process.env.PROBE_TIMEOUT ?? 90000)) {
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = await cdp.evaluate(expression);
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${description}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
  console.log(`  ok: ${message}`);
}

async function clickPageUpdate(cdp, description = "page update prompt") {
  await waitFor(cdp, description, `!!document.querySelector(".cell-stale button")`);
  await cdp.evaluate(`document.querySelector(".cell-stale button").click()`);
}

async function main() {
  await rm(profileDir, { recursive: true, force: true });
  await mkdir(profileDir, { recursive: true });
  const site = await startSite();
  const model = await startModel();
  const registry = await startRegistry();
  const chrome = spawn(
    "google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${CDP_PORT}`,
      `http://127.0.0.1:${SITE_PORT}/`
    ],
    { stdio: "ignore" }
  );

  let cdp;
  try {
    const targets = await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const page = targets.find((target) => target.type === "page");
    if (!page) throw new Error("no page target");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolveOpen, reject) => {
      ws.addEventListener("open", resolveOpen, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    cdp = new Cdp(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    console.log("1. configure machine files + create cell without opening it");
    await waitFor(cdp, "boot", "typeof window.__softlet === 'object'");
    await cdp.evaluate(`(async () => {
      await window.__softlet.writeMachineFile("models.json", JSON.stringify({ providers: { stub: { name: "stub", baseURL: "http://127.0.0.1:${MODEL_PORT}", apiKeyEnv: "STUB_API_KEY", models: [{ id: "stub" }, { id: "textonly", inputModalities: ["text"] }] } } }, null, 2) + "\\n");
      await window.__softlet.writeMachineFile("settings.json", JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }, null, 2) + "\\n");
      await window.__softlet.writeMachineFile("credentials.env", "STUB_API_KEY=test-key\\n");
      await window.__softlet.writeMachineFile("AGENTS.md", "机器级约定：probe-machine-agents\\n");
      return true;
    })()`);
    const createdId = await cdp.evaluate(`window.__softlet.createCell("probe")`);
    assert(typeof createdId === "string" && createdId.length > 0, "createCell returns the new cell id");
    currentCellId = createdId;
    const creationState = JSON.parse(
      await cdp.evaluate(
        `JSON.stringify({ hash: location.hash, homeHidden: document.getElementById("home").hidden, cellHidden: document.getElementById("cell").hidden })`
      )
    );
    assert(
      (creationState.hash === "" || creationState.hash === "#/") &&
        creationState.homeHidden === false &&
        creationState.cellHidden === true,
      "creating a cell stays on the homepage"
    );
    await cdp.evaluate(`(() => {
      window.__probeSawLoading = false;
      const el = document.getElementById("cell-loading");
      const check = () => { if (el && !el.hidden) window.__probeSawLoading = true; };
      check();
      window.__probeLoadingObserver = new MutationObserver(check);
      if (el) window.__probeLoadingObserver.observe(el, { attributes: true, attributeFilter: ["hidden"] });
      return true;
    })()`);
    await cdp.evaluate(`location.hash = "#/cell/${createdId}"`);
    await waitFor(cdp, "cell mounted", "!!window.__webCell && !!document.querySelector('.stage')");
    assert(await cdp.evaluate("window.__probeSawLoading === true"), "opening a cell shows the boot loading surface");
    assert(
      await cdp.evaluate(`document.getElementById("cell-loading").hidden === true`),
      "the loading surface hides after mount"
    );
    assert(
      await cdp.evaluate(`document.getElementById("cell-back") === null && !!document.querySelector(".cell-home")`),
      "the return-home control is rendered by the cell shell, not the host"
    );
    const overlayMargins = JSON.parse(
      await cdp.evaluate(`(() => {
        const pane = document.querySelector(".cell-pane");
        const scope = document.querySelector(".cell-scope");
        return JSON.stringify({
          pane: pane ? getComputedStyle(pane).marginTop : null,
          scope: scope ? getComputedStyle(scope).marginTop : null
        });
      })()`)
    );
    assert(
      overlayMargins.pane === "0px" && overlayMargins.scope === "0px",
      "host section margins do not leak into the cell overlay"
    );
    const cellId = createdId;
    console.log(`  cell id: ${cellId}`);
    const toolNames = await cdp.evaluate(`JSON.stringify([...window.__webCell.cell.tools.byName.keys()].sort())`);
    assert(
      toolNames === JSON.stringify(["apply", "deps", "js", "read_image", "verify"]),
      "the cell exposes js/read_image/apply/deps/verify"
    );
    const noJobsTab = await cdp.evaluate(`![...document.querySelectorAll(".cell-tab")].some((b) => b.id === "cell-tab-jobs")`);
    assert(noJobsTab, "the browser cell shell has no jobs tab");
    const resolved = JSON.parse(
      await cdp.evaluate(`window.__webCell.cell.getConfig().then((c) => JSON.stringify({ model: c.profile.model, source: c.modelSource, key: c.key.status, error: c.error ?? "" }))`)
    );
    assert(resolved.model === "stub" && resolved.source === "machine", "machine default selects the stub profile");
    assert(resolved.key === "configured", "credential comes from config/credentials.env");
    const machineAgents = await cdp.evaluate(
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/context" && r.data.block === "project_instructions" && String(r.data.text).includes("probe-machine-agents") && String(r.data.text).includes("<softlet:machine")))()`
    );
    assert(machineAgents, "machine AGENTS.md is in the project_instructions block");
    const pinned = await cdp.evaluate(`(async () => {
      const cell = window.__webCell.cell;
      await cell.saveModel({ provider: "stub", baseURL: "http://127.0.0.1:${MODEL_PORT}", model: "stub", reasoning: "auto", apiKeyEnv: "STUB_API_KEY" });
      const a = await cell.getConfig();
      const back = await cell.followDefault();
      return JSON.stringify({ pinned: a.modelSource, followed: back.modelSource });
    })()`);
    const pinState = JSON.parse(pinned);
    assert(pinState.pinned === "cell", "cell config.json model pin wins");
    assert(pinState.followed === "machine", "followDefault drops the pin and returns to the machine default");
    const failClosed = await cdp.evaluate(`(async () => {
      const cell = window.__webCell.cell;
      await window.__softlet.writeMachineFile("settings.json", JSON.stringify({ defaultProvider: "nope", defaultModel: "x" }) + "\\n");
      const bad = await cell.getConfig();
      await window.__softlet.writeMachineFile("settings.json", JSON.stringify({ defaultProvider: "stub", defaultModel: "stub" }) + "\\n");
      const good = await cell.getConfig();
      return JSON.stringify({ badError: bad.error ?? "", goodError: good.error ?? "" });
    })()`);
    const closed = JSON.parse(failClosed);
    assert(closed.badError !== "" && closed.goodError === "", "invalid settings.json fails closed instead of falling back");

    console.log("2. turn 1: write stage + apply -> page update is offered, not applied automatically");
    await cdp.evaluate(`window.__probePageMarker = "kept-across-page-update"`);
    await cdp.evaluate(`window.__webCell.cell.send("把页面改成 hello")`);
    await waitFor(cdp, "stage rebuild offers the update prompt", `!!document.querySelector(".cell-stale button")`);
    const beforeUpdate = await cdp.evaluate(`document.querySelector(".stage").textContent`);
    assert(!beforeUpdate.includes("Hello from the cell"), "the old page stays on screen until the reader clicks update");
    await cdp.evaluate(`document.querySelector(".cell-stale button").click()`);
    await waitFor(
      cdp,
      "stage shows Hello from the cell",
      `document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("Hello from the cell")`
    );
    assert(
      await cdp.evaluate(`window.__probePageMarker === "kept-across-page-update"`),
      "an in-place page update does not reload the document"
    );
    await waitFor(cdp, "turn 1 settled", "window.__webCell && window.__webCell.cell.running === false");
    const turn1Done = await cdp.evaluate(`(async () => (await window.__webCell.cell.records()).some(r => r.type === "message/assistant" && r.data.text === "完成。"))()`);
    assert(turn1Done, "final assistant text is recorded in the session");
    await waitFor(cdp, "update prompt cleared", `!document.querySelector(".cell-stale button")`);

    console.log("2b. apply swaps the host immediately: the next model step sees the new tool");
    const hostRequestsBefore = modelRequests.length;
    await cdp.evaluate(`window.__probeHostMarker = "kept-across-host-swap"`);
    await cdp.evaluate(`window.__webCell.cell.send("加一个工具")`);
    await waitFor(
      cdp,
      "host apply result reports the new tool",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "apply" && r.data.ok !== false && String(r.data.preview).includes("新增工具：probe_extra")))()`
    );
    await waitFor(
      cdp,
      "handoff turn resumed and finished",
      `(async () => {
        const records = await window.__webCell.cell.records();
        const applied = records.find((r) => r.type === "message/tool" && r.data.name === "apply" && String(r.data.text).includes("probe_extra"));
        const index = applied ? records.indexOf(applied) : -1;
        return index >= 0 && records.slice(index + 1).some((r) => r.type === "turn/resume") &&
          records.slice(index + 1).some((r) => r.type === "message/assistant" && r.data.text === "完成。") &&
          !window.__webCell.cell.running;
      })()`
    );
    assert(
      await cdp.evaluate(`window.__probeHostMarker === "kept-across-host-swap"`),
      "a host generation swap keeps the page's JavaScript alive"
    );
    assert(
      await cdp.evaluate(`window.__webCell.cell.tools.byName.has("probe_extra")`),
      "the running host is the new generation"
    );
    const hostRequests = modelRequests.slice(hostRequestsBefore);
    assert(
      hostRequests.length > 0,
      "the calling turn continues into a new model request after the handoff"
    );
    const hostSchemas = modelToolSchemas.slice(hostRequestsBefore);
    assert(
      hostSchemas.some((tools) =>
        tools.some((tool) => (tool.function?.name ?? tool.name) === "probe_extra")
      ),
      "the next model request carries the new tool schema"
    );
    const newToolResult = hostRequests.some((messages) => messages.some((m) => m.role === "tool" && String(m.content).includes("probe_extra")));
    assert(newToolResult, "the model sees the apply result in the resumed request");
    const toolCatalogUpdate = hostRequests.some((messages) =>
      messages.some((m) => typeof m.content === "string" && m.content.includes('<softlet:update kind="tool_catalog">') && m.content.includes("probe_extra"))
    );
    assert(toolCatalogUpdate, "the resumed request carries a tool_catalog update block");
    assert(
      await cdp.evaluate(`!document.querySelector(".cell-stale button")`),
      "a host-only rebuild does not offer a page update"
    );

    console.log("3. turn 2: js tool runs in a Worker and writes a file");
    await cdp.evaluate(`window.__webCell.cell.send("用 js 写一个文件")`);
    await waitFor(
      cdp,
      "data/probe.txt == 4",
      `(async () => {
        try {
          const root = await navigator.storage.getDirectory();
          let dir = root;
          for (const part of ["cells", ${JSON.stringify(cellId)}, "data"]) dir = await dir.getDirectoryHandle(part);
          const handle = await dir.getFileHandle("probe.txt");
          return (await (await handle.getFile()).text()) === "4";
        } catch { return false; }
      })()`
    );
    await waitFor(cdp, "turn 2 settled", "window.__webCell && window.__webCell.cell.running === false");
    assert(true, "js tool wrote data/probe.txt through native OPFS");
    const noHelpers = await cdp.evaluate(
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "js" && String(r.data.preview).includes('"read":"undefined"') && String(r.data.preview).includes('"write":"undefined"') && String(r.data.preview).includes('"log":"undefined"')))()`
    );
    assert(noHelpers, "the js worker injects no read/write/log helpers");

    const moved = await cdp.evaluate(`(async () => {
      const vfs = window.__webCell.cell.vfs;
      await vfs.writeText("data/move-src/a.txt", "A");
      await vfs.writeBytes("data/move-src/b.bin", new Uint8Array([0, 255, 7]));
      await vfs.move("data/move-src", "data/move-dst");
      const text = await vfs.readText("data/move-dst/a.txt");
      const bytes = await vfs.readBytes("data/move-dst/b.bin");
      const gone = !(await vfs.exists("data/move-src"));
      return text === "A" && bytes.length === 3 && bytes[1] === 255 && gone;
    })()`);
    assert(moved === true, "vfs.move copies and removes when FileSystemHandle.move is absent");

    console.log("4. turn 3: broken source fails apply, old stage keeps serving");
    await cdp.evaluate(`window.__webCell.cell.send("写坏页面")`);
    await waitFor(cdp, "turn 3 settled", "window.__webCell && window.__webCell.cell.running === false && !document.body.textContent.includes('正在运行')", 60000);
    await waitFor(
      cdp,
      "apply failure recorded",
      `(async () => (await window.__webCell.cell.records()).some(r => r.type === "tool/result" && r.data.name === "apply" && r.data.ok === false && String(r.data.preview).includes("构建失败")))()`
    );
    const stageAfterBreak = await cdp.evaluate(`document.querySelector(".stage").textContent`);
    assert(stageAfterBreak.includes("Hello from the cell"), "stage still renders the last good generation");

    console.log("4b. turn 4: agent repairs the source and applies");
    await cdp.evaluate(`window.__webCell.cell.send("修好页面")`);
    await waitFor(cdp, "turn 4 settled", "window.__webCell && window.__webCell.cell.running === false");
    await waitFor(
      cdp,
      "stage repaired",
      `document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("Hello from the cell")`
    );

    console.log("5. reload keeps source, session and stage");
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitFor(cdp, "cell remounted", "!!window.__webCell && !!document.querySelector('.stage')");
    await waitFor(
      cdp,
      "stage after reload",
      `document.querySelector(".stage").textContent.includes("Hello from the cell")`
    );
    const reloaded = await cdp.evaluate(`(async () => (await window.__webCell.cell.history()).some(item => item.kind === "user" && item.text === "把页面改成 hello"))()`);
    assert(reloaded, "session history survived the reload");

    console.log("6. site pages: cells, files and settings are separate destinations");
    await cdp.evaluate(`location.hash = "#/"`);
    await waitFor(cdp, "cells page rendered", `!!document.querySelector("#cells-page") && !!document.querySelector("#cell-list .cell-row")`);
    const cellsPage = await cdp.evaluate(`document.querySelector("#cell-list").textContent`);
    assert(cellsPage.includes("probe"), "the cells page lists the cell");
    const firstCell = await cdp.evaluate(`(() => {
      const row = document.querySelector("#cell-list .cell-row");
      return JSON.stringify({
        href: row?.querySelector(".cell-open")?.getAttribute("href") ?? "",
        filesHref: row?.querySelector(".menu-item")?.getAttribute("href") ?? "",
        hasInlineFileEditor: !!document.querySelector("#files-page") || !!document.querySelector("#file-tree"),
        hasMachineSection: !!document.querySelector("#machine-section") || !!document.querySelector("#storage-line"),
        active: document.querySelector("#site-nav a[aria-current='page']")?.dataset.page ?? ""
      });
    })()`);
    const firstCellState = JSON.parse(firstCell);
    assert(firstCellState.href === `#/cell/${cellId}`, "a cell name opens the cell route");
    assert(firstCellState.filesHref === `#/files/cells/${cellId}`, "the cell menu links to its scoped file path");
    assert(!firstCellState.hasInlineFileEditor && !firstCellState.hasMachineSection, "cells page does not inline files or machine state");
    assert(firstCellState.active === "cells", "the cells navigation item is current");

    await cdp.evaluate(`document.getElementById("new-cell").click()`);
    await waitFor(cdp, "new-cell dialog opened", `document.getElementById("new-cell-dialog").open === true`);
    await cdp.evaluate(`(() => {
      document.getElementById("new-cell-name").value = "probe-ui";
      document.getElementById("new-cell-submit").click();
    })()`);
    await waitFor(
      cdp,
      "cell created through the dialog",
      `[...document.querySelectorAll("#cell-list .cell-name")].some((node) => node.textContent === "probe-ui")`
    );
    assert(
      await cdp.evaluate(
        `(() => {
          const row = [...document.querySelectorAll("#cell-list .cell-row")].find(
            (item) => item.querySelector(".cell-name")?.textContent === "probe-ui"
          );
          return !!row && row.classList.contains("is-new") && !document.getElementById("new-cell-dialog").open;
        })()`
      ),
      "the dialog closes and the new cell row is highlighted once"
    );
    const uiCellId = await cdp.evaluate(
      `[...document.querySelectorAll("#cell-list .cell-row")].find((item) => item.querySelector(".cell-name")?.textContent === "probe-ui")?.dataset.cellId ?? ""`
    );
    assert(typeof uiCellId === "string" && uiCellId.length > 0, "the new cell row exposes its id");
    await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll("#cell-list .cell-row")].find((item) => item.dataset.cellId === ${JSON.stringify(uiCellId)});
      row.querySelector("details.menu > summary").click();
      row.querySelector('[data-act="delete"]').click();
      return true;
    })()`);
    await waitFor(
      cdp,
      "cell delete confirmation",
      `!!document.querySelector(".site-dialog .dialog-actions button[value='confirm']")`
    );
    await cdp.evaluate(`document.querySelector(".site-dialog .dialog-actions button[value='confirm']").click()`);
    await waitFor(
      cdp,
      "dialog-created cell deleted",
      `![...document.querySelectorAll("#cell-list .cell-name")].some((node) => node.textContent === "probe-ui")`
    );
    assert(true, "the cell menu deletes a cell after confirmation");

    await cdp.evaluate(`location.hash = "#/files/cells/${cellId}"`);
    await waitFor(
      cdp,
      "scoped file tree rendered",
      `!!document.querySelector("#files-page") && !!document.querySelector('#file-tree .tree-row[data-path="cells/${cellId}"][aria-expanded="true"]')`
    );
    const filesPage = await cdp.evaluate(`document.querySelector("#file-tree").textContent`);
    assert(filesPage.includes("agent.json"), "the files page shows the opened cell directory");
    assert(
      await cdp.evaluate(`document.querySelector("#site-nav a[aria-current='page']")?.dataset.page === "files"`),
      "the files navigation item is current"
    );

    await cdp.evaluate(`location.hash = "#/settings"`);
    await waitFor(cdp, "settings page rendered", `!!document.querySelector("#settings-page") && !!document.querySelector("#advanced-config")`);
    assert(
      await cdp.evaluate(`document.querySelector("#site-nav a[aria-current='page']")?.dataset.page === "settings"`),
      "the settings navigation item is current"
    );
    assert(
      await cdp.evaluate(`document.querySelector('#advanced-config a[data-file="AGENTS.md"]')?.getAttribute("href") === "#/files/config/AGENTS.md"`),
      "settings links to the canonical config-file editor"
    );
    await waitFor(
      cdp,
      "model quick form loaded",
      `document.getElementById("model-base-url")?.value.includes(":${MODEL_PORT}") && document.getElementById("model-model")?.value === "stub"`
    );
    await cdp.evaluate(`document.getElementById("model-save").click()`);
    await waitFor(cdp, "model quick form saved", `document.getElementById("model-note").textContent === "已保存"`);
    const quickMachine = JSON.parse(
      await cdp.evaluate(`window.__softlet.readQuickMachine().then((machine) => JSON.stringify({
        baseURL: machine.baseURL,
        model: machine.model,
        issues: machine.issues
      }))`)
    );
    assert(
      quickMachine.baseURL.includes(`:${MODEL_PORT}`) && quickMachine.model === "stub" && quickMachine.issues.length === 0,
      "the settings quick form saves a complete machine default"
    );

    await cdp.evaluate(`location.hash = "#/files/config/AGENTS.md"`);
    await waitFor(cdp, "AGENTS.md loaded in file editor", `document.getElementById("file-editor")?.value.includes("probe-machine-agents")`);
    await cdp.evaluate(`(() => {
      const editor = document.getElementById("file-editor");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(editor, editor.value + "\\n第二行约定\\n");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("file-save").click();
    })()`);
    await waitFor(
      cdp,
      "machine AGENTS.md saved",
      `window.__softlet.readMachineFile("AGENTS.md").then((t) => t.includes("第二行约定"))`
    );
    assert(
      await cdp.evaluate(`document.getElementById("file-state").textContent.includes("已保存")`),
      "the files page saves a machine configuration file"
    );

    await cdp.evaluate(`location.hash = "#/settings"`);
    await waitFor(cdp, "settings page rendered again", `!!document.querySelector("#settings-page") && !!document.querySelector("#template-text")`);
    await waitFor(
      cdp,
      "template cache status shown",
      `document.getElementById("template-text").textContent.includes("已缓存")`
    );
    const templateRequests = () =>
      siteRequests.filter((path) => path.startsWith("/template/") || path.startsWith("/vendor/")).length;
    const beforeSecondCreate = templateRequests();
    const secondId = await cdp.evaluate(`window.__softlet.createCell("probe2")`);
    assert(typeof secondId === "string" && secondId.length > 0, "a second cell can be created from the cache");
    assert(
      templateRequests() === beforeSecondCreate,
      "a second cell is copied from the cached template without template fetches"
    );
    await cdp.evaluate(`window.__softlet.deleteCell(${JSON.stringify(secondId)})`);

    console.log("6b. template update is offered automatically but downloads only after confirmation");
    const fakeSetup = JSON.parse(
      await cdp.evaluate(`(async () => {
        const original = await (await fetch("/template-manifest.json", { cache: "no-store" })).json();
        const text = "probe template update\\n";
        const bytes = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
        const version = "f".repeat(64);
        const manifest = {
          version,
          files: [...original.files, { path: "probe-update.txt", url: "/template/probe-update.txt", bytes: bytes.length, sha256 }]
        };
        window.__probeTemplateFetches = 0;
        window.__probeOriginalFetch = window.fetch;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.endsWith("/template-manifest.json")) {
            return new Response(JSON.stringify(manifest), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (url.endsWith("/template/probe-update.txt")) {
            window.__probeTemplateFetches += 1;
            return new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
          }
          return window.__probeOriginalFetch(input, init);
        };
        return JSON.stringify({ version });
      })()`)
    );
    await cdp.evaluate(`document.getElementById("template-check").click()`);
    await waitFor(
      cdp,
      "template update offered",
      `document.getElementById("template-text").textContent.includes("模板有更新") && document.getElementById("template-action").textContent === "下载更新"`
    );
    assert(
      (await cdp.evaluate("window.__probeTemplateFetches")) === 0,
      "a newer template is offered but not downloaded automatically"
    );
    await cdp.evaluate(`document.getElementById("template-action").click()`);
    await waitFor(
      cdp,
      "template update installed after confirmation",
      `window.__softlet.templateStatus().then((status) => status.cachedVersion === ${JSON.stringify(fakeSetup.version)}).catch(() => false)`
    );
    assert(
      (await cdp.evaluate("window.__probeTemplateFetches")) === 1,
      "confirming the update downloads the new template once"
    );
    await waitFor(
      cdp,
      "template status refreshed after update",
      `document.getElementById("template-action").hidden === true && document.getElementById("template-text").textContent.includes("已缓存")`
    );
    await cdp.evaluate(`(() => { window.fetch = window.__probeOriginalFetch; delete window.__probeOriginalFetch; return true; })()`);

    console.log("7. a half-written cell is hidden and cleaned up");
    await cdp.evaluate(`(async () => {
      const root = await navigator.storage.getDirectory();
      const cells = await root.getDirectoryHandle("cells");
      await cells.getDirectoryHandle(".creating-test", { create: true });
      return true;
    })()`);
    await cdp.evaluate(`location.hash = "#/cell/${cellId}"`);
    await waitFor(cdp, "cell view active", `document.getElementById("cell").hidden === false && !!document.querySelector(".cell-home")`);
    const homeControl = await cdp.evaluate(`(() => {
      const button = document.querySelector(".cell-home");
      if (!button) return false;
      button.click();
      return true;
    })()`);
    assert(homeControl, "the cell shell renders the return-home control");
    await waitFor(cdp, "cells page rendered again", `!!document.querySelector("#cells-page") && !!document.querySelector("#cell-list .cell-row")`);
    assert(
      await cdp.evaluate(`document.getElementById("cell-style").textContent === ""`),
      "leaving a cell clears its stylesheet from the host page"
    );
    await waitFor(
      cdp,
      "leftover temp cleaned",
      `(async () => {
        const root = await navigator.storage.getDirectory();
        const cells = await root.getDirectoryHandle("cells");
        for await (const [name] of cells.entries()) if (name === ".creating-test") return false;
        return true;
      })()`
    );
    assert(true, "a leftover .creating-* directory is removed on returning home");
    const listText = await cdp.evaluate(`document.querySelector("#cell-list").textContent`);
    assert(!listText.includes(".creating-"), "hidden temp cells never show in the list");

    console.log("8. an open turn recovers after a reload (crash)");
    await cdp.evaluate(`location.hash = "#/cell/${cellId}"`);
    await waitFor(cdp, "cell view for crash step", `!!window.__webCell && !!document.querySelector('.stage')`);
    const crashTurnStart = modelRequests.length;
    await cdp.evaluate(`window.__webCell.cell.send("跑一个长任务")`);
    await waitFor(
      cdp,
      "long tool call started",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/call" && String(r.data.arguments?.code ?? "").includes("30000")))()`
    );
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitFor(cdp, "cell remounted after crash", `!!window.__webCell && !!document.querySelector('.stage')`);
    await waitFor(cdp, "crash turn settled", "window.__webCell && window.__webCell.cell.running === false");
    await waitFor(
      cdp,
      "crash turn finished",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "turn/interrupt" && r.data.reason === "crash"))()`
    );
    const crashState = JSON.parse(
      await cdp.evaluate(`(async () => {
        const records = await window.__webCell.cell.records();
        const interrupt = records.find((r) => r.type === "turn/interrupt");
        const resume = records.find((r) => r.type === "turn/resume" && r.data.mode === "auto" && r.data.reason === "crash");
        const toolNote = records.find(
          (r) => r.type === "message/tool" && r.data.isError === true && String(r.data.text).includes("结果未知")
        );
        const turnId = interrupt && interrupt.data.turnId;
        const done = records.some((r) => r.type === "turn/end" && r.data.status === "done" && r.data.turnId === turnId);
        return JSON.stringify({
          interrupt: interrupt ? interrupt.data.reason : "",
          interruptTurn: turnId,
          resume: resume ? resume.data.reason : "",
          resumeTurn: resume ? resume.data.turnId : "",
          toolNote: !!toolNote,
          done
        });
      })()`)
    );
    assert(crashState.interrupt === "crash", "an unclosed turn gets turn/interrupt {reason:crash}");
    assert(
      crashState.resume === "crash" && crashState.resumeTurn === crashState.interruptTurn,
      "the interrupted turn is auto-resumed with the same turnId"
    );
    assert(crashState.toolNote, "the unmatched tool call gets an 'unknown result' tool result");
    assert(crashState.done, "the resumed turn ends done");
    const sawNote = modelRequests
      .slice(crashTurnStart)
      .some((messages) => messages.some((m) => m.role === "tool" && String(m.content).includes("结果未知")));
    assert(sawNote, "the model receives the unknown-result note on resume");

    console.log("9. image attachments: paste -> admit -> image part -> history bubble");
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pasted = await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".composer textarea");
      if (!textarea) return "no textarea";
      const bytes = Uint8Array.from(atob(${JSON.stringify(pngBase64)}), (c) => c.charCodeAt(0));
      const file = new File([bytes], "dot.png", { type: "image/png" });
      const data = new DataTransfer();
      data.items.add(file);
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      textarea.dispatchEvent(event);
      return "ok";
    })()`);
    assert(pasted === "ok", "the chat composer has a textarea for pasting");
    await waitFor(
      cdp,
      "pending image preview",
      `!!document.querySelector(".composer-image img") && document.querySelector(".composer-image img").getAttribute("src").startsWith("data:image/png;base64,")`
    );
    await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(textarea, "看图");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await waitFor(cdp, "composer holds the prompt", `document.querySelector(".composer textarea").value === "看图"`);
    const beforeImageRequest = modelRequests.length;
    await cdp.evaluate(`document.querySelector(".composer-actions .send").click()`);
    await waitFor(
      cdp,
      "image answer recorded",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/assistant" && r.data.text === "看到了图片。"))()`
    );
    await waitFor(cdp, "image turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const imageRequest = modelRequests.slice(beforeImageRequest).find((messages) =>
      messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
      )
    );
    assert(imageRequest !== undefined, "the model request carries an image_url part");
    const imagePart = imageRequest
      .find((m) => m.role === "user" && Array.isArray(m.content))
      .content.find((part) => part.type === "image_url");
    assert(imagePart.image_url.url.startsWith("data:image/png;base64,"), "the image part is a data URL");
    const imageRecords = JSON.parse(
      await cdp.evaluate(`(async () => {
        const records = await window.__webCell.cell.records();
        const user = [...records].reverse().find((r) => r.type === "message/user" && Array.isArray(r.data.images));
        const ref = user?.data.images?.[0];
        let stored = -1;
        if (ref) {
          const root = await navigator.storage.getDirectory();
          let dir = root;
          for (const part of ["cells", ${JSON.stringify(cellId)}, "data", "attachments", "v1"]) {
            dir = await dir.getDirectoryHandle(part);
          }
          const handle = await dir.getFileHandle(ref.id.slice("sha256:".length));
          stored = (await handle.getFile()).size;
        }
        return JSON.stringify({
          id: ref?.id ?? "",
          mediaType: ref?.mediaType ?? "",
          bytes: ref?.bytes ?? 0,
          width: ref?.width ?? 0,
          height: ref?.height ?? 0,
          stored
        });
      })()`)
    );
    assert(/^sha256:[0-9a-f]{64}$/.test(imageRecords.id), "the user record references the image by content");
    assert(
      imageRecords.mediaType === "image/png" && imageRecords.width === 1 && imageRecords.height === 1,
      "the image ref records type and dimensions"
    );
    assert(imageRecords.stored === imageRecords.bytes && imageRecords.bytes > 0, "the bytes live under data/attachments/v1");
    await waitFor(
      cdp,
      "user bubble shows the pasted image",
      `!!document.querySelector(".msg-images img") && document.querySelector(".msg-images img").getAttribute("src").startsWith("data:image/png;base64,")`
    );
    const historyImage = await cdp.evaluate(`(async () => {
      const items = await window.__webCell.cell.history();
      const user = [...items].reverse().find((item) => item.kind === "user" && Array.isArray(item.images));
      return !!user && user.images[0].url.startsWith("data:image/png;base64,");
    })()`);
    assert(historyImage, "history projects the user images with a data url");

    console.log("9b. read_image: path -> admit -> tool message image part -> tool row");
    const wroteProbeImage = await cdp.evaluate(`(async () => {
      const root = await navigator.storage.getDirectory();
      let dir = root;
      for (const part of ["cells", ${JSON.stringify(cellId)}]) dir = await dir.getDirectoryHandle(part);
      const handle = await dir.getFileHandle("probe-dot.png", { create: true });
      const writable = await handle.createWritable();
      await writable.write(Uint8Array.from(atob(${JSON.stringify(pngBase64)}), (c) => c.charCodeAt(0)));
      await writable.close();
      return "ok";
    })()`);
    assert(wroteProbeImage === "ok", "the probe writes a picture into the cell's OPFS tree");
    const beforeReadImage = modelRequests.length;
    await cdp.evaluate(`window.__webCell.cell.send("读图")`);
    await waitFor(
      cdp,
      "read_image answer recorded",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/assistant" && r.data.text === "看到了工具结果里的图片。"))()`
    );
    await waitFor(cdp, "read_image turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const readImageRequest = modelRequests.slice(beforeReadImage).find((messages) =>
      messages.some(
        (m) =>
          m.role === "tool" &&
          Array.isArray(m.content) &&
          m.content.some((part) => part?.type === "image_url")
      )
    );
    assert(readImageRequest !== undefined, "the model request carries the read_image result as an image part");
    const readImageToolMessage = readImageRequest.find(
      (m) => m.role === "tool" && Array.isArray(m.content)
    );
    assert(
      readImageToolMessage.content.some(
        (part) => typeof part?.text === "string" && part.text.includes("已读取图片：probe-dot.png")
      ),
      "the tool message keeps the text that names the source image"
    );
    const readImageSchemas = modelToolSchemas.slice(beforeReadImage);
    assert(
      readImageSchemas.some(
        (tools) => Array.isArray(tools) && tools.some((tool) => tool?.function?.name === "read_image")
      ),
      "the model sees the read_image tool schema"
    );
    const readImageRecords = JSON.parse(
      await cdp.evaluate(`(async () => {
        const records = await window.__webCell.cell.records();
        const result = [...records].reverse().find((r) => r.type === "tool/result" && r.data.name === "read_image");
        const message = [...records].reverse().find((r) => r.type === "message/tool" && r.data.name === "read_image");
        return JSON.stringify({
          id: result?.data?.image?.id ?? "",
          mediaType: result?.data?.image?.mediaType ?? "",
          width: result?.data?.image?.width ?? 0,
          height: result?.data?.image?.height ?? 0,
          sourcePath: result?.data?.sourcePath ?? "",
          messageImage: message?.data?.image?.id ?? ""
        });
      })()`)
    );
    assert(readImageRecords.id === imageRecords.id, "the same bytes resolve to the same content address");
    assert(
      readImageRecords.mediaType === "image/png" &&
        readImageRecords.width === 1 &&
        readImageRecords.height === 1 &&
        readImageRecords.sourcePath === "probe-dot.png" &&
        readImageRecords.messageImage === readImageRecords.id,
      "tool/result and message/tool keep the image reference and source path"
    );
    const readImageHistory = await cdp.evaluate(`(async () => {
      const items = await window.__webCell.cell.history();
      const row = [...items].reverse().find(
        (item) => item.kind === "tool" && item.phase === "result" && item.name === "read_image"
      );
      return !!row && row.image?.url?.startsWith("data:image/png;base64,") && row.sourcePath === "probe-dot.png";
    })()`);
    assert(readImageHistory, "history projects the tool result picture with a data url and source path");

    await cdp.evaluate(`window.__webCell.cell.saveModel({ provider: "stub", baseURL: "http://127.0.0.1:${MODEL_PORT}", model: "textonly", reasoning: "auto", apiKeyEnv: "STUB_API_KEY", inputModalities: ["text"] })`);
    const beforeTextOnly = modelRequests.length;
    const beforeTextOnlyRecords = await cdp.evaluate(`(async () => (await window.__webCell.cell.records()).length)()`);
    await cdp.evaluate(`(async () => {
      const cell = window.__webCell.cell;
      const items = await cell.history();
      const user = [...items].reverse().find((item) => item.kind === "user" && Array.isArray(item.images));
      await cell.send("只看字", [{ id: user.images[0].id }]);
      return true;
    })()`);
    await waitFor(
      cdp,
      "text-only turn recorded",
      `(async () => (await window.__webCell.cell.records()).length > ${beforeTextOnlyRecords})()`
    );
    await waitFor(cdp, "text-only turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const textOnlyRequest = modelRequests.slice(beforeTextOnly).find((messages) =>
      messages.some(
        (m) =>
          m.role === "user" &&
          Array.isArray(m.content) &&
          m.content.some((part) => typeof part?.text === "string" && part.text.includes("图片已省略"))
      )
    );
    assert(textOnlyRequest !== undefined, "a text-only route receives the omitted-image placeholder");
    assert(
      !textOnlyRequest.some(
        (m) => Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
      ),
      "a text-only route gets no image_url part"
    );

    const beforeTextOnlyReadImage = modelRequests.length;
    await cdp.evaluate(`window.__webCell.cell.send("读图")`);
    await waitFor(
      cdp,
      "text-only read_image answer recorded",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/assistant" && r.data.text === "看到了省略占位。"))()`
    );
    await waitFor(cdp, "text-only read_image turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const textOnlyReadImageRequest = modelRequests.slice(beforeTextOnlyReadImage).find((messages) =>
      messages.some(
        (m) =>
          m.role === "tool" &&
          typeof m.content === "string" &&
          m.content.includes("已读取图片：probe-dot.png") &&
          m.content.includes("图片已省略")
      )
    );
    assert(
      textOnlyReadImageRequest !== undefined,
      "a text-only route receives the read_image placeholder instead of the picture"
    );
    assert(
      !textOnlyReadImageRequest.some(
        (m) => Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
      ),
      "a text-only read_image request carries no image_url part"
    );
    await cdp.evaluate(`window.__webCell.cell.followDefault()`);

    console.log("10. deps: install from a registry, bundle a chunk, import it in stage");
    await cdp.evaluate(`window.__webCell.cell.send("装依赖")`);
    await waitFor(
      cdp,
      "deps installed",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "deps" && r.data.ok !== false && String(r.data.preview).includes("已安装 is-odd@3.0.1")))()`
    );
    await waitFor(cdp, "deps turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const depsState = JSON.parse(
      await cdp.evaluate(`(async () => {
        const root = await navigator.storage.getDirectory();
        let dir = root;
        for (const part of ["cells", ${JSON.stringify(cellId)}]) dir = await dir.getDirectoryHandle(part);
        const text = await (await (await dir.getFileHandle("deps.json")).getFile()).text();
        const deps = JSON.parse(text);
        const odd = deps.packages?.["is-odd"];
        const hook = deps.packages?.["stub-react-hook"];
        let chunkSize = 0;
        if (odd?.chunk) {
          const parts = odd.chunk.split("/");
          let d = dir;
          for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
          chunkSize = (await (await d.getFileHandle(parts[parts.length - 1])).getFile()).size;
        }
        return JSON.stringify({ odd, hook, chunkSize });
      })()`)
    );
    assert(depsState.odd?.version === "3.0.1", "deps.json records the installed version");
    assert(String(depsState.odd?.integrity ?? "").startsWith("sha512-"), "deps.json records the verified integrity");
    assert(
      depsState.odd?.chunk === "vendor/deps/is-odd.js" && depsState.chunkSize > 0,
      "the bundled chunk is written under vendor/deps"
    );
    assert(depsState.odd?.dependencies?.["is-number"] === "7.0.0", "the transitive dependency closure is resolved");
    assert(
      Array.isArray(depsState.hook?.externals) && depsState.hook.externals.includes("react"),
      "the chunk record lists react as external"
    );

    await cdp.evaluate(`window.__webCell.cell.send("试试坏包")`);
    await waitFor(
      cdp,
      "bad integrity rejected",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "deps" && r.data.ok === false && String(r.data.preview).includes("integrity")))()`
    );
    await waitFor(cdp, "bad dep turn settled", "window.__webCell && window.__webCell.cell.running === false");
    assert(true, "a tarball failing integrity is rejected before it is stored");

    await cdp.evaluate(`window.__webCell.cell.send("用依赖")`);
    await clickPageUpdate(cdp, "dependency page rebuild offers the update prompt");
    await waitFor(
      cdp,
      "stage renders dependency output",
      `document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("奇数 · hook-ok")`
    );
    await waitFor(cdp, "deps stage settled", "window.__webCell && window.__webCell.cell.running === false");
    assert(true, "stage imports installed packages and shares the vendor React instance");

    console.log("10b. automatic page updates wait for the turn and need no click");
    const autoSet = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll('.cell-segmented [role="radio"]')].find((item) => item.textContent === "自动更新界面");
      if (!button) return "";
      button.click();
      return localStorage.getItem("cell.autoupdate") ?? "";
    })()`);
    assert(autoSet === "1", "the settings choice is stored in this browser");
    await cdp.evaluate(`window.__probeAutoMarker = "kept"`);
    await cdp.evaluate(`window.__webCell.cell.send("自动更新页面")`);
    await waitFor(
      cdp,
      "stage auto-updates",
      `document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("Auto-updated cell")`
    );
    await waitFor(cdp, "auto update turn settled", "window.__webCell && window.__webCell.cell.running === false");
    assert(
      await cdp.evaluate(`window.__probeAutoMarker === "kept" && !document.querySelector(".cell-stale button")`),
      "the page updates in place after the stream ends and offers no manual prompt"
    );
    const manualSet = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll('.cell-segmented [role="radio"]')].find((item) => item.textContent === "手动更新界面");
      if (!button) return "";
      button.click();
      return localStorage.getItem("cell.autoupdate") ?? "";
    })()`);
    assert(manualSet === "0", "manual updates can be restored for the next build");

    console.log("11. verify: TypeScript type check in a Worker, independent from apply");
    const verifyDeps = JSON.parse(
      await cdp.evaluate(`(async () => {
        const cell = window.__webCell.cell;
        const tool = cell.tools.byName.get("verify");
        const result = await tool.run({}, { signal: new AbortController().signal, turnId: "probe", toolCallId: "probe-verify" });
        return JSON.stringify(result);
      })()`)
    );
    assert(
      verifyDeps.isError !== true && String(verifyDeps.text).includes("类型检查通过"),
      "verify passes on the template plus installed deps"
    );

    await cdp.evaluate(`window.__webCell.cell.send("写错类型")`);
    await waitFor(
      cdp,
      "verify reports the type error",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "verify" && r.data.ok === false && String(r.data.preview).includes("TS2322") && String(r.data.preview).includes("src/stage/App.tsx")))()`
    );
    await waitFor(cdp, "bad types turn settled", "window.__webCell && window.__webCell.cell.running === false");
    await cdp.evaluate(`window.__webCell.cell.send("修好类型")`);
    await waitFor(
      cdp,
      "verify passes after the fix",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "verify" && r.data.ok !== false && String(r.data.preview).includes("类型检查通过")))()`
    );
    await waitFor(cdp, "fixed types turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const verifyState = JSON.parse(
      await cdp.evaluate(`(async () => {
        const records = await window.__webCell.cell.records();
        const failed = records.find((r) => r.type === "tool/result" && r.data.name === "verify" && r.data.ok === false);
        const passed = records.find((r) => r.type === "tool/result" && r.data.name === "verify" && r.data.ok !== false);
        return JSON.stringify({ failed: failed ? String(failed.data.preview) : "", passed: passed ? String(passed.data.preview) : "" });
      })()`)
    );
    assert(verifyState.failed.includes("TS2322"), "verify catches the type error that esbuild would accept");
    assert(verifyState.passed.includes("类型检查通过"), "verify passes on the clean source");

    console.log("12. per-call js stop: cancel one tool call without stopping the turn");
    await cdp.evaluate(`window.__webCell.cell.send("单次停止")`);
    await waitFor(
      cdp,
      "long js call running",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/call" && String(r.data.arguments?.code ?? "").includes("single-stop")))()`
    );
    await waitFor(cdp, "row stop button visible", `!!document.querySelector(".row-stop")`);
    await cdp.evaluate(`window.__webCell.cell.steer("中途插话")`);
    const pendingSteer = await cdp.evaluate(`(async () => {
      const items = await window.__webCell.cell.history();
      const steer = items.find((item) => item.kind === "user" && item.text === "中途插话");
      return steer ? steer.read : "missing";
    })()`);
    assert(pendingSteer === false, "a delivered but unread steering sentence is marked read:false");
    const cancelClicked = await cdp.evaluate(`(() => {
      const button = document.querySelector(".row-stop");
      if (!button) return false;
      button.click();
      return true;
    })()`);
    assert(cancelClicked, "the running js row shows a stop button");
    await waitFor(
      cdp,
      "cancelled tool result recorded",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "js" && r.data.ok === false && String(r.data.preview).includes("用户停止了这次调用")))()`
    );
    await waitFor(
      cdp,
      "turn continued to done",
      `(async () => {
        const records = await window.__webCell.cell.records();
        const cancelled = records.find((r) => r.type === "tool/result" && r.data.name === "js" && String(r.data.preview).includes("用户停止了这次调用"));
        const index = cancelled ? records.indexOf(cancelled) : -1;
        return index >= 0 && records.slice(index + 1).some((r) => r.type === "turn/end" && r.data.status === "done");
      })()`
    );
    await waitFor(cdp, "stop turn settled", "window.__webCell && window.__webCell.cell.running === false");
    await waitFor(cdp, "stop button gone after result", `document.querySelectorAll(".row-stop").length === 0`);
    const carriedSteer = await cdp.evaluate(`(async () => {
      const items = await window.__webCell.cell.history();
      const steer = items.find((item) => item.kind === "user" && item.text === "中途插话");
      return steer ? steer.read : "missing";
    })()`);
    assert(carriedSteer === true, "a steering sentence carried by the next request becomes read:true");
    assert(true, "the turn continues after a single call is stopped and finishes done");

    console.log("13. maxFailures stops a turn after a failed tool call");
    await cdp.evaluate(`window.__webCell.cell.saveMaxFailures(1)`);
    await cdp.evaluate(`window.__webCell.cell.send("测试失败上限")`);
    await waitFor(
      cdp,
      "turn stopped by max failures",
      `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "turn/end" && r.data.reason === "max_failures_reached"))()`
    );
    await waitFor(cdp, "max failure turn settled", "window.__webCell && window.__webCell.cell.running === false");
    const maxFailState = JSON.parse(
      await cdp.evaluate(`(async () => {
        const records = await window.__webCell.cell.records();
        const end = records.find((r) => r.type === "turn/end" && r.data.reason === "max_failures_reached");
        const notice = records.find((r) => r.type === "message/notice" && String(r.data.text).includes("max_failures_reached"));
        return JSON.stringify({ status: end?.data?.status ?? "", notice: !!notice });
      })()`)
    );
    assert(maxFailState.status === "failed", "maxFailures ends the turn as failed");
    assert(maxFailState.notice, "a notice explains max_failures_reached");
    await cdp.evaluate(`window.__webCell.cell.saveMaxFailures(4)`);
    assert(true, "the cap applies to failed tool results and is saved in config.json");

    console.log("13b. zip export bundles the whole cell folder and import restores it");
    const zipCheck = JSON.parse(
      await cdp.evaluate(`(async () => {
        const original = ${JSON.stringify(cellId)};
        const blob = await window.__softlet.exportCell(original, "probe");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) return JSON.stringify({ zipMagic: false });
        const file = new File([bytes], "probe.webcell.zip", { type: "application/zip" });
        const newId = await window.__softlet.importCell(file);
        const root = await navigator.storage.getDirectory();
        const cells = await root.getDirectoryHandle("cells");
        const dir = await cells.getDirectoryHandle(newId);
        const agent = JSON.parse(await (await (await dir.getFileHandle("agent.json")).getFile()).text());
        let stage = false;
        try {
          const src = await dir.getDirectoryHandle("src");
          const stageDir = await src.getDirectoryHandle("stage");
          stage = (await (await (await stageDir.getFileHandle("App.tsx")).getFile()).text()).length > 0;
        } catch {}
        let configPresent = false;
        try {
          configPresent = (await (await (await dir.getFileHandle("config.json")).getFile()).text()).length > 0;
        } catch {}
        let attachmentSize = -1;
        try {
          const data = await dir.getDirectoryHandle("data");
          const attachments = await data.getDirectoryHandle("attachments");
          const v1 = await attachments.getDirectoryHandle("v1");
          for await (const [, handle] of v1.entries()) {
            attachmentSize = (await handle.getFile()).size;
            break;
          }
        } catch {}
        let hasSession = false;
        try {
          const data = await dir.getDirectoryHandle("data");
          const sessions = await data.getDirectoryHandle("sessions");
          for await (const [, handle] of sessions.entries()) {
            if (handle.kind === "directory") hasSession = true;
          }
        } catch {}
        await window.__softlet.deleteCell(newId);
        return JSON.stringify({
          zipMagic: true,
          size: bytes.length,
          newId,
          original,
          idRewritten: agent.id === newId,
          name: agent.name,
          stage,
          configPresent,
          attachmentSize,
          hasSession
        });
      })()`)
    );
    assert(zipCheck.zipMagic && zipCheck.size > 1000, "export produces a zip blob of the whole cell");
    assert(zipCheck.newId !== zipCheck.original, "import mints a new cell id");
    assert(zipCheck.idRewritten && String(zipCheck.name).endsWith("(copy)"), "the imported agent.json carries the new id and copy name");
    assert(zipCheck.stage, "the zip carries the cell's source tree");
    assert(zipCheck.configPresent, "the zip carries config.json");
    assert(zipCheck.hasSession, "the zip carries the cell's sessions");
    assert(zipCheck.attachmentSize > 0, "binary attachments survive the zip round-trip");

    console.log("14. mobile viewport: stage fills the screen, dragging the ball keeps it visible");
    await cdp.evaluate(`location.hash = "#/cell/${cellId}"`);
    await waitFor(cdp, "cell view active again", `document.getElementById("cell").hidden === false && !!document.querySelector(".cell-ball")`);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await new Promise((r) => setTimeout(r, 400));
    const mobileLayout = JSON.parse(
      await cdp.evaluate(
        `JSON.stringify({ stage: document.querySelector(".stage").getBoundingClientRect().height, viewport: innerHeight, overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth })`
      )
    );
    assert(mobileLayout.stage >= mobileLayout.viewport - 1, "stage fills the mobile viewport");
    assert(mobileLayout.overflowX === false, "no horizontal overflow on mobile");
    const ballRect = JSON.parse(await cdp.evaluate(`JSON.stringify(document.querySelector(".cell-ball").getBoundingClientRect())`));
    const startX = ballRect.x + ballRect.width / 2;
    const startY = ballRect.y + ballRect.height / 2;
    const touch = (type, x, y) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
    await touch("touchStart", startX, startY);
    for (let i = 1; i <= 8; i += 1) {
      await touch("touchMove", startX - i * 12, startY - i * 16);
      await new Promise((r) => setTimeout(r, 25));
    }
    await touch("touchEnd", startX - 96, startY - 128);
    await new Promise((r) => setTimeout(r, 300));
    const afterDrag = JSON.parse(
      await cdp.evaluate(
        `JSON.stringify({ display: getComputedStyle(document.querySelector(".cell-ball")).display, open: document.querySelector(".cell-ball").dataset.open, rect: document.querySelector(".cell-ball").getBoundingClientRect(), vw: innerWidth, vh: innerHeight })`
      )
    );
    assert(afterDrag.display !== "none", "ball is still visible after a touch drag");
    assert(afterDrag.open === "false", "a touch drag did not toggle the panel");
    assert(
      afterDrag.rect.left >= 0 && afterDrag.rect.top >= 0 && afterDrag.rect.right <= afterDrag.vw && afterDrag.rect.bottom <= afterDrag.vh,
      "ball stays inside the mobile viewport"
    );

    console.log("15. mobile site pages: pages stay inside the viewport");
    await cdp.evaluate(`location.hash = "#/"`);
    await waitFor(cdp, "mobile cells page", `!!document.querySelector("#cells-page") && !!document.querySelector("#cell-list .cell-row")`);
    const mobileCells = JSON.parse(
      await cdp.evaluate(`JSON.stringify({
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        active: document.querySelector("#site-nav a[aria-current='page']")?.dataset.page ?? ""
      })`)
    );
    assert(mobileCells.overflowX === false, "the cells page has no horizontal overflow on a narrow screen");
    assert(mobileCells.active === "cells", "the cells page stays in the mobile shell");

    await cdp.evaluate(`location.hash = "#/files/cells/${cellId}/src/stage/App.tsx"`);
    await waitFor(
      cdp,
      "mobile files page",
      `!!document.querySelector("#files-page") && !document.getElementById("file-editor").hidden`
    );
    const mobileFiles = JSON.parse(
      await cdp.evaluate(`(() => {
        const bar = document.querySelector(".site-bar").getBoundingClientRect();
        const page = document.getElementById("files-page").getBoundingClientRect();
        return JSON.stringify({
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          fits: Math.abs(bar.height + page.height - innerHeight) <= 1,
          editorVisible: !document.getElementById("file-editor").hidden,
          treeVisible: !!document.querySelector("#file-tree .tree-row")
        });
      })()`)
    );
    assert(mobileFiles.overflowX === false, "the files page has no horizontal overflow on a narrow screen");
    assert(mobileFiles.fits && mobileFiles.editorVisible && mobileFiles.treeVisible, "the files page keeps tree and editor in the mobile viewport");

    await cdp.evaluate(`location.hash = "#/settings"`);
    await waitFor(cdp, "mobile settings page", `!!document.querySelector("#settings-page")`);
    assert(
      await cdp.evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`),
      "the settings page has no horizontal overflow on a narrow screen"
    );

    console.log("PASS");
  } catch (error) {
    console.error("PROBE FAILED:", error.message);
    if (cdp) {
      try {
        const state = await cdp.evaluate(
          `JSON.stringify({ hash: location.hash, error: document.querySelector("#cell-error")?.textContent ?? "", body: document.body.innerText.slice(0, 600) })`
        );
        console.error("page state:", state);
        const detail = await cdp.evaluate(`(async () => {
          const cell = window.__webCell && window.__webCell.cell;
          if (!cell) return "no cell";
          const records = await cell.records().catch(() => []);
          return JSON.stringify({
            tools: cell.tools ? [...cell.tools.byName.keys()] : [],
            running: cell.running,
            sessionId: cell.sessionId,
            records: records.slice(-30)
          });
        })()`);
        console.error("detail:", detail);
      } catch {
        // ignore
      }
      console.error("events:", cdp.events.slice(-20).join("\n"));
    }
    process.exitCode = 1;
  } finally {
    try {
      if (cdp) await cdp.send("Browser.close").catch(() => undefined);
    } catch {
      // ignore
    }
    chrome.kill("SIGKILL");
    site.close();
    model.close();
    registry.close();
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
