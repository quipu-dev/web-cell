/**
 * The `js` tool's module Worker. Runs a snippet with read/write/edit/list/log
 * injected; those call back into the cell host over the MessagePort, so they
 * share the host's path resolution and identity guard.
 *
 * The snippet is imported as a blob module rather than built with `new
 * Function`, so the site's CSP needs `blob:` but not `unsafe-eval`.
 */
self.onmessage = async (event) => {
  const { port, code } = event.data;
  const logs = [];
  let next = 0;
  const pending = new Map();

  port.onmessage = (message) => {
    const data = message.data;
    const waiter = pending.get(data.id);
    if (!waiter) return;
    pending.delete(data.id);
    if (data.ok) waiter.resolve(data.value);
    else waiter.reject(new Error(data.error));
  };

  const call = (op, args) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      port.postMessage({ id, op, args });
    });

  const fmt = (value) => {
    if (typeof value === "string") return value;
    try {
      const text = JSON.stringify(value);
      return text === undefined ? String(value) : text;
    } catch {
      return String(value);
    }
  };
  const log = (...args) => {
    logs.push(args.map(fmt).join(" "));
  };

  let url = "";
  try {
    const source = `export default async function(read, write, edit, list, log) {\n"use strict";\n${code}\n}\n`;
    url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const module = await import(url);
    const value = await module.default(
      (path) => call("read", [path]),
      (path, text) => call("write", [path, text]),
      (path, oldString, newString) => call("edit", [path, oldString, newString]),
      (path) => call("list", [path]),
      log
    );
    self.postMessage({ type: "done", value: value === undefined ? "undefined" : fmt(value), logs });
  } catch (error) {
    self.postMessage({
      type: "error",
      error: error && error.message ? error.message : String(error),
      stack: error && error.stack ? String(error.stack) : "",
      logs
    });
  } finally {
    if (url !== "") URL.revokeObjectURL(url);
  }
};
