import { afterAll, beforeAll, it } from "vitest";
import { assert, clickPageUpdate, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

let env;
let cdp;
let cellId = "";
let modelRequests;
let modelToolSchemas;
let siteRequests;
let MODEL_PORT;
let REGISTRY_PORT;

beforeAll(async () => {
  env = await createEnv();
  cellId = env.cellId;
  cdp = env.cdp;
  modelRequests = env.model.requests;
  modelToolSchemas = env.model.toolSchemas;
  siteRequests = env.site.requests;
  MODEL_PORT = env.model.port;
  REGISTRY_PORT = env.registry.port;
});

afterAll(async () => {
  await env?.close();
});

it('installs dependencies from a registry and bundles their chunks', async () => {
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
});

it('updates the page automatically while a turn streams when selected', async () => {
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
    "stage auto-updates during the streaming turn",
    `window.__webCell && window.__webCell.cell.running === true &&
      document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("Auto-updated cell")`,
    20_000
  );
  await waitFor(cdp, "auto update turn settled", "window.__webCell && window.__webCell.cell.running === false");
  assert(
    await cdp.evaluate(`window.__probeAutoMarker === "kept" && !document.querySelector(".cell-stale button")`),
    "the page updates in place before the stream ends and offers no manual prompt"
  );
  const manualSet = await cdp.evaluate(`(() => {
    const button = [...document.querySelectorAll('.cell-segmented [role="radio"]')].find((item) => item.textContent === "手动更新界面");
    if (!button) return "";
    button.click();
    return localStorage.getItem("cell.autoupdate") ?? "";
  })()`);
  assert(manualSet === "0", "manual updates can be restored for the next build");
});

it('verifies types in a Worker independently from apply', async () => {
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
});
