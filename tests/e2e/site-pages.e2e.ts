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

it('exposes cells, files and settings as separate destinations', async () => {
  await cdp.evaluate(`location.hash = "#/"`);
  await waitFor(cdp, "cells page rendered", `!!document.querySelector("#cells-page") && !!document.querySelector("#cell-list .cell-row")`);
  const cellsPage = await cdp.evaluate(`document.querySelector("#cell-list").textContent`);
  assert(cellsPage.includes("probe"), "the cells page lists the cell");
  const firstCell = await cdp.evaluate(`(() => {
    const row = document.querySelector("#cell-list .cell-row");
    return JSON.stringify({
      href: row?.querySelector(".cell-open")?.getAttribute("href") ?? "",
      filesHref: row?.querySelector(".menu-item")?.getAttribute("href") ?? "",
      copyLabel: row?.querySelector('[data-act="copy-id"]')?.textContent ?? "",
      showsDirectId:
        !!row?.querySelector(".cell-id") || row?.querySelector(".cell-open")?.textContent.includes(${JSON.stringify(cellId)}) === true,
      hasInlineFileEditor: !!document.querySelector("#files-page") || !!document.getElementById("file-list"),
      hasMachineSection: !!document.querySelector("#machine-section") || !!document.querySelector("#storage-line"),
      active: document.querySelector("#site-nav a[aria-current='page']")?.dataset.page ?? ""
    });
  })()`);
  const firstCellState = JSON.parse(firstCell);
  assert(firstCellState.href === `#/cell/${cellId}`, "a cell name opens the cell route");
  assert(firstCellState.filesHref === `#/files/cells/${cellId}`, "the cell menu links to its scoped file path");
  assert(firstCellState.copyLabel === "复制 ID", "the cell menu offers to copy its ID");
  assert(!firstCellState.showsDirectId, "the cell ID is not displayed directly in the row");
  assert(!firstCellState.hasInlineFileEditor && !firstCellState.hasMachineSection, "cells page does not inline files or machine state");
  assert(firstCellState.active === "cells", "the cells navigation item is current");

  const copyState = JSON.parse(
    await cdp.evaluate(`(async () => {
      const row = document.querySelector("#cell-list .cell-row");
      const menu = row.querySelector("details.menu");
      menu.querySelector("summary").click();
      const button = row.querySelector('[data-act="copy-id"]');
      let copied = null;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => { copied = text; } }
      });
      button.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const result = { copied, label: button.textContent, open: menu.open };
      menu.open = false;
      return JSON.stringify(result);
    })()`)
  );
  assert(copyState.copied === cellId, "the cell menu copies the cell ID");
  assert(copyState.label === "已复制", "the copy item reports success in place");
  assert(copyState.open === true, "the menu stays open to show the copy outcome");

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
    "scoped file listing rendered",
    `!!document.querySelector("#files-page") && !!document.querySelector('#file-breadcrumb [data-dir-path="cells/${cellId}"][aria-current="page"]') && !!document.querySelector("#file-list .file-row")`
  );
  const filesPage = await cdp.evaluate(`document.getElementById("file-list").textContent`);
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
});

it('offers a template update and downloads it only after confirmation', async () => {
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
});

it('hides half-written cells and cleans them up when returning home', async () => {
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
});
