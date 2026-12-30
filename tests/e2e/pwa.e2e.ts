import { afterAll, beforeAll, it } from "vitest";
import { assert, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

let env;
let cdp;

beforeAll(async () => {
  env = await createEnv();
  cdp = env.cdp;
});

afterAll(async () => {
  await env?.close();
});

it("publishes an installable manifest whose icons match their declared sizes", async () => {
  const state = JSON.parse(
    await cdp.evaluate(`(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      if (!link) return JSON.stringify({ error: "missing manifest link" });
      const response = await fetch(link.href, { cache: "no-store" });
      const manifest = await response.json();
      const icons = [];
      for (const icon of manifest.icons ?? []) {
        const iconResponse = await fetch(icon.src);
        let actual = "";
        if (icon.type === "image/png") {
          const bitmap = await createImageBitmap(await iconResponse.blob());
          actual = bitmap.width + "x" + bitmap.height;
        }
        icons.push({
          src: icon.src,
          sizes: icon.sizes,
          type: icon.type,
          purpose: icon.purpose,
          status: iconResponse.status,
          actual
        });
      }
      return JSON.stringify({
        manifestURL: link.getAttribute("href"),
        status: response.status,
        name: manifest.name,
        startURL: manifest.start_url,
        display: manifest.display,
        themeColor: document.querySelector('meta[name="theme-color"]')?.content ?? "",
        appleIcon: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href") ?? "",
        icons
      });
    })()`)
  );
  assert(state.manifestURL === "/manifest.webmanifest", "the page links the manifest");
  assert(state.status === 200 && state.name === "Softlet", "the manifest names the app");
  assert(state.startURL === "/" && state.display === "standalone", "the manifest opens a standalone app at the site root");
  assert(state.themeColor === "#0e0f12", "theme-color matches the site background");
  assert(state.appleIcon === "/icons/apple-touch-icon.png", "the page links an Apple touch icon");
  const parsedManifest = await cdp.send("Page.getAppManifest");
  assert(parsedManifest.errors.length === 0, "Chrome parses the manifest without errors");

  const expected = [
    ["/icons/icon-192.png", "192x192", "any"],
    ["/icons/icon-512.png", "512x512", "any"],
    ["/icons/icon-maskable-192.png", "192x192", "maskable"],
    ["/icons/icon-maskable-512.png", "512x512", "maskable"],
    ["/icons/icon.svg", "any", "any"]
  ];
  for (const [src, sizes, purpose] of expected) {
    const icon = state.icons.find((entry) => entry.src.endsWith(src));
    assert(icon, `the manifest lists ${src}`);
    assert(icon.status === 200, `${src} resolves`);
    assert(icon.sizes === sizes && icon.purpose === purpose, `${src} declares ${sizes}/${purpose}`);
    if (icon.type === "image/png") assert(icon.actual === sizes, `${src} has the declared pixel size`);
  }
});

it("registers the app-shell worker and boots a cell offline from its cache", async () => {
  await waitFor(cdp, "service worker active", `navigator.serviceWorker.ready.then((registration) => !!registration.active)`);
  await waitFor(cdp, "service worker controls the page", `!!navigator.serviceWorker.controller`);
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
  assert(installabilityErrors.length === 0, `Chrome reports no installability errors: ${JSON.stringify(installabilityErrors)}`);

  // Warm the on-demand build runtime so the offline visit can bundle the cell.
  await cdp.evaluate(`(async () => {
    await (await fetch("/esbuild/esbuild.js")).text();
    await (await fetch("/esbuild/esbuild.wasm")).arrayBuffer();
    return true;
  })()`);
  await waitFor(
    cdp,
    "runtime assets cached",
    `(async () => {
      const name = (await caches.keys()).find((key) => key.startsWith("softlet-shell-"));
      if (!name) return false;
      const cache = await caches.open(name);
      return !!(await cache.match("/esbuild/esbuild.js")) && !!(await cache.match("/esbuild/esbuild.wasm"));
    })()`
  );

  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0
  });
  try {
    await cdp.send("Page.reload", { ignoreCache: true });
    await waitFor(
      cdp,
      "app shell and the open cell boot offline from the service worker cache",
      `typeof window.__softlet === "object" && !!window.__webCell && !!document.querySelector(".stage")`,
      60_000
    );

    await cdp.evaluate(`location.hash = "#/"`);
    await waitFor(
      cdp,
      "cells page renders offline from OPFS",
      `!!document.querySelector("#cells-page") && [...document.querySelectorAll("#cell-list .cell-name")].some((node) => node.textContent === "probe")`,
      60_000
    );
    assert(
      await cdp.evaluate(`[...document.querySelectorAll("#cell-list .cell-name")].some((node) => node.textContent === "probe")`),
      "cells page still reads OPFS while offline"
    );
  } finally {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1
    });
  }
});
