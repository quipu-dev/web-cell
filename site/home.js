/**
 * The site shell and its three routes: cells, files, and settings. It never
 * imports cell code; the files page is the external repair entry.
 */
import { renderCellsPage } from "./pages/cells.js";
import { renderFilesPage } from "./pages/files.js";
import { renderSettingsPage } from "./pages/settings.js";
import { confirmDialog } from "./ui.js";

const PAGES = {
  cells: {
    title: "细胞",
    render: renderCellsPage
  },
  files: {
    title: "文件",
    render: renderFilesPage
  },
  settings: {
    title: "设置",
    render: renderSettingsPage
  }
};

let activeCleanup = null;

function decodeRoutePath(raw) {
  try {
    return raw
      .split("/")
      .filter((part) => part !== "")
      .map((part) => decodeURIComponent(part))
      .join("/");
  } catch {
    return "";
  }
}

export function parseSiteRoute(hash) {
  if (hash === "#/settings" || hash === "#/settings/") return { page: "settings" };
  if (hash === "#/files" || hash === "#/files/") return { page: "files", path: "" };
  if (hash.startsWith("#/files/")) return { page: "files", path: decodeRoutePath(hash.slice("#/files/".length)) };
  return { page: "cells" };
}

function stopActivePage() {
  activeCleanup?.();
  activeCleanup = null;
}

/** Stop document-level work and navigation guards owned by the current page. */
export function disposeSite() {
  stopActivePage();
  const root = document.getElementById("home");
  if (root !== null) root.dataset.dirty = "";
}

export function renderSite(container, actions) {
  stopActivePage();
  const controller = new AbortController();
  const { signal } = controller;
  activeCleanup = () => controller.abort();

  container.dataset.dirty = "";
  const route = parseSiteRoute(location.hash);
  const definition = PAGES[route.page] ?? PAGES.cells;
  const activePage = PAGES[route.page] === undefined ? "cells" : route.page;

  container.innerHTML = `
    <div class="site-shell">
      <header class="site-bar">
        <div class="site-bar-inner">
          <a class="site-brand" href="#/">Softlet</a>
          <nav class="site-nav" id="site-nav" aria-label="站点">
            <a href="#/" data-page="cells">细胞</a>
            <a href="#/files" data-page="files">文件</a>
            <a href="#/settings" data-page="settings">设置</a>
          </nav>
        </div>
      </header>
      <main id="page" class="site-page"></main>
    </div>
  `;

  const page = container.querySelector("#page");
  let guarding = false;
  for (const link of container.querySelectorAll(".site-brand, .site-nav a")) {
    const linkPage = link.dataset.page ?? null;
    if (linkPage === activePage) link.setAttribute("aria-current", "page");
    link.addEventListener(
      "click",
      async (event) => {
        if (container.dataset.dirty !== "1") return;
        event.preventDefault();
        if (guarding) return;
        guarding = true;
        const leave = await confirmDialog(page, {
          title: "有未保存的更改",
          message: "离开文件页会丢失尚未保存的内容。",
          confirmLabel: "仍然离开",
          danger: true
        });
        guarding = false;
        if (leave) location.hash = link.getAttribute("href");
      },
      { signal }
    );
  }

  document.title = `${definition.title} · Softlet`;
  definition.render(page, route, actions, { signal });
  void Promise.resolve(actions.ensureInitialTemplate?.()).catch(() => undefined);
}
