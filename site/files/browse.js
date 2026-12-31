/** Pure browsing rules: listing order and breadcrumb folding. */

const byName = (a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" });

/** Directories stay first; only files follow the chosen sort key. */
export function sortEntries(entries, sortKey) {
  const dirs = entries.filter((entry) => entry.kind === "dir").sort(byName);
  const files = entries.filter((entry) => entry.kind === "file");
  if (sortKey === "size") {
    files.sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || byName(a, b));
  } else if (sortKey === "mtime") {
    files.sort((a, b) => (b.mtime ?? -1) - (a.mtime ?? -1) || byName(a, b));
  } else {
    files.sort(byName);
  }
  return [...dirs, ...files];
}

/** Root followed by each directory segment of the current path. */
export function breadcrumbParts(cwd) {
  const parts = [{ name: "根", path: "" }];
  let current = "";
  for (const name of cwd === "" ? [] : cwd.split("/")) {
    current = current === "" ? name : `${current}/${name}`;
    parts.push({ name, path: current });
  }
  return parts;
}

/**
 * Keep the deepest segments and fold the middle behind one control.
 * Compact viewports keep fewer tail segments so the path stays on one line.
 */
export function foldBreadcrumb(parts, { compact = false } = {}) {
  const maxVisible = compact ? 3 : 6;
  if (parts.length <= maxVisible) return { visible: parts, hidden: [] };
  const keepTail = maxVisible - 1;
  return {
    visible: [parts[0], ...parts.slice(-keepTail)],
    hidden: parts.slice(1, -keepTail)
  };
}
