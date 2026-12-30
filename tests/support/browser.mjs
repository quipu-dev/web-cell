/** Launch headless Chrome for one scenario and connect CDP. Chrome only. */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cdp, waitForJson } from "./cdp.mjs";

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

export async function launchChrome(url, options = {}) {
  const executable = options.executable ?? process.env.CHROME_BIN ?? "google-chrome";
  const profile = await mkdtemp(join(tmpdir(), "webcell-e2e-"));
  const port = await freePort();
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      url
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  let cdp = null;
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    if (cdp !== null) await cdp.send("Browser.close").catch(() => undefined);
    else child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 3000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 2000))]);
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
  };

  try {
    const targets = await waitForJson(`http://127.0.0.1:${port}/json/list`);
    const page = targets.find((target) => target.type === "page");
    if (!page) throw new Error(`no page target\n${stderr.slice(-2000)}`);
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolveOpen, reject) => {
      ws.addEventListener("open", resolveOpen, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    cdp = new Cdp(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    return { cdp, port, profile, close };
  } catch (error) {
    await close();
    throw error;
  }
}
