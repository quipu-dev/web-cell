import { describe, expect, it } from "vitest";
import type { Vfs } from "./vfs.js";
import type { TestFileOptions, TestFileResult } from "./test-types.js";
import { TestRunner, discoverTestFiles, normalizeTestPath } from "./test-runner.js";

function treeVfs(files: Record<string, string>): Vfs {
  const map = new Map(Object.entries(files));
  return {
    async list(path: string) {
      const prefix = path === "" || path === "." ? "" : `${path}/`;
      const entries = new Map<string, { name: string; kind: "file" | "dir" }>();
      for (const key of map.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash < 0) entries.set(rest, { name: rest, kind: "file" });
        else {
          const dir = rest.slice(0, slash);
          entries.set(dir, { name: dir, kind: "dir" });
        }
      }
      return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    async readText(path: string) {
      const value = map.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      return value;
    }
  } as unknown as Vfs;
}

const FILES = {
  "src/host/a.test.ts": "a",
  "src/host/nested/b.test.tsx": "b",
  "src/host/c.browser.test.ts": "c",
  "src/host/helper.ts": "helper",
  "src/host/test-shim.js": "export const shim = true;",
  "src/shell/d.test.ts": "d",
  "src/readme.md": "readme"
};

function pass(entry: string): TestFileResult {
  return { file: entry, total: 1, passed: 1, failed: 0, durationMs: 1, failures: [] };
}

describe("test discovery", () => {
  it("finds both portable and browser test files under src", async () => {
    const vfs = treeVfs(FILES);
    expect(await discoverTestFiles(vfs)).toEqual([
      "src/host/a.test.ts",
      "src/host/c.browser.test.ts",
      "src/host/nested/b.test.tsx",
      "src/shell/d.test.ts"
    ]);
  });

  it("filters by file or directory and normalizes the path spelling", async () => {
    const vfs = treeVfs(FILES);
    expect(await discoverTestFiles(vfs, "./src/host/")).toEqual([
      "src/host/a.test.ts",
      "src/host/c.browser.test.ts",
      "src/host/nested/b.test.tsx"
    ]);
    expect(await discoverTestFiles(vfs, "src/shell/d.test.ts")).toEqual(["src/shell/d.test.ts"]);
    expect(await discoverTestFiles(vfs, "src/missing")).toEqual([]);
    expect(normalizeTestPath("  ./src/host/  ")).toBe("src/host");
    expect(normalizeTestPath("/src/host/")).toBe("src/host");
  });
});

describe("test runner", () => {
  it("reads the shim once and runs every selected file in order", async () => {
    const calls: Array<{ entry: string; options: TestFileOptions }> = [];
    const runner = new TestRunner(treeVfs(FILES), async (entry, options) => {
      calls.push({ entry, options });
      return pass(entry);
    });
    const result = await runner.run({ path: "src/host", name: "case" });
    expect(calls.map((call) => call.entry)).toEqual([
      "src/host/a.test.ts",
      "src/host/c.browser.test.ts",
      "src/host/nested/b.test.tsx"
    ]);
    expect(calls[0]?.options.shimSource).toBe("export const shim = true;");
    expect(calls[0]?.options.name).toBe("case");
    expect(result.files).toHaveLength(3);
    expect(result.total).toBe(3);
    expect(result.passed).toBe(3);
    expect(result.failed).toBe(0);
  });

  it("keeps running other files and records a build or load error", async () => {
    const runner = new TestRunner(treeVfs(FILES), async (entry) => {
      if (entry.endsWith("a.test.ts")) {
        return {
          ...pass(entry),
          passed: 0,
          loadError: "构建测试失败：boom"
        };
      }
      return pass(entry);
    });
    const result = await runner.run({ path: "src/host" });
    expect(result.files).toHaveLength(3);
    expect(result.files[0]?.loadError).toContain("boom");
    expect(result.passed).toBe(2);
  });

  it("turns an unexpected per-file failure into a load error", async () => {
    const runner = new TestRunner(treeVfs(FILES), async (entry) => {
      if (entry.endsWith("a.test.ts")) throw new Error("iframe died");
      return pass(entry);
    });
    const result = await runner.run({ path: "src/host" });
    expect(result.files[0]?.loadError).toBe("iframe died");
    expect(result.files[1]?.passed).toBe(1);
  });

  it("returns a cancelled result before starting when the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = new TestRunner(treeVfs(FILES), async (entry) => pass(entry));
    const result = await runner.run({}, controller.signal);
    expect(result.cancelled).toBe(true);
    expect(result.files).toEqual([]);
  });

  it("stops between files when the signal aborts during a run", async () => {
    const controller = new AbortController();
    const entries: string[] = [];
    const runner = new TestRunner(treeVfs(FILES), async (entry) => {
      entries.push(entry);
      controller.abort();
      return pass(entry);
    });
    const result = await runner.run({ path: "src/host" }, controller.signal);
    expect(entries).toHaveLength(1);
    expect(result.files).toHaveLength(1);
    expect(result.cancelled).toBe(true);
  });

  it("rejects a second run while the first is active", async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner = new TestRunner(treeVfs(FILES), async (entry) => {
      started?.();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return pass(entry);
    });
    const first = runner.run({ path: "src/host/a.test.ts" });
    await startedPromise;
    await expect(runner.run({ path: "src/host/a.test.ts" })).rejects.toThrow("已有测试在运行");
    release?.();
    expect((await first).passed).toBe(1);
  });
});
