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

const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

it('recovers an open turn after a reload', async () => {
  await cdp.evaluate(`location.hash = "#/cell/${cellId}"`);
  await waitFor(cdp, "cell view for crash step", `!!window.__webCell && !!document.querySelector('.stage')`);
  const crashTurnStart = modelRequests.length;
  await cdp.evaluate(`window.__webCell.cell.send("跑一个长任务")`);
  await waitFor(
    cdp,
    "long tool call started",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/call" && String(r.data.arguments?.code ?? "").includes("30000")))()`
  );
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(cdp, "cell remounted after crash", `!!window.__webCell && !!document.querySelector('.stage')`);
  await waitFor(cdp, "crash turn settled", "window.__webCell && window.__webCell.cell.running === false");
  await waitFor(
    cdp,
    "crash turn finished",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "turn/interrupt" && r.data.reason === "crash"))()`
  );
  const crashState = JSON.parse(
    await cdp.evaluate(`(async () => {
      const records = await window.__webCell.cell.records();
      const interrupt = records.find((r) => r.type === "turn/interrupt");
      const resume = records.find((r) => r.type === "turn/resume" && r.data.mode === "auto" && r.data.reason === "crash");
      const toolNote = records.find(
        (r) => r.type === "message/tool" && r.data.isError === true && String(r.data.text).includes("结果未知")
      );
      const turnId = interrupt && interrupt.data.turnId;
      const done = records.some((r) => r.type === "turn/end" && r.data.status === "done" && r.data.turnId === turnId);
      return JSON.stringify({
        interrupt: interrupt ? interrupt.data.reason : "",
        interruptTurn: turnId,
        resume: resume ? resume.data.reason : "",
        resumeTurn: resume ? resume.data.turnId : "",
        toolNote: !!toolNote,
        done
      });
    })()`)
  );
  assert(crashState.interrupt === "crash", "an unclosed turn gets turn/interrupt {reason:crash}");
  assert(
    crashState.resume === "crash" && crashState.resumeTurn === crashState.interruptTurn,
    "the interrupted turn is auto-resumed with the same turnId"
  );
  assert(crashState.toolNote, "the unmatched tool call gets an 'unknown result' tool result");
  assert(crashState.done, "the resumed turn ends done");
  const sawNote = modelRequests
    .slice(crashTurnStart)
    .some((messages) => messages.some((m) => m.role === "tool" && String(m.content).includes("结果未知")));
  assert(sawNote, "the model receives the unknown-result note on resume");
});

it('admits pasted images and read_image into context and history', async () => {
  const pasted = await cdp.evaluate(`(() => {
    const textarea = document.querySelector(".composer textarea");
    if (!textarea) return "no textarea";
    const bytes = Uint8Array.from(atob(${JSON.stringify(pngBase64)}), (c) => c.charCodeAt(0));
    const file = new File([bytes], "dot.png", { type: "image/png" });
    const data = new DataTransfer();
    data.items.add(file);
    const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
    textarea.dispatchEvent(event);
    return "ok";
  })()`);
  assert(pasted === "ok", "the chat composer has a textarea for pasting");
  await waitFor(
    cdp,
    "pending image preview",
    `!!document.querySelector(".composer-image img") && document.querySelector(".composer-image img").getAttribute("src").startsWith("data:image/png;base64,")`
  );
  await cdp.evaluate(`(() => {
    const textarea = document.querySelector(".composer textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, "看图");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(cdp, "composer holds the prompt", `document.querySelector(".composer textarea").value === "看图"`);
  const beforeImageRequest = modelRequests.length;
  await cdp.evaluate(`document.querySelector(".composer-actions .send").click()`);
  await waitFor(
    cdp,
    "image answer recorded",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/assistant" && r.data.text === "看到了图片。"))()`
  );
  await waitFor(cdp, "image turn settled", "window.__webCell && window.__webCell.cell.running === false");
  const imageRequest = modelRequests.slice(beforeImageRequest).find((messages) =>
    messages.some(
      (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
    )
  );
  assert(imageRequest !== undefined, "the model request carries an image_url part");
  const imagePart = imageRequest
    .find((m) => m.role === "user" && Array.isArray(m.content))
    .content.find((part) => part.type === "image_url");
  assert(imagePart.image_url.url.startsWith("data:image/png;base64,"), "the image part is a data URL");
  const imageRecords = JSON.parse(
    await cdp.evaluate(`(async () => {
      const records = await window.__webCell.cell.records();
      const user = [...records].reverse().find((r) => r.type === "message/user" && Array.isArray(r.data.images));
      const ref = user?.data.images?.[0];
      let stored = -1;
      if (ref) {
        const root = await navigator.storage.getDirectory();
        let dir = root;
        for (const part of ["cells", ${JSON.stringify(cellId)}, "data", "attachments", "v1"]) {
          dir = await dir.getDirectoryHandle(part);
        }
        const handle = await dir.getFileHandle(ref.id.slice("sha256:".length));
        stored = (await handle.getFile()).size;
      }
      return JSON.stringify({
        id: ref?.id ?? "",
        mediaType: ref?.mediaType ?? "",
        bytes: ref?.bytes ?? 0,
        width: ref?.width ?? 0,
        height: ref?.height ?? 0,
        stored
      });
    })()`)
  );
  assert(/^sha256:[0-9a-f]{64}$/.test(imageRecords.id), "the user record references the image by content");
  assert(
    imageRecords.mediaType === "image/png" && imageRecords.width === 1 && imageRecords.height === 1,
    "the image ref records type and dimensions"
  );
  assert(imageRecords.stored === imageRecords.bytes && imageRecords.bytes > 0, "the bytes live under data/attachments/v1");
  await waitFor(
    cdp,
    "user bubble shows the pasted image",
    `!!document.querySelector(".msg-images img") && document.querySelector(".msg-images img").getAttribute("src").startsWith("data:image/png;base64,")`
  );
  const historyImage = await cdp.evaluate(`(async () => {
    const items = (await window.__webCell.cell.history()).items;
    const user = [...items].reverse().find((item) => item.kind === "user" && Array.isArray(item.images));
    return !!user && user.images[0].url.startsWith("data:image/png;base64,");
  })()`);
  assert(historyImage, "history projects the user images with a data url");

  const wroteProbeImage = await cdp.evaluate(`(async () => {
    const root = await navigator.storage.getDirectory();
    let dir = root;
    for (const part of ["cells", ${JSON.stringify(cellId)}]) dir = await dir.getDirectoryHandle(part);
    const handle = await dir.getFileHandle("probe-dot.png", { create: true });
    const writable = await handle.createWritable();
    await writable.write(Uint8Array.from(atob(${JSON.stringify(pngBase64)}), (c) => c.charCodeAt(0)));
    await writable.close();
    return "ok";
  })()`);
  assert(wroteProbeImage === "ok", "the probe writes a picture into the cell's OPFS tree");
  const beforeReadImage = modelRequests.length;
  await cdp.evaluate(`window.__webCell.cell.send("读图")`);
  await waitFor(
    cdp,
    "read_image answer recorded",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/assistant" && r.data.text === "看到了工具结果里的图片。"))()`
  );
  await waitFor(cdp, "read_image turn settled", "window.__webCell && window.__webCell.cell.running === false");
  const readImageRequest = modelRequests.slice(beforeReadImage).find((messages) =>
    messages.some(
      (m) =>
        m.role === "tool" &&
        Array.isArray(m.content) &&
        m.content.some((part) => part?.type === "image_url")
    )
  );
  assert(readImageRequest !== undefined, "the model request carries the read_image result as an image part");
  const readImageToolMessage = readImageRequest.find(
    (m) => m.role === "tool" && Array.isArray(m.content)
  );
  assert(
    readImageToolMessage.content.some(
      (part) => typeof part?.text === "string" && part.text.includes("已读取图片：probe-dot.png")
    ),
    "the tool message keeps the text that names the source image"
  );
  const readImageSchemas = modelToolSchemas.slice(beforeReadImage);
  assert(
    readImageSchemas.some(
      (tools) => Array.isArray(tools) && tools.some((tool) => tool?.function?.name === "read_image")
    ),
    "the model sees the read_image tool schema"
  );
  const readImageRecords = JSON.parse(
    await cdp.evaluate(`(async () => {
      const records = await window.__webCell.cell.records();
      const result = [...records].reverse().find((r) => r.type === "tool/result" && r.data.name === "read_image");
      const message = [...records].reverse().find((r) => r.type === "message/tool" && r.data.name === "read_image");
      return JSON.stringify({
        id: result?.data?.image?.id ?? "",
        mediaType: result?.data?.image?.mediaType ?? "",
        width: result?.data?.image?.width ?? 0,
        height: result?.data?.image?.height ?? 0,
        sourcePath: result?.data?.sourcePath ?? "",
        messageImage: message?.data?.image?.id ?? ""
      });
    })()`)
  );
  assert(readImageRecords.id === imageRecords.id, "the same bytes resolve to the same content address");
  assert(
    readImageRecords.mediaType === "image/png" &&
      readImageRecords.width === 1 &&
      readImageRecords.height === 1 &&
      readImageRecords.sourcePath === "probe-dot.png" &&
      readImageRecords.messageImage === readImageRecords.id,
    "tool/result and message/tool keep the image reference and source path"
  );
  const readImageHistory = await cdp.evaluate(`(async () => {
    const items = (await window.__webCell.cell.history()).items;
    const row = [...items].reverse().find(
      (item) => item.kind === "tool" && item.phase === "result" && item.name === "read_image"
    );
    return !!row && row.image?.url?.startsWith("data:image/png;base64,") && row.sourcePath === "probe-dot.png";
  })()`);
  assert(readImageHistory, "history projects the tool result picture with a data url and source path");

  await cdp.evaluate(`window.__webCell.cell.saveModel({ provider: "stub", baseURL: "http://127.0.0.1:${MODEL_PORT}", model: "textonly", reasoning: "auto", apiKeyEnv: "STUB_API_KEY", inputModalities: ["text"] })`);
  const beforeTextOnly = modelRequests.length;
  const beforeTextOnlyRecords = await cdp.evaluate(`(async () => (await window.__webCell.cell.records()).length)()`);
  await cdp.evaluate(`(async () => {
    const cell = window.__webCell.cell;
    const items = (await cell.history()).items;
    const user = [...items].reverse().find((item) => item.kind === "user" && Array.isArray(item.images));
    await cell.send("只看字", [{ id: user.images[0].id }]);
    return true;
  })()`);
  await waitFor(
    cdp,
    "text-only turn recorded",
    `(async () => (await window.__webCell.cell.records()).length > ${beforeTextOnlyRecords})()`
  );
  await waitFor(cdp, "text-only turn settled", "window.__webCell && window.__webCell.cell.running === false");
  const textOnlyRequest = modelRequests.slice(beforeTextOnly).find((messages) =>
    messages.some(
      (m) =>
        m.role === "user" &&
        Array.isArray(m.content) &&
        m.content.some((part) => typeof part?.text === "string" && part.text.includes("图片已省略"))
    )
  );
  assert(textOnlyRequest !== undefined, "a text-only route receives the omitted-image placeholder");
  assert(
    !textOnlyRequest.some(
      (m) => Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
    ),
    "a text-only route gets no image_url part"
  );

  const beforeTextOnlyReadImage = modelRequests.length;
  await cdp.evaluate(`window.__webCell.cell.send("读图")`);
  await waitFor(
    cdp,
    "text-only read_image answer recorded",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "message/assistant" && r.data.text === "看到了省略占位。"))()`
  );
  await waitFor(cdp, "text-only read_image turn settled", "window.__webCell && window.__webCell.cell.running === false");
  const textOnlyReadImageRequest = modelRequests.slice(beforeTextOnlyReadImage).find((messages) =>
    messages.some(
      (m) =>
        m.role === "tool" &&
        typeof m.content === "string" &&
        m.content.includes("已读取图片：probe-dot.png") &&
        m.content.includes("图片已省略")
    )
  );
  assert(
    textOnlyReadImageRequest !== undefined,
    "a text-only route receives the read_image placeholder instead of the picture"
  );
  assert(
    !textOnlyReadImageRequest.some(
      (m) => Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
    ),
    "a text-only read_image request carries no image_url part"
  );
  await cdp.evaluate(`window.__webCell.cell.followDefault()`);
});

it('exports the whole cell folder as a zip and imports it under a new id', async () => {
  await cdp.evaluate(`window.__webCell.cell.saveMaxFailures(4)`);
  const zipCheck = JSON.parse(
    await cdp.evaluate(`(async () => {
      const original = ${JSON.stringify(cellId)};
      const blob = await window.__softlet.exportCell(original, "probe");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) return JSON.stringify({ zipMagic: false });
      const file = new File([bytes], "probe.webcell.zip", { type: "application/zip" });
      const newId = await window.__softlet.importCell(file);
      const root = await navigator.storage.getDirectory();
      const cells = await root.getDirectoryHandle("cells");
      const dir = await cells.getDirectoryHandle(newId);
      const agent = JSON.parse(await (await (await dir.getFileHandle("agent.json")).getFile()).text());
      let stage = false;
      try {
        const src = await dir.getDirectoryHandle("src");
        const stageDir = await src.getDirectoryHandle("stage");
        stage = (await (await (await stageDir.getFileHandle("App.tsx")).getFile()).text()).length > 0;
      } catch {}
      let configPresent = false;
      try {
        configPresent = (await (await (await dir.getFileHandle("config.json")).getFile()).text()).length > 0;
      } catch {}
      let attachmentSize = -1;
      try {
        const data = await dir.getDirectoryHandle("data");
        const attachments = await data.getDirectoryHandle("attachments");
        const v1 = await attachments.getDirectoryHandle("v1");
        for await (const [, handle] of v1.entries()) {
          attachmentSize = (await handle.getFile()).size;
          break;
        }
      } catch {}
      let hasSession = false;
      try {
        const data = await dir.getDirectoryHandle("data");
        const sessions = await data.getDirectoryHandle("sessions");
        for await (const [, handle] of sessions.entries()) {
          if (handle.kind === "directory") hasSession = true;
        }
      } catch {}
      await window.__softlet.deleteCell(newId);
      return JSON.stringify({
        zipMagic: true,
        size: bytes.length,
        newId,
        original,
        idRewritten: agent.id === newId,
        name: agent.name,
        stage,
        configPresent,
        attachmentSize,
        hasSession
      });
    })()`)
  );
  assert(zipCheck.zipMagic && zipCheck.size > 1000, "export produces a zip blob of the whole cell");
  assert(zipCheck.newId !== zipCheck.original, "import mints a new cell id");
  assert(zipCheck.idRewritten && String(zipCheck.name).endsWith("(copy)"), "the imported agent.json carries the new id and copy name");
  assert(zipCheck.stage, "the zip carries the cell's source tree");
  assert(zipCheck.configPresent, "the zip carries config.json");
  assert(zipCheck.hasSession, "the zip carries the cell's sessions");
  assert(zipCheck.attachmentSize > 0, "binary attachments survive the zip round-trip");
});
