import { afterAll, beforeAll, it } from "vitest";
import { assert, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

let env;
let cdp;
let cellId = "";

beforeAll(async () => {
  env = await createEnv();
  cellId = env.cellId;
  cdp = env.cdp;
});

afterAll(async () => {
  await env?.close();
});

const rowExpr = (name) =>
  `[...document.querySelectorAll("#file-list tr.file-row")].some((row) => row.dataset.name === ${JSON.stringify(name)})`;
const crumbExpr = (path) =>
  `!!document.querySelector('#file-breadcrumb [data-dir-path="${path.replace(/"/g, '\\"')}"][aria-current="page"]')`;

const rowSelectedExpr = (name) =>
  `(() => {
    const row = [...document.querySelectorAll("#file-list tr.file-row")].find((item) => item.dataset.name === ${JSON.stringify(name)});
    return row?.getAttribute("aria-selected") === "true";
  })()`;

async function root() {
  await cdp.evaluate(`(() => {
    const mode = document.getElementById("file-select-mode");
    if (mode !== null && mode.getAttribute("aria-pressed") === "true") mode.click();
    location.hash = "#/files";
    return true;
  })()`);
  await waitFor(
    cdp,
    "files root",
    `!!document.getElementById("files-page") && !document.getElementById("file-listing").hidden && ${crumbExpr("")}`
  );
}

async function waitForRow(name, present = true) {
  await waitFor(
    cdp,
    `${present ? "row" : "no row"} ${name}`,
    `${present ? "" : "!"}${rowExpr(name)}`
  );
}

async function submitName(value) {
  await waitFor(cdp, "name dialog", `!!document.querySelector("dialog.site-dialog[open] input[type='text']")`);
  await cdp.evaluate(`(() => {
    const dialog = document.querySelector("dialog.site-dialog[open]");
    const input = dialog.querySelector("input");
    input.value = ${JSON.stringify(value)};
    dialog.querySelector('button[type="submit"]').click();
    return true;
  })()`);
}

async function createFolder(name) {
  await cdp.evaluate(`document.getElementById("file-new-folder").click()`);
  await submitName(name);
  await waitForRow(name);
}

async function clickRow(name) {
  await waitForRow(name);
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll("#file-list tr.file-row")].find((item) => item.dataset.name === ${JSON.stringify(name)});
    row.click();
    return true;
  })()`);
}

async function openRow(name) {
  await clickRow(name);
}

async function enterDir(name) {
  await clickRow(name);
  await waitFor(cdp, `directory ${name}`, crumbExpr(name));
}

async function setSelectionMode(active) {
  const wanted = active ? "true" : "false";
  await cdp.evaluate(`(() => {
    const mode = document.getElementById("file-select-mode");
    if (mode.getAttribute("aria-pressed") !== ${JSON.stringify(wanted)}) mode.click();
    return true;
  })()`);
  await waitFor(cdp, `selection mode ${wanted}`, `document.getElementById("file-select-mode").getAttribute("aria-pressed") === ${JSON.stringify(wanted)}`);
}

async function selectRow(name) {
  await clickRow(name);
  await waitFor(cdp, `row ${name} selected`, rowSelectedExpr(name));
}

async function uploadFiles(files) {
  await cdp.evaluate(`(() => {
    const input = document.getElementById("file-upload-input");
    const transfer = new DataTransfer();
    for (const spec of ${JSON.stringify(files)}) {
      transfer.items.add(new File([new Uint8Array(spec.bytes)], spec.name, { type: "application/octet-stream" }));
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
}

async function bytesAt(path) {
  return await cdp.evaluate(`(async () => {
    let dir = await navigator.storage.getDirectory();
    for (const part of ${JSON.stringify(path.slice(0, -1))}) dir = await dir.getDirectoryHandle(part);
    const handle = await dir.getFileHandle(${JSON.stringify(path[path.length - 1])});
    return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
  })()`);
}

async function textAt(path) {
  return await cdp.evaluate(`(async () => {
    let dir = await navigator.storage.getDirectory();
    for (const part of ${JSON.stringify(path.slice(0, -1))}) dir = await dir.getDirectoryHandle(part);
    const handle = await dir.getFileHandle(${JSON.stringify(path[path.length - 1])});
    return await (await handle.getFile()).text();
  })()`);
}

async function existsAt(path) {
  return await cdp.evaluate(`(async () => {
    try {
      let dir = await navigator.storage.getDirectory();
      for (const part of ${JSON.stringify(path.slice(0, -1))}) dir = await dir.getDirectoryHandle(part);
      try { await dir.getDirectoryHandle(${JSON.stringify(path[path.length - 1])}); return true; }
      catch (error) {
        if (error.name !== "TypeMismatchError") throw error;
        await dir.getFileHandle(${JSON.stringify(path[path.length - 1])});
        return true;
      }
    } catch {
      return false;
    }
  })()`);
}

it("creates folders and text files by name and deletes a folder recursively", async () => {
  await root();
  await createFolder("fm-notes");
  await enterDir("fm-notes");
  await createFolder("fm-sub");

  await cdp.evaluate(`document.getElementById("file-new").click()`);
  await submitName("fm-note.txt");
  await waitFor(cdp, "new file opens", `!document.getElementById("file-view").hidden && !document.getElementById("file-editor").hidden`);
  await cdp.evaluate(`(() => {
    const editor = document.getElementById("file-editor");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(editor, "hello from the file manager\\n");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("file-save").click();
    return true;
  })()`);
  await waitFor(
    cdp,
    "new file saved",
    `document.getElementById("file-state").textContent === "已保存"`
  );
  assert((await textAt(["fm-notes", "fm-note.txt"])) === "hello from the file manager\n", "a named file is created and saved in the current directory");
  await cdp.evaluate(`document.getElementById("file-back").click()`);
  await waitFor(cdp, "back in fm-notes", `!document.getElementById("file-listing").hidden && ${crumbExpr("fm-notes")}`);
  await waitForRow("fm-sub");

  await root();
  await waitForRow("fm-notes");
  await setSelectionMode(true);
  await selectRow("fm-notes");
  await waitFor(cdp, "selection bar", `!document.getElementById("file-selection-bar").hidden`);
  await cdp.evaluate(`document.getElementById("file-selection-delete").click()`);
  await waitFor(cdp, "delete confirmation", `!!document.querySelector(".site-dialog[open] button[value='confirm']")`);
  await cdp.evaluate(`document.querySelector(".site-dialog[open] button[value='confirm']").click()`);
  await waitForRow("fm-notes", false);
  assert((await existsAt(["fm-notes"])) === false, "deleting a folder removes its descendants");
  assert((await existsAt(["fm-notes", "fm-note.txt"])) === false, "the nested file is gone with its folder");
});

it("opens rows on a single click and only selects inside selection mode", async () => {
  await root();
  await createFolder("fm-click-dir");
  await uploadFiles([{ name: "fm-click.txt", bytes: Array.from(new TextEncoder().encode("click\n")) }]);
  await waitForRow("fm-click.txt");
  assert(
    await cdp.evaluate(`!document.getElementById("file-tree") && !document.getElementById("file-drawer-open")`),
    "the permanent directory tree and its drawer entry are gone"
  );
  assert(
    await cdp.evaluate(`getComputedStyle(document.querySelector("#file-list .file-col-check")).display === "none"`),
    "row checkboxes are hidden outside selection mode"
  );

  await clickRow("fm-click.txt");
  await waitFor(
    cdp,
    "single click opens the file",
    `!document.getElementById("file-view").hidden && document.getElementById("file-title").textContent === "fm-click.txt"`
  );
  assert(
    await cdp.evaluate(`document.getElementById("file-select-mode").hidden`),
    "the selection-mode entry is hidden while viewing a file"
  );
  await cdp.evaluate(`document.getElementById("file-back").click()`);
  await waitFor(cdp, "back at root after single click", `!document.getElementById("file-listing").hidden && ${crumbExpr("")}`);

  await clickRow("fm-click-dir");
  await waitFor(cdp, "single click opens the directory", crumbExpr("fm-click-dir"));
  await cdp.evaluate(`document.querySelector('#file-breadcrumb [data-dir-path=""]').click()`);
  await waitFor(cdp, "back at root via the breadcrumb", `!document.getElementById("file-listing").hidden && ${crumbExpr("")}`);

  await setSelectionMode(true);
  await waitFor(
    cdp,
    "selection checkboxes visible",
    `getComputedStyle(document.querySelector("#file-list .file-col-check")).display !== "none"`
  );
  await selectRow("fm-click-dir");
  assert(
    await cdp.evaluate(`${crumbExpr("")} && ${rowExpr("fm-click.txt")}`),
    "clicking a folder in selection mode selects it without entering"
  );
  await clickRow("fm-click.txt");
  await waitFor(cdp, "multi selection", `document.getElementById("file-selection-count").textContent === "已选 2 项"`);
  assert(
    await cdp.evaluate(`!document.getElementById("file-listing").hidden`),
    "clicking a file in selection mode toggles selection instead of opening it"
  );
  await setSelectionMode(false);
  await waitFor(
    cdp,
    "selection mode exit",
    `getComputedStyle(document.querySelector("#file-list .file-col-check")).display === "none" && document.getElementById("file-select-mode").getAttribute("aria-pressed") === "false"`
  );
  assert(
    await cdp.evaluate(`![...document.querySelectorAll("#file-list tr.file-row")].some((row) => row.getAttribute("aria-selected") === "true")`),
    "leaving selection mode clears the selected rows"
  );
});

it("handles window and list resize events without runtime errors", async () => {
  await root();
  const before = cdp.events.length;
  await cdp.evaluate(`(() => {
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("scroll"));
    return true;
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const failures = cdp.events
    .slice(before)
    .filter((entry) => entry.startsWith("exception:") || entry.startsWith("console.error"));
  assert(failures.length === 0, `resize events produce no runtime errors: ${failures.join(" | ")}`);
});

it("uploads binary bytes unchanged, never opens them as text, and downloads them unchanged", async () => {
  await root();
  const zip = [0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x01, 0x02, 0x0a, 0x0d, 0x00];
  await uploadFiles([{ name: "fm-probe.zip", bytes: zip }]);
  await waitForRow("fm-probe.zip");
  assert(JSON.stringify(await bytesAt(["fm-probe.zip"])) === JSON.stringify(zip), "uploaded zip bytes match the source exactly");
  assert(
    await cdp.evaluate(`document.getElementById("file-view").hidden && document.getElementById("file-editor").hidden`),
    "uploading does not open the file or a text editor"
  );

  await openRow("fm-probe.zip");
  await waitFor(
    cdp,
    "binary file view",
    `!document.getElementById("file-view").hidden && !document.getElementById("file-info").hidden && document.getElementById("file-editor").hidden`
  );
  assert(await cdp.evaluate(`document.getElementById("file-save").disabled`), "binary files cannot be saved from a text editor");

  await cdp.evaluate(`(() => {
    window.__fmBlobs = [];
    window.__fmOriginalCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      window.__fmBlobs.push(blob);
      return window.__fmOriginalCreateObjectURL.call(URL, blob);
    };
    return true;
  })()`);
  await cdp.evaluate(`document.getElementById("file-download").click()`);
  await waitFor(cdp, "download blob", `window.__fmBlobs.length === 1`);
  const downloaded = await cdp.evaluate(`(async () => Array.from(new Uint8Array(await window.__fmBlobs[0].arrayBuffer())))()`);
  assert(JSON.stringify(downloaded) === JSON.stringify(zip), "downloading returns the original bytes, not decoded text");
  await cdp.evaluate(`(() => {
    URL.createObjectURL = window.__fmOriginalCreateObjectURL;
    delete window.__fmOriginalCreateObjectURL;
    delete window.__fmBlobs;
    return true;
  })()`);

  await cdp.evaluate(`document.getElementById("file-back").click()`);
  await waitFor(cdp, "back at root", `!document.getElementById("file-listing").hidden && ${crumbExpr("")}`);

  await uploadFiles([{ name: "fm-probe.zip", bytes: zip }]);
  await waitFor(cdp, "upload conflict dialog", `!!document.querySelector("dialog.site-dialog[open] fieldset")`);
  const conflict = JSON.parse(
    await cdp.evaluate(`(() => {
      const dialog = document.querySelector("dialog.site-dialog[open]");
      return JSON.stringify({
        textInputs: dialog.querySelectorAll("input[type='text']").length,
        values: [...dialog.querySelectorAll("input[type='radio']")].map((radio) => radio.value),
        checked: dialog.querySelector("input[type='radio']:checked")?.value ?? ""
      });
    })()`)
  );
  assert(conflict.textInputs === 0, "an upload conflict asks for a policy, not for a path");
  assert(conflict.checked === "keep-both", "the default upload conflict policy keeps both files");
  assert(conflict.values.includes("keep-both") && conflict.values.includes("skip"), "the conflict dialog offers the documented policies");
  await cdp.evaluate(`document.querySelector("dialog.site-dialog[open] button[type='submit']").click()`);
  await waitForRow("fm-probe (2).zip");
  assert(JSON.stringify(await bytesAt(["fm-probe.zip"])) === JSON.stringify(zip), "keeping both leaves the existing file untouched");
  assert(JSON.stringify(await bytesAt(["fm-probe (2).zip"])) === JSON.stringify(zip), "the renamed copy has the same bytes");
});

it("preserves BOM and CRLF when editing text, and does not treat arbitrary UTF-8 bytes as an error", async () => {
  await root();
  const bomText = [0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0x0a];
  await uploadFiles([{ name: "fm-bom.txt", bytes: bomText }]);
  await waitForRow("fm-bom.txt");
  await openRow("fm-bom.txt");
  await waitFor(
    cdp,
    "bom text editor",
    `!document.getElementById("file-view").hidden && !document.getElementById("file-editor").hidden && document.getElementById("file-editor").value === "a\\nb\\n"`
  );
  await cdp.evaluate(`(() => {
    const editor = document.getElementById("file-editor");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(editor, "a\\nb\\nc\\n");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("file-save").click();
    return true;
  })()`);
  await waitFor(cdp, "bom file saved", `document.getElementById("file-state").textContent === "已保存"`);
  assert(
    JSON.stringify(await bytesAt(["fm-bom.txt"])) === JSON.stringify([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0x0a, 0x63, 0x0d, 0x0a]),
    "saving keeps the UTF-8 BOM and CRLF line endings"
  );
  await cdp.evaluate(`document.getElementById("file-back").click()`);
  await waitFor(cdp, "back at root", `!document.getElementById("file-listing").hidden && ${crumbExpr("")}`);
});

it("shows the directory listing for a cell route and keeps the deep link to a virtual machine config", async () => {
  await cdp.evaluate(`location.hash = "#/files/cells/${cellId}"`);
  await waitFor(
    cdp,
    "cell directory listing",
    `!document.getElementById("file-listing").hidden && !!document.querySelector('#file-breadcrumb [data-dir-path="cells/${cellId}"][aria-current="page"]')`
  );
  assert(await cdp.evaluate(`${rowExpr("agent.json")}`), "a cell deep link opens the directory listing with its files");
  await cdp.evaluate(`location.hash = "#/files/config/AGENTS.md"`);
  await waitFor(
    cdp,
    "virtual config editor",
    `!document.getElementById("file-view").hidden && !document.getElementById("file-editor").hidden && document.getElementById("file-title").textContent === "AGENTS.md"`
  );
});

it("renames an entry and moves it with cut and paste, with no path input", async () => {
  await root();
  await createFolder("fm-move");
  await uploadFiles([{ name: "fm-move-me.txt", bytes: Array.from(new TextEncoder().encode("move me\n")) }]);
  await waitForRow("fm-move-me.txt");

  await setSelectionMode(true);
  await selectRow("fm-move-me.txt");
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll("#file-list tr.file-row")].find((item) => item.dataset.name === "fm-move-me.txt");
    row.querySelector(".file-row-menu-button").click();
    return true;
  })()`);
  await waitFor(cdp, "row menu", `!document.getElementById("file-row-menu").hidden`);
  await cdp.evaluate(`document.querySelector('#file-row-menu [data-row-menu-action="rename"]').click()`);
  await submitName("fm-moved.txt");
  await waitForRow("fm-moved.txt");
  await waitForRow("fm-move-me.txt", false);
  assert((await textAt(["fm-moved.txt"])) === "move me\n", "rename keeps the file bytes");
  await waitFor(cdp, "renamed row stays selected", rowSelectedExpr("fm-moved.txt"));

  await cdp.evaluate(`document.getElementById("file-selection-cut").click()`);
  await waitFor(cdp, "paste available", `!document.getElementById("file-paste").hidden`);
  await setSelectionMode(false);
  await enterDir("fm-move");
  await waitFor(cdp, "paste into target", `!document.getElementById("file-paste").hidden`);
  await cdp.evaluate(`document.getElementById("file-paste").click()`);
  await waitForRow("fm-moved.txt");
  assert((await existsAt(["fm-move", "fm-moved.txt"])) === true, "paste moves the cut entry into the current directory");
  assert((await existsAt(["fm-moved.txt"])) === false, "the cut entry leaves its source directory");
});

it("detects a file changed while open and lets the user overwrite after confirmation", async () => {
  await root();
  await uploadFiles([{ name: "fm-conflict.txt", bytes: Array.from(new TextEncoder().encode("one\n")) }]);
  await waitForRow("fm-conflict.txt");
  await openRow("fm-conflict.txt");
  await waitFor(cdp, "conflict file editor", `!document.getElementById("file-editor").hidden`);
  await cdp.evaluate(`(() => {
    const editor = document.getElementById("file-editor");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(editor, "two\\n");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await cdp.evaluate(`(async () => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle("fm-conflict.txt");
    const writable = await handle.createWritable();
    await writable.write("external\\n");
    await writable.close();
    return true;
  })()`);
  await cdp.evaluate(`document.getElementById("file-save").click()`);
  await waitFor(cdp, "external modification dialog", `!!document.querySelector("dialog.site-dialog[open] fieldset")`);
  const values = await cdp.evaluate(
    `[...document.querySelectorAll("dialog.site-dialog[open] input[type='radio']")].map((radio) => radio.value)`
  );
  assert(values.includes("overwrite") && values.includes("reload"), "external changes offer overwrite or reload");
  await cdp.evaluate(`document.querySelector("dialog.site-dialog[open] button[type='submit']").click()`);
  await waitFor(cdp, "overwritten file saved", `document.getElementById("file-state").textContent === "已保存"`);
  assert((await textAt(["fm-conflict.txt"])) === "two\n", "confirming overwrite saves the editor content");
});

it("uploads a dropped file and a folder selection into the current directory", async () => {
  await root();
  await cdp.evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["dropped\\n"], "fm-drop.txt", { type: "text/plain" }));
    const target = document.getElementById("file-list-wrap");
    target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    return true;
  })()`);
  await waitForRow("fm-drop.txt");
  assert((await textAt(["fm-drop.txt"])) === "dropped\n", "dropping a file uploads its bytes into the current directory");

  await cdp.evaluate(`(() => {
    const input = document.getElementById("file-upload-folder-input");
    const transfer = new DataTransfer();
    const add = (path, text) => {
      const file = new File([text], path.split("/").pop());
      Object.defineProperty(file, "webkitRelativePath", { value: path });
      transfer.items.add(file);
    };
    add("fm-folder/a.txt", "A");
    add("fm-folder/deep/b.txt", "B");
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await waitForRow("fm-folder");
  assert((await textAt(["fm-folder", "a.txt"])) === "A", "folder upload writes the top-level file");
  assert((await textAt(["fm-folder", "deep", "b.txt"])) === "B", "folder upload recreates nested directories");
});

it("previews a raster image read-only without a text editor", async () => {
  await root();
  const png = Array.from(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    )
  );
  await uploadFiles([{ name: "fm-pixel.png", bytes: png }]);
  await waitForRow("fm-pixel.png");
  assert(await cdp.evaluate(`document.getElementById("file-view").hidden === true`), "uploading an image does not open it");
  await openRow("fm-pixel.png");
  await waitFor(
    cdp,
    "image preview",
    `!document.getElementById("file-info").hidden && !!document.querySelector("#file-info img.file-preview") && document.getElementById("file-editor").hidden`
  );
  await waitFor(cdp, "image decoded", `document.querySelector("#file-info img.file-preview").naturalWidth > 0`);
  assert(await cdp.evaluate(`document.getElementById("file-save").disabled`), "the image preview has no save action");
  assert(JSON.stringify(await bytesAt(["fm-pixel.png"])) === JSON.stringify(png), "image bytes are unchanged by previewing");
  await cdp.evaluate(`document.getElementById("file-back").click()`);
  await waitFor(cdp, "back at root after image", `!document.getElementById("file-listing").hidden && ${crumbExpr("")}`);
});

it("moves a row by dragging it onto a directory", async () => {
  await root();
  await createFolder("fm-drag-dest");
  await uploadFiles([{ name: "fm-drag.txt", bytes: Array.from(new TextEncoder().encode("drag me\n")) }]);
  await waitForRow("fm-drag.txt");
  await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll("#file-list tr.file-row")].find((item) => item.dataset.name === "fm-drag.txt");
    const destination = [...document.querySelectorAll("#file-list tr.file-row")].find((item) => item.dataset.name === "fm-drag-dest");
    const transfer = new DataTransfer();
    row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    destination.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    destination.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    row.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    return true;
  })()`);
  await waitForRow("fm-drag.txt", false);
  await enterDir("fm-drag-dest");
  await waitForRow("fm-drag.txt");
  assert((await textAt(["fm-drag-dest", "fm-drag.txt"])) === "drag me\n", "drag move keeps the file bytes in the destination");
  assert((await existsAt(["fm-drag.txt"])) === false, "the dragged row leaves its source directory");
});

