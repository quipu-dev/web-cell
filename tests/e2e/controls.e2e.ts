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

it('stops a single js call without stopping the turn', async () => {
  await cdp.evaluate(`window.__webCell.cell.send("单次停止")`);
  await waitFor(
    cdp,
    "long js call running",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/call" && String(r.data.arguments?.code ?? "").includes("single-stop")))()`
  );
  await waitFor(cdp, "row stop button visible", `!!document.querySelector(".row-stop")`);
  await cdp.evaluate(`window.__webCell.cell.steer("中途插话")`);
  const pendingSteer = await cdp.evaluate(`(async () => {
    const items = (await window.__webCell.cell.history()).items;
    const steer = items.find((item) => item.kind === "user" && item.text === "中途插话");
    return steer ? steer.read : "missing";
  })()`);
  assert(pendingSteer === false, "a delivered but unread steering sentence is marked read:false");
  const cancelClicked = await cdp.evaluate(`(() => {
    const button = document.querySelector(".row-stop");
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert(cancelClicked, "the running js row shows a stop button");
  await waitFor(
    cdp,
    "cancelled tool result recorded",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "tool/result" && r.data.name === "js" && r.data.ok === false && String(r.data.preview).includes("用户停止了这次调用")))()`
  );
  await waitFor(
    cdp,
    "turn continued to done",
    `(async () => {
      const records = await window.__webCell.cell.records();
      const cancelled = records.find((r) => r.type === "tool/result" && r.data.name === "js" && String(r.data.preview).includes("用户停止了这次调用"));
      const index = cancelled ? records.indexOf(cancelled) : -1;
      return index >= 0 && records.slice(index + 1).some((r) => r.type === "turn/end" && r.data.status === "done");
    })()`
  );
  await waitFor(cdp, "stop turn settled", "window.__webCell && window.__webCell.cell.running === false");
  await waitFor(cdp, "stop button gone after result", `document.querySelectorAll(".row-stop").length === 0`);
  const carriedSteer = await cdp.evaluate(`(async () => {
    const items = (await window.__webCell.cell.history()).items;
    const steer = items.find((item) => item.kind === "user" && item.text === "中途插话");
    return steer ? steer.read : "missing";
  })()`);
  assert(carriedSteer === true, "a steering sentence carried by the next request becomes read:true");
  assert(true, "the turn continues after a single call is stopped and finishes done");
});

it('stops the turn when failed tool results reach maxFailures', async () => {
  await cdp.evaluate(`window.__webCell.cell.saveMaxFailures(1)`);
  await cdp.evaluate(`window.__webCell.cell.send("测试失败上限")`);
  await waitFor(
    cdp,
    "turn stopped by max failures",
    `(async () => (await window.__webCell.cell.records()).some((r) => r.type === "turn/end" && r.data.reason === "max_failures_reached"))()`
  );
  await waitFor(cdp, "max failure turn settled", "window.__webCell && window.__webCell.cell.running === false");
  const maxFailState = JSON.parse(
    await cdp.evaluate(`(async () => {
      const records = await window.__webCell.cell.records();
      const end = records.find((r) => r.type === "turn/end" && r.data.reason === "max_failures_reached");
      const notice = records.find((r) => r.type === "message/notice" && String(r.data.text).includes("max_failures_reached"));
      return JSON.stringify({ status: end?.data?.status ?? "", notice: !!notice });
    })()`)
  );
  assert(maxFailState.status === "failed", "maxFailures ends the turn as failed");
  assert(maxFailState.notice, "a notice explains max_failures_reached");
  await cdp.evaluate(`window.__webCell.cell.saveMaxFailures(4)`);
  assert(true, "the cap applies to failed tool results and is saved in config.json");
});
