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
  env = await createEnv({ createCell: false, openCell: false });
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

it('creates, opens and configures a cell without leaving the homepage', async () => {
  const createdId = await cdp.evaluate(`window.__softlet.createCell("probe")`);
  assert(typeof createdId === "string" && createdId.length > 0, "createCell returns the new cell id");
  cellId = createdId;
  env.setCellId(createdId);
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
  await waitFor(cdp, "host/page link connected", "window.__webCell?.cell?.link?.peer === true");
  assert(
    await cdp.evaluate(
      `(() => { const link = window.__webCell.cell.link; return typeof link.post === "function" && typeof link.onMessage === "function" && typeof link.onPeer === "function"; })()`
    ),
    "the page receives the runtime-owned link"
  );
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
  cellId = createdId;
  const toolNames = await cdp.evaluate(`JSON.stringify([...window.__webCell.cell.tools.byName.keys()].sort())`);
  assert(
    toolNames === JSON.stringify(["apply", "deps", "js", "read_image", "test", "verify"]),
    "the cell exposes js/read_image/apply/deps/verify/test"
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
});

it('writes the page on apply and offers the in-place update', async () => {
  await cdp.evaluate(`window.__probePageMarker = "kept-across-page-update"`);
  await cdp.evaluate(`window.__probeOldPageLink = window.__webCell.cell.link`);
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
  await waitFor(
    cdp,
    "the new page generation has its own link",
    `window.__webCell.cell.link !== window.__probeOldPageLink && window.__webCell.cell.link.peer === true`
  );
  assert(
    await cdp.evaluate(`window.__probeOldPageLink.peer === false && window.__probeOldPageLink.post("stale") === false`),
    "the previous page generation's link is detached"
  );
  assert(
    await cdp.evaluate(`window.__probePageMarker === "kept-across-page-update"`),
    "an in-place page update does not reload the document"
  );
  await waitFor(cdp, "turn 1 settled", "window.__webCell && window.__webCell.cell.running === false");
  const turn1Done = await cdp.evaluate(`(async () => (await window.__webCell.cell.records()).some(r => r.type === "message/assistant" && r.data.text === "完成。"))()`);
  assert(turn1Done, "final assistant text is recorded in the session");
  await waitFor(cdp, "update prompt cleared", `!document.querySelector(".cell-stale button")`);
});

it('swaps the host and resumes the turn with the new tool', async () => {
  const hostRequestsBefore = modelRequests.length;
  await cdp.evaluate(`window.__probeHostMarker = "kept-across-host-swap"`);
  await cdp.evaluate(`window.__probeHostLink = window.__webCell.cell.link; window.__probeHostLinkPeers = []; window.__webCell.cell.link.onPeer((peer) => window.__probeHostLinkPeers.push(peer))`);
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
  const hostLink = JSON.parse(
    await cdp.evaluate(`JSON.stringify({
      same: window.__webCell.cell.link === window.__probeHostLink,
      peer: window.__webCell.cell.link.peer,
      peers: window.__probeHostLinkPeers
    })`)
  );
  assert(hostLink.same && hostLink.peer === true, "a host generation swap keeps the page's link end");
  assert(JSON.stringify(hostLink.peers) === JSON.stringify([true, false, true]), "a host generation swap resets the peer connection");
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
});

it('runs js in a Worker with native OPFS access', async () => {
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
});

it('keeps the old page when the build fails', async () => {
  await cdp.evaluate(`window.__webCell.cell.send("写坏页面")`);
  await waitFor(cdp, "turn 3 settled", "window.__webCell && window.__webCell.cell.running === false && !document.body.textContent.includes('正在运行')", 60000);
  await waitFor(
    cdp,
    "apply failure recorded",
    `(async () => (await window.__webCell.cell.records()).some(r => r.type === "tool/result" && r.data.name === "apply" && r.data.ok === false && String(r.data.preview).includes("构建失败")))()`
  );
  const stageAfterBreak = await cdp.evaluate(`document.querySelector(".stage").textContent`);
  assert(stageAfterBreak.includes("Hello from the cell"), "stage still renders the last good generation");
});

it('repairs the page and writes it again', async () => {
  await cdp.evaluate(`window.__webCell.cell.send("修好页面")`);
  await waitFor(cdp, "turn 4 settled", "window.__webCell && window.__webCell.cell.running === false");
  await waitFor(
    cdp,
    "stage repaired",
    `document.querySelector(".stage") && document.querySelector(".stage").textContent.includes("Hello from the cell")`
  );
});

it('keeps the source, session and stage across a reload', async () => {
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(cdp, "cell remounted", "!!window.__webCell && !!document.querySelector('.stage')");
  await waitFor(
    cdp,
    "stage after reload",
    `document.querySelector(".stage").textContent.includes("Hello from the cell")`
  );
  const reloaded = await cdp.evaluate(`(async () => (await window.__webCell.cell.history()).items.some(item => item.kind === "user" && item.text === "把页面改成 hello"))()`);
  assert(reloaded, "session history survived the reload");
});
