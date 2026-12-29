/**
 * The `js` tool's module Worker. It injects nothing: a snippet is a module
 * body with `"use strict"`, it awaits whatever it likes and returns a value
 * (the last expression is not implicit — use `return`). Files are reached the
 * plain way, `navigator.storage.getDirectory()`, since the Worker shares the
 * page's origin and therefore its OPFS root.
 *
 * The snippet is imported as a blob module rather than built with `new
 * Function`, so the site's CSP needs `blob:` but not `unsafe-eval`.
 */
self.onmessage = async (event) => {
  const { code } = event.data;

  const fmt = (value) => {
    if (typeof value === "string") return value;
    try {
      const text = JSON.stringify(value);
      return text === undefined ? String(value) : text;
    } catch {
      return String(value);
    }
  };

  let url = "";
  try {
    const source = `export default async function() {\n"use strict";\n${code}\n}\n`;
    url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const module = await import(url);
    const value = await module.default();
    self.postMessage({ type: "done", value: value === undefined ? "undefined" : fmt(value) });
  } catch (error) {
    self.postMessage({
      type: "error",
      error: error && error.message ? error.message : String(error),
      stack: error && error.stack ? String(error.stack) : ""
    });
  } finally {
    if (url !== "") URL.revokeObjectURL(url);
  }
};
