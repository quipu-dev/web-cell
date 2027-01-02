import { afterAll, beforeAll, it } from "vitest";
import { assert, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

let env;
let cdp;
let modelRequests;

beforeAll(async () => {
  env = await createEnv();
  cdp = env.cdp;
  modelRequests = env.model.requests;
});

afterAll(async () => {
  await env?.close();
});

it("lists a session in an unknown format without opening or modifying it", async () => {
  const state = JSON.parse(
    await cdp.evaluate(`(async () => {
      const cell = window.__webCell.cell;
      await cell.newSession();
      const foreign = "sess-foreign-" + Date.now();
      const path = "data/sessions/" + foreign + "/session.jsonl";
      const raw =
        JSON.stringify({ type: "session", format: "format-from-another-build", id: foreign, instanceId: cell.cellId, createdAt: 1 }) + "\\n" +
        JSON.stringify({ type: "message/user", seq: 1, time: 2, data: { text: "kept" } }) + "\\n";
      await cell.vfs.writeText(path, raw);
      const summary = (await cell.listSessions()).find((entry) => entry.id === foreign);
      let selectError = "";
      try {
        await cell.selectSession(foreign);
      } catch (error) {
        selectError = error && error.message ? error.message : String(error);
      }
      return JSON.stringify({ summary, selectError, intact: (await cell.vfs.readText(path)) === raw });
    })()`)
  );
  assert(
    state.summary?.state === "unreadable-format" && state.summary?.format === "format-from-another-build",
    "the session list reports an unknown format instead of hiding it"
  );
  assert(state.selectError.includes("读不了"), "an unknown-format session cannot be opened");
  assert(state.intact, "the unknown-format file is not modified");
});

it("stops automatic resume at the budget and leaves the turn for manual continue", async () => {
  const before = modelRequests.length;
  await cdp.evaluate(`(async () => {
    const cell = window.__webCell.cell;
    const id = await cell.newSession();
    const path = "data/sessions/" + id + "/session.jsonl";
    const raw = await cell.vfs.readText(path);
    const existing = raw.trim().split("\\n").slice(1).map((line) => JSON.parse(line));
    let seq = 0;
    for (const record of existing) if (typeof record.seq === "number" && record.seq > seq) seq = record.seq;
    const now = Date.now();
    const records = [
      ["turn/start", { turnId: "t-limit", text: "写" }],
      ["turn/end", { turnId: "t-limit", status: "interrupted", reason: "crash" }],
      ["turn/resume", { turnId: "t-limit", mode: "auto", reason: "crash" }],
      ["turn/end", { turnId: "t-limit", status: "interrupted", reason: "crash" }],
      ["turn/resume", { turnId: "t-limit", mode: "auto", reason: "crash" }],
      ["turn/end", { turnId: "t-limit", status: "interrupted", reason: "crash" }]
    ];
    const lines = records.map(([type, data]) => JSON.stringify({ type, seq: ++seq, time: now, data }));
    await cell.vfs.writeText(path, raw + lines.join("\\n") + "\\n");
    return id;
  })()`);
  await cdp.send("Page.reload", { ignoreCache: true });
  await waitFor(cdp, "cell remounted for resume budget", "!!window.__webCell && !!document.querySelector('.stage')");
  await waitFor(
    cdp,
    "resume budget recorded",
    `(async () => {
      const records = await window.__webCell.cell.records();
      return records.some((r) => r.type === "turn/abandon" && r.data.reason === "limit") &&
        records.some((r) => r.type === "message/notice" && String(r.data.text).includes("自动续跑已停止")) &&
        window.__webCell.cell.running === false;
    })()`
  );
  const afterLimit = JSON.parse(
    await cdp.evaluate(`(async () => {
      const records = await window.__webCell.cell.records();
      return JSON.stringify({
        autoResumes: records.filter((r) => r.type === "turn/resume" && r.data.mode === "auto").length,
        manualResumes: records.filter((r) => r.type === "turn/resume" && r.data.mode === "manual").length
      });
    })()`)
  );
  assert(afterLimit.autoResumes === 2, "automatic resume stops after two continuations");
  assert(modelRequests.length === before, "no model request was made for the exhausted automatic resume");
  const resumed = await cdp.evaluate(`window.__webCell.cell.continueTurn()`);
  assert(resumed === true, "the stopped turn can be continued by hand");
  await waitFor(
    cdp,
    "manual resume recorded",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "turn/resume" && r.data.mode === "manual" && r.data.reason === "limit"))()`
  );
  await waitFor(cdp, "manual resume settled", "window.__webCell && window.__webCell.cell.running === false");
  assert(modelRequests.length > before, "the manual continuation makes a model request");
});

it("keeps the session's frozen prompt after the host rebuilds with a newer prompt", async () => {
  await waitFor(cdp, "quiescent before prompt check", "window.__webCell && window.__webCell.cell.running === false");
  const applied = JSON.parse(
    await cdp.evaluate(`(async () => {
      const cell = window.__webCell.cell;
      const path = "src/host/prompt.ts";
      const text = await cell.vfs.readText(path);
      if (!text.includes("你是这个软件细胞的构建者")) return JSON.stringify({ ok: false, text: "prompt preamble not found" });
      await cell.vfs.writeText(
        path,
        text.replace("你是这个软件细胞的构建者", "你是这个软件细胞的构建者（新版）")
      );
      const result = await cell.applyNow();
      return JSON.stringify({ ok: result.ok, text: result.text });
    })()`)
  );
  assert(applied.ok === true, "the prompt change applies and swaps the host");
  const before = modelRequests.length;
  await cdp.evaluate(`window.__webCell.cell.send("提示词检查")`);
  await waitFor(
    cdp,
    "prompt check settled",
    `(async () => {
      const records = await window.__webCell.cell.records();
      return records.some((r) => r.type === "message/user" && r.data.text === "提示词检查") &&
        window.__webCell.cell.running === false;
    })()`
  );
  assert(modelRequests.length > before, "the prompt check reached the model");
  const request = modelRequests.at(-1) ?? [];
  const system = request.find((message) => message.role === "system");
  const systemText = system && typeof system.content === "string" ? system.content : "";
  assert(systemText.includes("你是这个软件细胞的构建者"), "the request uses the session's frozen prompt");
  assert(!systemText.includes("（新版）"), "the request does not switch to the new host's prompt");
});
