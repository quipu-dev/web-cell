/**
 * The template seed must satisfy the same import and stylesheet boundaries
 * `apply` enforces for a live cell. This is a repository check: it traverses
 * the template directory with Node, so it lives outside the cell closure.
 */
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkBoundary } from "../../template/src/host/apply.js";

const ROOT = fileURLToPath(new URL("../../template/", import.meta.url));

const templateVfs = {
  async list(path: string): Promise<Array<{ name: string; kind: "file" | "dir" }>> {
    const entries = await readdir(resolve(ROOT, path), { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? ("dir" as const) : ("file" as const)
    }));
  },
  async readText(path: string): Promise<string> {
    return await readFile(resolve(ROOT, path), "utf8");
  }
};

describe("template boundary", () => {
  it("passes the apply boundary check", async () => {
    expect(await checkBoundary(templateVfs as never)).toEqual([]);
  });
});
