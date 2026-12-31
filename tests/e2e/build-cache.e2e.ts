import { afterAll, beforeAll, it } from "vitest";
import { assert, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

/** Count host/page build requests in this and every later document. */
const COUNT_BUILDS = `(() => {
  const NativeWorker = window.Worker;
  const stored = Number(sessionStorage.getItem("__webcellBuilds") || "0");
  window.__webcellBuilds = Number.isFinite(stored) ? stored : 0;
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args);
      if (String(args[0] ?? "").includes("esbuild-worker.js")) {
        const post = this.postMessage.bind(this);
        this.postMessage = (data, ...rest) => {
          if (data && typeof data === "object" && data.cellId) {
            window.__webcellBuilds = (window.__webcellBuilds || 0) + 1;
            sessionStorage.setItem("__webcellBuilds", String(window.__webcellBuilds));
          }
          return post(data, ...rest);
        };
      }
    }
  };
  return true;
})()`;

let env;
let cdp;
let cellId = "";

beforeAll(async () => {
  env = await createEnv({ openCell: false });
  cdp = env.cdp;
  cellId = env.cellId;
  await cdp.evaluate(COUNT_BUILDS);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: COUNT_BUILDS });
});

afterAll(async () => {
  await env?.close();
});

function cacheName() {
  return `${encodeURIComponent(cellId)}.json`;
}

async function goHome() {
  await cdp.evaluate(`location.hash = "#/"`);
  await waitFor(
    cdp,
    "home visible",
    `document.getElementById("home").hidden === false && document.getElementById("cell").hidden === true`
  );
}

async function openCell() {
  await cdp.evaluate(`location.hash = "#/cell/${cellId}"`);
  await waitFor(
    cdp,
    "cell mounted",
    `!!window.__webCell && !!document.querySelector(".stage") && document.getElementById("cell").hidden === false && document.getElementById("cell-loading").hidden === true`
  );
}

async function builds() {
  return await cdp.evaluate(`window.__webcellBuilds`);
}

async function readCache() {
  return await cdp.evaluate(`(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      let dir = root;
      for (const part of ["system", "build-cache"]) dir = await dir.getDirectoryHandle(part);
      const file = await (await dir.getFileHandle(${JSON.stringify(cacheName())})).getFile();
      return await file.text();
    } catch {
      return null;
    }
  })()`);
}

async function writeCache(text) {
  await cdp.evaluate(`(async () => {
    const root = await navigator.storage.getDirectory();
    let dir = root;
    for (const part of ["system", "build-cache"]) dir = await dir.getDirectoryHandle(part, { create: true });
    const file = await dir.getFileHandle(${JSON.stringify(cacheName())}, { create: true });
    const writable = await file.createWritable();
    await writable.write(${JSON.stringify(text)});
    await writable.close();
    return true;
  })()`);
}

async function resetBuilds() {
  await cdp.evaluate(`window.__webcellBuilds = 0; sessionStorage.setItem("__webcellBuilds", "0"); true`);
}

it("reuses the last successful build for an unchanged cell", async () => {
  await openCell();
  assert((await builds()) === 1, "the first open builds the cell");
  const record = JSON.parse(await readCache());
  assert(record && record.version === 1 && /^[0-9a-f]{64}$/.test(record.key), "the cache records a build key");
  assert(
    record.page.includes("__CELL_IMPORT:"),
    "the cached bundles keep stable import tokens instead of this session's blob URLs"
  );
  assert(!record.host.includes("blob:") && !record.page.includes("blob:"), "the cached bundles carry no session blob URLs");

  await goHome();
  await openCell();
  assert((await builds()) === 1, "reopening the unchanged cell does not invoke the build worker");

  const unchanged = JSON.parse(
    await cdp.evaluate(`window.__webCell.cell.applyNow().then((result) => JSON.stringify({ ok: result.ok, unchanged: result.unchanged }))`)
  );
  assert(unchanged.ok === true && unchanged.unchanged === true, "apply with unchanged source reuses the artifacts");
  assert((await builds()) === 1, "an unchanged apply does not invoke the build worker");
});

it("survives a page reload and rebuilds after a source change", async () => {
  await goHome();
  await resetBuilds();
  await cdp.send("Page.reload");
  await waitFor(
    cdp,
    "boot after reload",
    `typeof window.__softlet === "object" && document.getElementById("home").hidden === false`
  );
  assert((await builds()) === 0, "a fresh document starts without a build");
  await openCell();
  assert((await builds()) === 0, "the cached artifacts are reused across a page reload");

  const stage = `export default function Stage() {
  return <div>cache probe stage</div>;
}
`;
  await cdp.evaluate(`window.__webCell.cell.vfs.writeText("src/stage/App.tsx", ${JSON.stringify(stage)})`);
  await goHome();
  await openCell();
  assert((await builds()) === 1, "a source change forces a rebuild");
  await waitFor(
    cdp,
    "the rebuilt stage renders",
    `document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("cache probe stage")`
  );

  await goHome();
  await openCell();
  assert((await builds()) === 1, "the rebuilt artifact becomes the new cached build");
});

it("rebuilds when the cached record is corrupt", async () => {
  await goHome();
  await resetBuilds();
  await writeCache("{not json");
  await openCell();
  assert((await builds()) === 1, "a corrupt cache record is ignored and rebuilt");
  const record = JSON.parse(await readCache());
  assert(record && typeof record.key === "string", "the successful rebuild replaces the corrupt record");
});

it("deletes the cache with the cell", async () => {
  await goHome();
  assert((await readCache()) !== null, "the cache exists before deletion");
  await cdp.evaluate(`window.__softlet.deleteCell(${JSON.stringify(cellId)})`);
  assert((await readCache()) === null, "deleting a cell removes its cached build");
});
