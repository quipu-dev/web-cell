/** Browser-only checks that need no site boot, model or registry. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { launchChrome } from "../support/browser.mjs";
import { assert, waitFor } from "../support/cdp.mjs";
import { startFilesServer } from "../support/servers.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function withPage(files, run) {
  const server = await startFilesServer(files);
  const browser = await launchChrome(`${server.baseURL}/`);
  try {
    await waitFor(browser.cdp, "micro page ready", "typeof window.__runRaw === 'function' || typeof window.__runSession === 'function'");
    await run(browser.cdp);
  } finally {
    await browser.close();
    await server.close();
  }
}

it("opens an exclusive sync access handle in a worker and releases it on close or termination", async () => {
  const html = await readFile(join(ROOT, "tests/e2e/fixtures/raw-page.html"), "utf8");
  const worker = await readFile(join(ROOT, "tests/e2e/fixtures/raw-worker.js"), "utf8");
  await withPage({ "/index.html": html, "/worker.js": worker }, async (cdp) => {
    const result = await cdp.evaluate("window.__runRaw()");
    assert(result.mainSync === "undefined", "main thread has no createSyncAccessHandle");
    assert(result.open?.ok === true && result.open.size === 3, "a worker can open a sync access handle");
    assert(result.append?.ok === true && result.append.size === 6, "a worker appends at the handle's end");
    assert(result.readDuringOpen === "l1\nl2\n", "main-thread getFile sees the appended bytes while the handle is open");
    assert(result.writeDuringOpen === "NoModificationAllowedError", "createWritable fails while the sync handle is open");
    assert(
      result.secondOpen?.ok === false && result.secondOpen.errorName === "NoModificationAllowedError",
      "a second worker cannot open the same file while the handle is open"
    );
    assert(result.afterCloseWrite === "ok", "writing works after the handle closes");
    assert(result.afterCloseRead.includes("after-close"), "the post-close write is visible");
    assert(result.afterTerminateWrite === "ok", "terminating the worker releases the lock");
    assert(result.afterTerminateOpen?.ok === true, "a new handle opens after the worker is terminated");
  });
});

it("serializes appends from two workers through the real session worker", async () => {
  const html = await readFile(join(ROOT, "tests/e2e/fixtures/session-page.html"), "utf8");
  const sessionWorker = await readFile(join(ROOT, "template/src/host/session-worker.js"), "utf8");
  await withPage({ "/index.html": html, "/session-worker.js": sessionWorker }, async (cdp) => {
    const result = await cdp.evaluate("window.__runSession()");
    assert(result.count === 20, "both workers' appends are recorded");
    assert(result.unique === 20, "every concurrent append got a distinct seq");
    assert(
      result.seqs.every((seq, index) => seq === index + 1),
      "concurrent appends produce one contiguous seq sequence"
    );
    assert(
      result.appendedSeqs.every((seq, index) => seq === index + 1),
      "the append results report the same contiguous sequence"
    );
    assert(result.listCount === 1, "the session is listed once");
  });
});
