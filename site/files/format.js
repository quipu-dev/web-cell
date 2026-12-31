/** Shared display helpers for the files page. */

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit"
});

export function displayPath(path) {
  return path === "" ? "根" : path;
}

export function formatTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  try {
    return timeFormatter.format(new Date(ms));
  } catch {
    return "—";
  }
}
