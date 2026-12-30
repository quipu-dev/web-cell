/** One isolated browser scenario: static site, stub model, registry, Chrome. */
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "./browser.mjs";
import { waitFor } from "./cdp.mjs";
import { startModel, startRegistry, startSite } from "./servers.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SITE_DIR = join(ROOT, "dist", "site");

async function writeMachine(cdp, modelPort) {
  const models = {
    providers: {
      stub: {
        name: "stub",
        baseURL: `http://127.0.0.1:${modelPort}`,
        apiKeyEnv: "STUB_API_KEY",
        models: [{ id: "stub" }, { id: "textonly", inputModalities: ["text"] }]
      }
    }
  };
  const settings = { defaultProvider: "stub", defaultModel: "stub" };
  await cdp.evaluate(`(async () => {
    await window.__softlet.writeMachineFile("models.json", ${JSON.stringify(`${JSON.stringify(models, null, 2)}\n`)});
    await window.__softlet.writeMachineFile("settings.json", ${JSON.stringify(`${JSON.stringify(settings, null, 2)}\n`)});
    await window.__softlet.writeMachineFile("credentials.env", ${JSON.stringify("STUB_API_KEY=test-key\n")});
    await window.__softlet.writeMachineFile("AGENTS.md", ${JSON.stringify("机器级约定：probe-machine-agents\n")});
    return true;
  })()`);
}

export async function openCell(cdp, cellId) {
  await cdp.evaluate(`location.hash = "#/cell/${cellId}"`);
  await waitFor(cdp, "cell mounted", "!!window.__webCell && !!document.querySelector('.stage')");
}

export async function createCellInPage(cdp, name = "probe") {
  const id = await cdp.evaluate(`window.__softlet.createCell(${JSON.stringify(name)})`);
  if (typeof id !== "string" || id === "") throw new Error("createCell did not return an id");
  return id;
}

export async function createEnv(options = {}) {
  const createCell = options.createCell !== false;
  const openAfterCreate = options.openCell !== false;
  const name = options.name ?? "probe";
  await access(join(SITE_DIR, "index.html")).catch(() => {
    throw new Error("dist/site is missing; run `pnpm build` before the browser suite");
  });

  const site = await startSite(SITE_DIR);
  const registry = await startRegistry();
  let cellId = "";
  const model = await startModel({
    getCellId: () => cellId,
    getRegistryBaseURL: () => registry.baseURL
  });
  let browser;
  try {
    browser = await launchChrome(site.baseURL);
  } catch (error) {
    await Promise.allSettled([site.close(), model.close(), registry.close()]);
    throw error;
  }
  const cdp = browser.cdp;
  const env = {
    site,
    model,
    registry,
    browser,
    cdp,
    get cellId() {
      return cellId;
    },
    setCellId(id) {
      cellId = id;
    },
    async createCell(cellName = name) {
      const id = await createCellInPage(cdp, cellName);
      cellId = id;
      return id;
    },
    openCell(id) {
      return openCell(cdp, id);
    },
    async close() {
      await browser.close();
      await Promise.allSettled([site.close(), model.close(), registry.close()]);
    }
  };
  try {
    await waitFor(cdp, "boot", "typeof window.__softlet === 'object'");
    await writeMachine(cdp, model.port);
    if (createCell) {
      const id = await env.createCell();
      if (openAfterCreate) await openCell(cdp, id);
    }
    return env;
  } catch (error) {
    await env.close();
    throw error;
  }
}
