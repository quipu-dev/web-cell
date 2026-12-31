/**
 * Runs one test bundle in a fresh same-origin iframe. The parent sends the
 * bundle's blob URL and the shim's run options; this page only imports the
 * bundle, calls its exported `run`, and posts the serializable result back.
 */
const origin = window.location.origin;
let busy = false;

window.addEventListener("message", (event) => {
  if (event.origin !== origin) return;
  const message = event.data;
  if (message === null || typeof message !== "object" || message.type !== "run" || typeof message.id !== "number") return;
  if (busy) return;
  busy = true;
  void (async () => {
    try {
      const module = await import(message.bundleUrl);
      if (typeof module.run !== "function") throw new Error("测试 bundle 没有导出 run()");
      const result = await module.run(message.options ?? {});
      window.parent.postMessage({ type: "result", id: message.id, ok: true, result }, origin);
    } catch (error) {
      window.parent.postMessage(
        {
          type: "result",
          id: message.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        },
        origin
      );
    } finally {
      busy = false;
    }
  })();
});

window.parent.postMessage({ type: "ready" }, origin);