it("downloads a selected folder as a zip archive", async () => {
  await root();
  await createFolder("fm-zip");
  await enterDir("fm-zip");
  await uploadFiles([{ name: "inside.txt", bytes: Array.from(new TextEncoder().encode("zipped\n")) }]);
  await waitForRow("inside.txt");
  await root();
  await waitForRow("fm-zip");
  await setSelectionMode(true);
  await selectRow("fm-zip");
  await cdp.evaluate(`(() => {
    window.__fmZipBlobs = [];
    window.__fmOriginalCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      window.__fmZipBlobs.push(blob);
      return window.__fmOriginalCreateObjectURL.call(URL, blob);
    };
    return true;
  })()`);
  await cdp.evaluate(`document.getElementById("file-selection-download").click()`);
  await waitFor(cdp, "folder zip blob", `window.__fmZipBlobs.length === 1`);
  const zipEntries = JSON.parse(
    await cdp.evaluate(`(async () => {
      const { readZip } = await import("/zip.js");
      const bytes = new Uint8Array(await window.__fmZipBlobs[0].arrayBuffer());
      return JSON.stringify([...await readZip(bytes)].map(([path, data]) => [path, new TextDecoder().decode(data)]));
    })()`)
  );
  assert(
    JSON.stringify(zipEntries) === JSON.stringify([["fm-zip/inside.txt", "zipped\n"]]),
    "downloading a folder produces a zip with its relative files and bytes"
  );
  await cdp.evaluate(`(() => {
    URL.createObjectURL = window.__fmOriginalCreateObjectURL;
    delete window.__fmOriginalCreateObjectURL;
    window.__fmZipBlobs = [];
    return true;
  })()`);
});

