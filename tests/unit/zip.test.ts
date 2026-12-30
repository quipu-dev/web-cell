import { describe, expect, it } from "vitest";
import { createZip, readZip } from "../../site/zip.js";

const encoder = new TextEncoder();

describe("site zip", () => {
  it("round-trips text, UTF-8 paths and binary payloads", async () => {
    const entries = [
      { path: "cell/中文.txt", data: encoder.encode("你好，细胞") },
      { path: "cell/data.bin", data: new Uint8Array([0, 1, 2, 250, 255]) }
    ];
    const blob = await createZip(entries);
    const archive = new Uint8Array(await blob.arrayBuffer());
    expect(archive[0]).toBe(0x50);
    expect(archive[1]).toBe(0x4b);
    const files = await readZip(archive);
    expect([...files.keys()].sort()).toEqual(["cell/data.bin", "cell/中文.txt"]);
    expect(new TextDecoder().decode(files.get("cell/中文.txt"))).toBe("你好，细胞");
    expect([...files.get("cell/data.bin")]).toEqual([0, 1, 2, 250, 255]);
  });

  it("rejects a payload whose CRC no longer matches", async () => {
    const blob = await createZip([{ path: "a.txt", data: encoder.encode("payload") }]);
    const archive = new Uint8Array(await blob.arrayBuffer());
    const nameLength = archive[26] | (archive[27] << 8);
    archive[30 + nameLength] ^= 0xff;
    await expect(readZip(archive)).rejects.toThrow("校验失败");
  });

  it("rejects a file that is not a zip", async () => {
    await expect(readZip(new Uint8Array(12))).rejects.toThrow("不是合法的 zip");
  });
});
