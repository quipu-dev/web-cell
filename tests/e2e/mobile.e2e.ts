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

it('keeps the stage and floating ball usable on a mobile viewport', async () => {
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
});

it('keeps the site pages inside a narrow viewport', async () => {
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

  const menuOpen = () => cdp.evaluate(`document.querySelector("#cell-list .cell-row details.menu").open`);
  const openCellMenu = () =>
    cdp.evaluate(`(() => {
      const menu = document.querySelector("#cell-list .cell-row details.menu");
      if (!menu.open) menu.querySelector("summary").click();
      return menu.open;
    })()`);
  const tap = async (x, y) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await new Promise((resolve) => setTimeout(resolve, 150));
  };
  assert(await openCellMenu(), "the cell menu opens on mobile");
  await tap(4, 4);
  assert((await menuOpen()) === false, "tapping the site chrome closes the cell menu");
  assert(await openCellMenu(), "the cell menu reopens on mobile");
  await tap(2, 220);
  assert((await menuOpen()) === false, "tapping empty page space closes the cell menu");

  await cdp.evaluate(`location.hash = "#/files/cells/${cellId}"`);
  await waitFor(
    cdp,
    "mobile file listing",
    `!!document.querySelector("#files-page") && !document.getElementById("file-listing").hidden && !!document.querySelector("#file-list .file-row")`
  );
  assert(
    await cdp.evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`),
    "the file listing has no horizontal overflow on a narrow screen"
  );
  assert(
    await cdp.evaluate(`!document.getElementById("file-tree") && !document.getElementById("file-drawer-open")`),
    "the permanent directory tree is gone on the mobile files page"
  );
  assert(
    await cdp.evaluate(`getComputedStyle(document.querySelector("#file-list .file-col-check")).display === "none"`),
    "row checkboxes stay hidden outside selection mode on mobile"
  );
  await cdp.evaluate(`document.getElementById("file-select-mode").click()`);
  await waitFor(
    cdp,
    "mobile selection mode",
    `document.getElementById("files-page").dataset.selecting === "1" && getComputedStyle(document.querySelector("#file-list .file-col-check")).display !== "none"`
  );
  await cdp.evaluate(`document.querySelector("#file-list tr.file-row").click()`);
  await waitFor(
    cdp,
    "mobile row selection",
    `document.querySelector("#file-list tr.file-row").getAttribute("aria-selected") === "true" && document.getElementById("file-view").hidden`
  );
  await cdp.evaluate(`document.getElementById("file-select-mode").click()`);
  await waitFor(
    cdp,
    "mobile selection exit",
    `document.getElementById("files-page").dataset.selecting === "" && getComputedStyle(document.querySelector("#file-list .file-col-check")).display === "none"`
  );

  await cdp.evaluate(`location.hash = "#/files/cells/${cellId}/src/stage"`);
  await waitFor(
    cdp,
    "deep mobile directory",
    `!!document.querySelector('#file-breadcrumb [data-dir-path="cells/${cellId}/src/stage"][aria-current="page"]')`
  );
  const crumbFold = JSON.parse(
    await cdp.evaluate(`(() => {
      const path = document.getElementById("file-breadcrumb");
      return JSON.stringify({
        more: !!path.querySelector(".path-more"),
        menuOpen: path.querySelector(".path-menu")?.hidden === false,
        nowrap: getComputedStyle(path).flexWrap === "nowrap",
        fits: path.scrollWidth <= path.clientWidth + 1,
        hiddenPaths: [...path.querySelectorAll(".path-menu [data-dir-path]")].map((item) => item.dataset.dirPath)
      });
    })()`)
  );
  assert(
    crumbFold.more && !crumbFold.menuOpen && crumbFold.nowrap && crumbFold.fits,
    "the mobile breadcrumb stays on one line and folds middle segments"
  );
  assert(
    crumbFold.hiddenPaths.includes("cells") && crumbFold.hiddenPaths.includes(`cells/${cellId}`),
    "folded ancestors remain available in the breadcrumb menu"
  );
  await cdp.evaluate(`document.querySelector(".path-more").click()`);
  await waitFor(cdp, "breadcrumb menu", `document.querySelector(".path-menu")?.hidden === false`);
  await cdp.evaluate(`document.querySelector('.path-menu [data-dir-path="cells"]').click()`);
  await waitFor(
    cdp,
    "breadcrumb navigation",
    `!!document.querySelector('#file-breadcrumb [data-dir-path="cells"][aria-current="page"]')`
  );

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
        selectModeHidden: getComputedStyle(document.getElementById("file-select-mode")).display === "none"
      });
    })()`)
  );
  assert(mobileFiles.overflowX === false, "the files page has no horizontal overflow on a narrow screen");
  assert(
    mobileFiles.fits && mobileFiles.editorVisible && mobileFiles.selectModeHidden,
    "the files page keeps the file view in the mobile viewport and hides the selection entry while editing"
  );

  await cdp.evaluate(`location.hash = "#/settings"`);
  await waitFor(cdp, "mobile settings page", `!!document.querySelector("#settings-page")`);
  assert(
    await cdp.evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`),
    "the settings page has no horizontal overflow on a narrow screen"
  );
});
