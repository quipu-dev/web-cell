/** DOM builders for the breadcrumb and file rows. */

import { formatBytes } from "../ui.js";
import { breadcrumbParts, foldBreadcrumb } from "./browse.js";
import { displayPath, formatTime } from "./format.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = {
  dir: "M1.5 4.4c0-.5.4-.9.9-.9h3l1.2 1.3h7c.5 0 .9.4.9.9v6.6c0 .5-.4.9-.9.9H2.4a.9.9 0 0 1-.9-.9z",
  file: "M3.7 1.8h5.1l3.5 3.5v8.9H3.7zM8.8 1.8v3.5h3.5"
};

function buildIcon(kind) {
  const icon = document.createElement("span");
  icon.className = `file-entry-icon ${kind}`;
  icon.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICON_PATHS[kind] ?? ICON_PATHS.file);
  svg.append(path);
  icon.append(svg);
  return icon;
}

function appendPathPart(container, part, { first, current }) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `path-part${first ? " is-first" : ""}`;
  button.dataset.dirPath = part.path;
  button.textContent = part.name;
  button.title = displayPath(part.path);
  if (current) button.setAttribute("aria-current", "page");
  container.append(button);
}

function appendFold(container, hidden) {
  const fold = document.createElement("span");
  fold.className = "path-fold";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "path-part path-more";
  more.dataset.pathMore = "1";
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  more.setAttribute("aria-label", "显示隐藏的路径");
  more.textContent = "…";
  const menu = document.createElement("div");
  menu.className = "menu-panel path-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  for (const part of hidden) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "menu-item";
    item.dataset.dirPath = part.path;
    item.setAttribute("role", "menuitem");
    item.title = displayPath(part.path);
    item.textContent = part.name;
    menu.append(item);
  }
  fold.append(more, menu);
  container.append(fold);
}

/** Render the single-line breadcrumb; middle segments fold behind a menu. */
export function renderBreadcrumb(container, { cwd, view, compact }) {
  container.replaceChildren();
  const parts = breadcrumbParts(cwd);
  const { visible, hidden } = foldBreadcrumb(parts, { compact });
  visible.forEach((part, index) => {
    appendPathPart(container, part, {
      first: index === 0,
      current: view === "listing" && cwd === part.path
    });
    if (index === 0 && hidden.length > 0) appendFold(container, hidden);
  });
}

/** One file-table row. Selection visuals are applied by the controller. */
export function buildRow(entry, path) {
  const row = document.createElement("tr");
  row.className = "file-row";
  row.dataset.name = entry.name;
  row.dataset.kind = entry.kind;
  row.tabIndex = 0;
  row.draggable = true;
  row.setAttribute("aria-selected", "false");
  row.title = path;
  if (entry.kind === "dir") row.dataset.dropDir = path;

  const checkCell = document.createElement("td");
  checkCell.className = "file-col-check";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "file-check";
  checkbox.disabled = true;
  checkbox.setAttribute("aria-label", `选择 ${entry.name}`);
  checkCell.append(checkbox);
  row.append(checkCell);

  const nameCell = document.createElement("td");
  nameCell.className = "file-col-name";
  const name = document.createElement("span");
  name.className = "file-entry-name";
  name.textContent = entry.name;
  nameCell.append(buildIcon(entry.kind), name);
  row.append(nameCell);

  const sizeCell = document.createElement("td");
  sizeCell.className = "file-col-size";
  sizeCell.textContent = entry.kind === "file" && typeof entry.size === "number" ? formatBytes(entry.size) : "—";
  row.append(sizeCell);

  const timeCell = document.createElement("td");
  timeCell.className = "file-col-time";
  timeCell.textContent = entry.kind === "file" ? formatTime(entry.mtime) : "—";
  row.append(timeCell);

  const menuCell = document.createElement("td");
  menuCell.className = "file-col-menu";
  const menuButton = document.createElement("button");
  menuButton.type = "button";
  menuButton.className = "file-row-menu-button";
  menuButton.dataset.rowMenu = entry.name;
  menuButton.setAttribute("aria-label", `${entry.name} 的操作`);
  menuButton.setAttribute("aria-haspopup", "menu");
  menuButton.setAttribute("aria-expanded", "false");
  menuButton.textContent = "⋯";
  menuCell.append(menuButton);
  row.append(menuCell);
  return row;
}
