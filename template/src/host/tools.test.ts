import { describe, expect, it } from "vitest";
import type { Vfs } from "./vfs.js";
import type { AttachmentStore } from "./attachments.js";
import type { TestRunResult } from "./test-types.js";
import { createTools } from "./tools.js";

const context = { signal: new AbortController().signal, turnId: "t1", toolCallId: "c1" };

function surface(
  vfs = {} as Vfs,
  attachments = {} as AttachmentStore,
  runTests: (options: { path?: string; name?: string }, signal?: AbortSignal) => Promise<TestRunResult> = async () => ({
    files: [],
    total: 0,
    passed: 0,
    failed: 0,
    durationMs: 0
  })
) {
  return createTools({
    vfs,
    attachments,
    apply: async () => ({ text: "applied" }),
    runTests
  });
}

describe("tool surface", () => {
  it("exposes js, read_image, apply, deps, verify and test", () => {
    const { tools, byName } = surface();
    expect([...byName.keys()].sort()).toEqual(["apply", "deps", "js", "read_image", "test", "verify"]);
    expect(tools.map((tool) => tool.name).sort()).toEqual(["apply", "deps", "js", "read_image", "test", "verify"]);
  });

  it("documents the browser test environment and passes tool filters through", async () => {
    const test = surface().byName.get("test");
    expect(test).toBeDefined();
    expect(test?.description).toContain("iframe");
    expect(test?.description).toContain("Node");
    expect(test?.description).toContain("不构建");
    expect(test?.parameters).toMatchObject({ additionalProperties: false });
    const calls: Array<{ path?: string; name?: string }> = [];
    const result = await surface({} as Vfs, {} as AttachmentStore, async (options) => {
      calls.push(options);
      return {
        files: [
          {
            file: "src/host/example.test.ts",
            total: 1,
            passed: 0,
            failed: 1,
            durationMs: 1,
            failures: [{ name: "example", message: "boom" }]
          }
        ],
        total: 1,
        passed: 0,
        failed: 1,
        durationMs: 1
      };
    })
      .byName.get("test")!
      .run({ path: "src/host/example.test.ts", name: "example" }, context);
    expect(calls).toEqual([{ path: "src/host/example.test.ts", name: "example" }]);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("测试失败");
    expect(result.text).toContain("boom");
  });

  it("documents native OPFS access without injected helpers", () => {
    const js = surface().byName.get("js");
    expect(js).toBeDefined();
    expect(js?.description).toContain("不注入任何 helper");
    expect(js?.description).toContain("navigator.storage.getDirectory()");
    expect(js?.description).toContain("removeEntry");
    expect(js?.description).not.toContain("注入 read");
    expect(js?.parameters).toMatchObject({ required: ["code"] });
    expect(js?.guidelines.join("\n")).toContain("FileSystemHandle.move");
  });

  it("reads picture bytes into the attachment store with the source path", async () => {
    const image = {
      id: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 3,
      width: 2,
      height: 1
    };
    const admitted: { data: Uint8Array; name?: string }[] = [];
    const bytes = new Uint8Array([1, 2, 3]);
    const vfs = {
      stat: async () => ({ kind: "file" as const, size: bytes.length }),
      readBytes: async () => bytes
    } as unknown as Vfs;
    const attachments = {
      admit: async (data: Uint8Array, name?: string) => {
        admitted.push({ data, ...(name === undefined ? {} : { name }) });
        return image;
      }
    } as unknown as AttachmentStore;
    const result = await surface(vfs, attachments).byName.get("read_image")!.run({ path: "pics/a.png" }, context);
    expect(admitted).toEqual([{ data: bytes, name: "a.png" }]);
    expect(result).toEqual({
      text: "已读取图片：pics/a.png（image/png，2×1，3 字节）",
      image,
      sourcePath: "pics/a.png"
    });
  });

  it("rejects directories, oversized files and a missing path without touching the store", async () => {
    let admitted = 0;
    const attachments = {
      admit: async () => {
        admitted += 1;
        throw new Error("should not admit");
      }
    } as unknown as AttachmentStore;
    const dirVfs = { stat: async () => ({ kind: "dir" as const }) } as unknown as Vfs;
    const hugeVfs = {
      stat: async () => ({ kind: "file" as const, size: 20 * 1024 * 1024 + 1 })
    } as unknown as Vfs;
    const tool = (vfs: Vfs) => surface(vfs, attachments).byName.get("read_image")!;

    expect(await tool(dirVfs).run({ path: "pics" }, context)).toMatchObject({ isError: true });
    expect(await tool(hugeVfs).run({ path: "big.png" }, context)).toMatchObject({ isError: true });
    expect(await tool(dirVfs).run({ path: " " }, context)).toMatchObject({ isError: true });
    expect(admitted).toBe(0);
  });
});
