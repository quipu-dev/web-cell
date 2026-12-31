/** File and folder downloads from the files page. */

import * as opfs from "../opfs.js";
import { createZip } from "../zip.js";
import { alertDialog } from "../ui.js";
import { baseName, joinPath } from "./paths.js";

export function createDownloader({ page, getCwd, isBusy, beginBusy, endBusy, describeError }) {
  function triggerDownload(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function alertFailure(title, error) {
    await alertDialog(page, { title, message: describeError(error) });
  }

  async function downloadFile(name) {
    try {
      const file = await opfs.readFileAt(getCwd(), name);
      triggerDownload(file, name);
    } catch (error) {
      await alertFailure("下载失败", error);
    }
  }

  async function downloadEntries(entries) {
    if (isBusy() || entries.length === 0) return;
    if (entries.length === 1 && entries[0].kind === "file") {
      await downloadFile(entries[0].name);
      return;
    }
    const cwd = getCwd();
    const zipName = entries.length === 1 ? `${entries[0].name}.zip` : `${cwd === "" ? "文件" : baseName(cwd)}.zip`;
    beginBusy("download", "正在准备下载…");
    try {
      const zipEntries = [];
      for (const entry of entries) {
        const path = joinPath(cwd, entry.name);
        if (entry.kind === "dir") {
          for (const [relative, data] of await opfs.readTreeBytes(path)) {
            zipEntries.push({ path: `${entry.name}/${relative}`, data });
          }
        } else {
          zipEntries.push({ path: entry.name, data: await opfs.readBytes(path) });
        }
      }
      const blob = await createZip(zipEntries);
      endBusy();
      triggerDownload(blob, zipName);
    } catch (error) {
      endBusy();
      await alertFailure("下载失败", error);
    }
  }

  return { downloadFile, downloadEntries };
}
