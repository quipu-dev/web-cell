/** Local HTTP servers used by the browser scenarios: site, stub model, npm registry. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { join, resolve, sep } from "node:path";
import {
  STAGE_AUTO,
  STAGE_BAD_TYPES,
  STAGE_DEPS,
  STAGE_HELLO,
  STUB_PACKAGES,
  jsAddProbeTool,
  jsWriteFile,
  tarBytes
} from "./fixtures.mjs";

const CSP =
  "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src *; font-src 'self'";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

function listen(server) {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen(server));
  });
}

function close(server) {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

function baseOf(server) {
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
}

export async function startSite(siteDir) {
  const requests = [];
  const root = resolve(siteDir);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      let pathname = decodeURIComponent(url.pathname);
      requests.push(pathname);
      // Mirror Cloudflare Pages pretty URLs: .html redirects to the
      // extensionless URL, which serves the .html file. The test runner must
      // not depend on a redirected document navigation.
      if (pathname.endsWith(".html")) {
        const target = pathname === "/index.html" ? "/" : pathname.slice(0, -".html".length);
        res.writeHead(308, { location: `${target}${url.search}` });
        res.end();
        return;
      }
      if (pathname === "/") pathname = "/index.html";
      const relative = pathname.replace(/^\/+/, "");
      const candidates = [resolve(join(root, relative))];
      if (
        !pathname.endsWith("/") &&
        !relative.slice(relative.lastIndexOf("/") + 1).includes(".")
      ) {
        candidates.push(resolve(join(root, `${relative}.html`)));
      }
      let served = null;
      let data = null;
      for (const candidate of candidates) {
        if (!candidate.startsWith(`${root}${sep}`) && candidate !== root) {
          throw new Error("outside site");
        }
        try {
          data = await readFile(candidate);
          served = candidate;
          break;
        } catch {
          // try the next pretty-URL candidate
        }
      }
      if (data === null || served === null) throw new Error("not found");
      const ext = served.slice(served.lastIndexOf("."));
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
  await listen(server);
  return {
    server,
    port: server.address().port,
    baseURL: baseOf(server),
    requests,
    close: () => close(server)
  };
}

export async function startFilesServer(files) {
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    const key = pathname === "/" ? "/index.html" : pathname;
    const content = files[key];
    if (content === undefined) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const ext = key.slice(key.lastIndexOf("."));
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": "no-cache"
    });
    res.end(content);
  });
  await listen(server);
  return {
    server,
    port: server.address().port,
    baseURL: baseOf(server),
    close: () => close(server)
  };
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
    {
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }
  ];
}

function textEvents(text) {
  return [
    { choices: [{ index: 0, delta: { content: text } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }
  ];
}

/**
 * Start the OpenAI-compatible stub. `getCellId` and `getRegistryBaseURL` are
 * read when a tool call is generated so a scenario can create its cell after
 * the server is listening.
 */
