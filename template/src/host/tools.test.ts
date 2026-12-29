import { describe, expect, it } from "vitest";
import type { Vfs } from "./vfs.js";
import { createTools } from "./tools.js";

function surface() {
  return createTools({
    vfs: {} as Vfs,
    apply: async () => ({ text: "applied" })
  });
}

describe("tool surface", () => {
  it("exposes only js, apply, deps and verify", () => {
    const { tools, byName } = surface();
    expect([...byName.keys()].sort()).toEqual(["apply", "deps", "js", "verify"]);
    expect(tools.map((tool) => tool.name).sort()).toEqual(["apply", "deps", "js", "verify"]);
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
});