it("sorts by size and refreshes the listing when the window regains focus", async () => {
  await root();
  await uploadFiles([
    { name: "fm-size-a.txt", bytes: Array.from(new TextEncoder().encode("A")) },
    { name: "fm-size-b.txt", bytes: Array.from(new TextEncoder().encode("BBBBBBBBBB")) }
  ]);
  await waitForRow("fm-size-a.txt");
  await waitForRow("fm-size-b.txt");
  await cdp.evaluate(`(() => {
    const select = document.getElementById("file-sort");
    select.value = "size";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  const order = await cdp.evaluate(
    `[...document.querySelectorAll("#file-list tr.file-row")].map((row) => row.dataset.name)`
  );
  assert(order.indexOf("fm-size-b.txt") < order.indexOf("fm-size-a.txt"), "sorting by size puts the larger file first");

  await cdp.evaluate(`(async () => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle("fm-external.txt", { create: true });
    const writable = await handle.createWritable();
    await writable.write("added elsewhere\\n");
    await writable.close();
    window.dispatchEvent(new Event("focus"));
    return true;
  })()`);
  await waitForRow("fm-external.txt");
});

it("falls back to the parent when the current directory disappears", async () => {
  await root();
  await createFolder("fm-vanish");
  await enterDir("fm-vanish");
  await cdp.evaluate(`(async () => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry("fm-vanish", { recursive: true });
    document.getElementById("file-refresh").click();
    return true;
  })()`);
  await waitFor(
    cdp,
    "listing falls back to the parent",
    `!document.getElementById("file-listing").hidden && ${crumbExpr("")}`
  );
  assert(await cdp.evaluate(`!${rowExpr("fm-vanish")}`), "the vanished directory is no longer listed");
});