export async function startModel({ getCellId, getRegistryBaseURL }) {
  const requests = [];
  const toolSchemas = [];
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
    requests.push(messages);
    toolSchemas.push(Array.isArray(body.tools) ? body.tools : []);
    const isContextBlock = (message) =>
      message?.role === "user" &&
      typeof message.content === "string" &&
      /^<softlet:(?!interjection)/.test(message.content);
    let lastIndex = messages.length - 1;
    while (lastIndex >= 0 && isContextBlock(messages[lastIndex])) lastIndex -= 1;
    const last = messages[lastIndex];
    const cellId = getCellId();
    const registryBaseURL = getRegistryBaseURL();
    if (last && last.role === "tool") {
      const hasImage = Array.isArray(last.content) && last.content.some((part) => part?.type === "image_url");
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
        toolCallEvents([{ name: "js", args: { code: "await new Promise((r) => setTimeout(r, 30000)); return 'late';" } }])
      );
      return;
    }
    if (text.includes("装依赖")) {
      sse(
        res,
        toolCallEvents([
          {
            name: "deps",
            args: { add: "is-odd@3.0.1, stub-react-hook@1.0.0", registry: registryBaseURL }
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
        toolCallEvents([{ name: "js", args: { code: "await new Promise((r) => setTimeout(r, 60000)); return 'single-stop';" } }])
      );
      return;
    }
    if (text.includes("试试坏包")) {
      sse(res, toolCallEvents([{ name: "deps", args: { add: "bad-integrity@1.0.0", registry: registryBaseURL } }]));
      return;
    }
    if (text.includes("用依赖")) {
      sse(res, toolCallEvents([jsWriteFile(cellId, "src/stage/App.tsx", STAGE_DEPS), { name: "apply", args: {} }]));
      return;
    }
    if (text.includes("写错类型")) {
      sse(res, toolCallEvents([jsWriteFile(cellId, "src/stage/App.tsx", STAGE_BAD_TYPES), { name: "verify", args: {} }]));
      return;
    }
    if (text.includes("修好类型")) {
      sse(res, toolCallEvents([jsWriteFile(cellId, "src/stage/App.tsx", STAGE_HELLO), { name: "verify", args: {} }]));
      return;
    }
    if (text.includes("加一个工具")) {
      sse(res, toolCallEvents([jsAddProbeTool(cellId), { name: "apply", args: {} }]));
      return;
    }
    if (text.includes("自动更新页面")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile(cellId, "src/stage/App.tsx", STAGE_AUTO),
          { name: "apply", args: {} },
          // Hold the turn open after apply so the scenario can observe the page
          // swap during the stream instead of only after the turn ends.
          { name: "js", args: { code: "await new Promise((r) => setTimeout(r, 5000)); return 'hold';" } }
        ])
      );
      return;
    }
    if (text.includes("hello")) {
      sse(res, toolCallEvents([jsWriteFile(cellId, "src/stage/App.tsx", STAGE_HELLO), { name: "apply", args: {} }]));
      return;
    }
    if (text.includes("读图")) {
      sse(res, toolCallEvents([{ name: "read_image", args: { path: "probe-dot.png" } }]));
      return;
    }
    if (text.includes("运行测试")) {
      const rest = text.slice(text.indexOf("运行测试") + "运行测试".length).trim();
      const parts = rest === "" ? [] : rest.split(/\s+/);
      const args = {};
      if (parts.length > 0) args.path = parts[0];
      if (parts.length > 1) args.name = parts.slice(1).join(" ");
      sse(res, toolCallEvents([{ name: "test", args }]));
      return;
    }
    if (text.includes("js 写")) {
      const code = [
        "const root = await navigator.storage.getDirectory();",
        "let dir = root;",
        `for (const part of ${JSON.stringify(["cells", cellId, "data"])}) dir = await dir.getDirectoryHandle(part, { create: true });`,
        'const handle = await dir.getFileHandle("probe.txt", { create: true });',
        "const writable = await handle.createWritable();",
        "await writable.write(String(2 + 2));",
        "await writable.close();",
        "return JSON.stringify({ read: typeof read, write: typeof write, log: typeof log });"
      ].join("\n");
      sse(res, toolCallEvents([{ name: "js", args: { code } }]));
      return;
    }
    if (text.includes("修好")) {
      sse(res, toolCallEvents([jsWriteFile(cellId, "src/stage/App.tsx", STAGE_HELLO), { name: "apply", args: {} }]));
      return;
    }
    if (text.includes("写坏")) {
      sse(
        res,
        toolCallEvents([
          jsWriteFile(cellId, "src/stage/App.tsx", "export default function Stage() { return <div>broken"),
          { name: "apply", args: {} }
        ])
      );
      return;
    }
    sse(res, textEvents("好的。"));
  });
  await listen(server);
  return {
    server,
    port: server.address().port,
    baseURL: baseOf(server),
    requests,
    toolSchemas,
    close: () => close(server)
  };
}

export async function startRegistry() {
  let prepared = {};
  let base = "";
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
  await listen(server);
  base = baseOf(server);
  for (const [name, spec] of Object.entries(STUB_PACKAGES)) {
    const tgz = gzipSync(tarBytes(spec.files));
    const real = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
    prepared[name] = {
      ...spec,
      tgz,
      integrity: name === "bad-integrity" ? `sha512-${createHash("sha512").update("nope").digest("base64")}` : real
    };
  }
  return {
    server,
    port: server.address().port,
    baseURL: base,
    close: () => close(server)
  };
}
