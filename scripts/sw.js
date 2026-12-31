/**
 * Service worker source. `scripts/build.mjs` replaces the version and shell
 * placeholders and writes the result to `dist/site/sw.js`.
 *
 * The cache holds the static app shell and the on-demand runtime assets
 * (esbuild, TypeScript, browser test runtime). Template and vendor files are
 * owned by the OPFS template cache and are never intercepted here: a template
 * update must be able to replace them without fighting a stale HTTP cache
 * entry.
 */
const VERSION = "__SOFTLET_VERSION__";
const SHELL = __SOFTLET_SHELL__;

const CACHE_PREFIX = "softlet-shell-";
const CACHE = `${CACHE_PREFIX}${VERSION}`;
const RUNTIME_PREFIXES = ["/esbuild/", "/ts/", "/test/"];
const BYPASS_PREFIXES = ["/template/", "/vendor/"];
const BYPASS_PATHS = new Set(["/template-manifest.json", "/sw.js"]);
const SHELL_PATHS = new Set(SHELL);
// The test runner is the one non-root document the site loads as an iframe.
const FRAME_PATHS = new Set(["/test/runner.html"]);

function bypassesCache(pathname) {
  if (BYPASS_PATHS.has(pathname)) return true;
  return BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isCacheable(pathname) {
  if (pathname === "/" || SHELL_PATHS.has(pathname)) return true;
  return RUNTIME_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL.map((url) => new Request(url, { cache: "reload" })));
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

async function cacheFirst(event) {
  const cache = await caches.open(CACHE);
  const url = new URL(event.request.url);
  const key = url.pathname === "/" || url.pathname === "/index.html" ? "/" : event.request;
  const cached = await cache.match(key);
  if (cached) return cached;

  try {
    const response = await fetch(event.request);
    if (
      response.ok &&
      response.type === "basic" &&
      !event.request.headers.has("range")
    ) {
      await cache.put(key, response.clone());
    }
    return response;
  } catch {
    return new Response("Softlet 离线缓存尚未包含这个资源。", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (bypassesCache(url.pathname)) return;

  if (request.mode === "navigate") {
    if (url.pathname !== "/" && url.pathname !== "/index.html" && !FRAME_PATHS.has(url.pathname)) return;
    event.respondWith(cacheFirst(event));
    return;
  }

  if (!isCacheable(url.pathname)) return;
  event.respondWith(cacheFirst(event));
});
