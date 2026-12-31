/** Pure path and entry-name rules shared by the site adapter and file page. */

const encoder = new TextEncoder();

/** Resolve `.`/`..` and split a route or storage path into segments. */
export function splitPath(path) {
  const out = [];
  for (const part of String(path).replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) throw new Error(`路径越界：${path}`);
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out;
}

export function joinPath(dir, name) {
  return dir === "" ? name : `${dir}/${name}`;
}

export function parentPath(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

export function baseName(path) {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(index + 1);
}

/**
 * Validate a single entry name. Returns a user-facing reason, or null when valid.
 * Slashes and backslashes are rejected so a name can never become a path.
 */
export function entryNameError(name) {
  if (typeof name !== "string" || name === "") return "请填写名字。";
  if (name === "." || name === "..") return "这个名字不能用。";
  if (name.includes("/") || name.includes("\\")) return "名字不能包含斜杠。";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "名字不能包含控制字符。";
  if (encoder.encode(name).length > 255) return "名字太长（最多 255 字节）。";
  return null;
}

/** Strict ancestor test; the root is an ancestor of every non-root path. */
export function isAncestor(ancestor, descendant) {
  if (ancestor === descendant) return false;
  if (ancestor === "") return descendant !== "";
  return descendant.startsWith(`${ancestor}/`);
}

/** Rewrite `path` when it equals or sits under `from`; unrelated paths pass through. */
export function replacePrefix(path, from, to) {
  if (from === "") throw new Error("不能用空前缀改写路径");
  if (path === from) return to;
  if (!path.startsWith(`${from}/`)) return path;
  const suffix = path.slice(from.length + 1);
  return to === "" ? suffix : `${to}/${suffix}`;
}
