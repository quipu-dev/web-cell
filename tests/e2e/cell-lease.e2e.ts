import { afterAll, beforeAll, it } from "vitest";
import { assert, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

let env;
let cdp;
let cellId = "";

beforeAll(async () => {
  env = await createEnv({ createCell: true, openCell: true });
  cdp = env.cdp;
  cellId = env.cellId;
});

afterAll(async () => {
  await env?.close();
});

it("refuses the same cell in a second document until the first one leaves", async () => {
  await waitFor(cdp, "the first document owns its link", "window.__webCell?.cell?.link?.peer === true");
  await cdp.evaluate(`(() => {
    const frame = document.createElement("iframe");
    frame.id = "lease-probe";
    frame.src = "/#/cell/${cellId}";
    document.body.appendChild(frame);
    return true;
  })()`);
  await waitFor(
    cdp,
    "the second document shows the busy surface",
    `(() => {
      const frame = document.getElementById("lease-probe");
      const doc = frame && frame.contentDocument;
      return !!(doc && doc.getElementById("cell-error") && !doc.getElementById("cell-error").hidden);
    })()`,
    20_000
  );
  const busy = JSON.parse(
    await cdp.evaluate(`(() => {
      const frame = document.getElementById("lease-probe");
      const doc = frame.contentDocument;
      const win = doc.defaultView;
      const state = win.__softlet ? win.__softlet.debug() : null;
      return JSON.stringify({
        title: doc.getElementById("cell-error-title").textContent,
        text: doc.getElementById("cell-error-text").textContent,
        host: !!(state && state.host)
      });
    })()`)
  );
  assert(busy.title.includes("另一个标签页"), "the second document explains the exclusive cell");
  assert(busy.text.includes("另一个标签页"), "the busy text names the other tab");
  assert(busy.host === false, "the refused document creates no host");

  await cdp.evaluate(`location.hash = "#/"`);
  await waitFor(cdp, "the first route releases the cell", `document.getElementById("cell").hidden === true`);
  await cdp.evaluate(`(() => {
    const frame = document.getElementById("lease-probe");
    frame.contentDocument.getElementById("cell-reload").click();
    return true;
  })()`);
  await waitFor(
    cdp,
    "the second document opens after the first one leaves",
    `(() => {
      const frame = document.getElementById("lease-probe");
      const win = frame && frame.contentWindow;
      return !!(win && win.__webCell && win.document.querySelector(".stage"));
    })()`,
    20_000
  );
  assert(
    await cdp.evaluate(`document.getElementById("lease-probe").contentWindow.__webCell.cell.link.peer === true`),
    "the second generation is connected to its own host and page link"
  );
});

it("does not block another cell from opening in another document", async () => {
  const other = await cdp.evaluate(`window.__softlet.createCell("other")`);
  assert(typeof other === "string" && other.length > 0 && other !== cellId, "createCell returns a different cell");
  await cdp.evaluate(`(() => {
    const frame = document.createElement("iframe");
    frame.id = "lease-other";
    frame.src = "/#/cell/${other}";
    document.body.appendChild(frame);
    return true;
  })()`);
  await waitFor(
    cdp,
    "another cell opens while the first cell is still open",
    `(() => {
      const frame = document.getElementById("lease-other");
      const win = frame && frame.contentWindow;
      return !!(win && win.__webCell && win.document.querySelector(".stage"));
    })()`,
    20_000
  );
  assert(
    await cdp.evaluate(`document.getElementById("lease-other").contentWindow.__webCell.cell.link.peer === true`),
    "the other cell gets its own link"
  );
});
