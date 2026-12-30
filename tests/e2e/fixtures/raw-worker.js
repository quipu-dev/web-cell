let handle = null;

self.onmessage = async (event) => {
  const { id, op, path, text } = event.data;
  const reply = (message) => self.postMessage({ id, ...message });
  try {
    if (op === "open") {
      const root = await navigator.storage.getDirectory();
      const parts = path.split("/").filter(Boolean);
      const name = parts.pop();
      let dir = root;
      for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
      const file = await dir.getFileHandle(name, { create: true });
      handle = await file.createSyncAccessHandle();
      reply({ ok: true, size: handle.getSize() });
    } else if (op === "append") {
      const bytes = new TextEncoder().encode(text);
      handle.write(bytes, { at: handle.getSize() });
      handle.flush();
      reply({ ok: true, size: handle.getSize() });
    } else if (op === "close") {
      if (handle) handle.close();
      handle = null;
      reply({ ok: true });
    } else {
      reply({ ok: false, errorName: "Error", errorMessage: `unknown op ${op}` });
    }
  } catch (error) {
    reply({ ok: false, errorName: error?.name ?? "Error", errorMessage: error?.message ?? String(error) });
  }
};
