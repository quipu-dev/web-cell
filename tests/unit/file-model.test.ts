import { describe, expect, it } from "vitest";
import {
  baseName,
  entryNameError,
  isAncestor,
  joinPath,
  parentPath,
  replacePrefix,
  splitPath
} from "../../site/files/paths.js";
import { EDIT_LIMIT_BYTES, classifyBytes, encodeText, imageMime } from "../../site/files/kind.js";
import { planMove, planUploadTree, suggestCopyName } from "../../site/files/plan.js";
import { buildUploadTree, fileNodes } from "../../site/files/tree.js";

const bytes = (...values: number[]) => new Uint8Array(values);
const encode = (text: string) => new TextEncoder().encode(text);

describe("site file paths", () => {
  it("splits, joins, and rewrites paths without treating names as routes", () => {
    expect(splitPath("cells/x/src/App.tsx")).toEqual(["cells", "x", "src", "App.tsx"]);
    expect(splitPath("cells//x/./a")).toEqual(["cells", "x", "a"]);
    expect(splitPath("cells/x/../y")).toEqual(["cells", "y"]);
    expect(() => splitPath("../outside")).toThrow();
    expect(joinPath("cells/x", "a.txt")).toBe("cells/x/a.txt");
    expect(joinPath("", "a.txt")).toBe("a.txt");
    expect(parentPath("cells/x/src")).toBe("cells/x");
    expect(parentPath("one.txt")).toBe("");
    expect(baseName("cells/x/src")).toBe("src");
  });

  it("validates names as one path segment", () => {
    expect(entryNameError("notes")).toBeNull();
    expect(entryNameError("a b.txt")).toBeNull();
    expect(entryNameError(".env")).toBeNull();
    expect(entryNameError("")).not.toBeNull();
    expect(entryNameError(".")).not.toBeNull();
    expect(entryNameError("..")).not.toBeNull();
    expect(entryNameError("a/b")).not.toBeNull();
    expect(entryNameError("a\\b")).not.toBeNull();
    expect(entryNameError("a\u0000b")).not.toBeNull();
    expect(entryNameError("a\nb")).not.toBeNull();
    expect(entryNameError("x".repeat(256))).not.toBeNull();
  });

  it("tests ancestors and replaces only matching prefixes", () => {
    expect(isAncestor("cells/x", "cells/x/src")).toBe(true);
    expect(isAncestor("cells/x", "cells/xy")).toBe(false);
    expect(isAncestor("cells/x", "cells/x")).toBe(false);
    expect(isAncestor("", "cells")).toBe(true);
    expect(replacePrefix("cells/x/src/App.tsx", "cells/x", "cells/y")).toBe("cells/y/src/App.tsx");
    expect(replacePrefix("cells/x", "cells/x", "cells/y")).toBe("cells/y");
    expect(replacePrefix("cells/xy/a", "cells/x", "cells/y")).toBe("cells/xy/a");
  });
});

describe("site text classification", () => {
  it("keeps text editable only when it is valid UTF-8 without NUL", () => {
    const crlf = classifyBytes(6, encode("a\r\nb\r\n"));
    expect(crlf).toEqual({ kind: "text", text: "a\nb\n", bom: false, eol: "crlf" });
    expect(classifyBytes(2, encode("a\n")).eol).toBe("lf");
    expect(classifyBytes(4, encode("a\r\nb").slice(0, 4)).kind).toBe("text");
    expect(classifyBytes(3, bytes(0x61, 0x00, 0x62))).toEqual({ kind: "binary" });
    expect(classifyBytes(2, bytes(0xff, 0xfe))).toEqual({ kind: "binary" });
    expect(classifyBytes(0, new Uint8Array())).toEqual({ kind: "text", text: "", bom: false, eol: "lf" });
    expect(classifyBytes(EDIT_LIMIT_BYTES + 1, new Uint8Array())).toEqual({ kind: "oversize" });
  });

  it("records and restores BOM and line endings", () => {
    const bom = bytes(0xef, 0xbb, 0xbf, 0x61, 0x0a);
    expect(classifyBytes(bom.length, bom)).toEqual({ kind: "text", text: "a\n", bom: true, eol: "lf" });
    expect(Array.from(encodeText("a\nb\n", { bom: true, eol: "crlf" }))).toEqual([
      0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0x0a
    ]);
    expect(Array.from(encodeText("a\r\nb", { eol: "lf" }))).toEqual(Array.from(encode("a\nb")));
  });

  it("recognizes raster signatures without using file extensions", () => {
    expect(imageMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe("image/png");
    expect(imageMime(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(imageMime(encode("GIF89a"))).toBe("image/gif");
    expect(imageMime(encode("RIFF0000WEBP"))).toBe("image/webp");
    expect(imageMime(encode("not an image"))).toBeNull();
    expect(imageMime(bytes(0x50, 0x4b, 0x03, 0x04))).toBeNull();
  });
});

describe("site upload and move planning", () => {
  it("suggests copy names without losing extensions", () => {
    expect(suggestCopyName("a.txt", new Set(["a.txt", "a (2).txt"]))).toBe("a (3).txt");
    expect(suggestCopyName("archive.tar.gz", new Set(["archive.tar.gz"]))).toBe("archive.tar (2).gz");
    expect(suggestCopyName(".env", new Set([".env"]))).toBe(".env (2)");
    expect(suggestCopyName(".env", new Set([".env"]), true)).toBe(".env (2)");
    expect(suggestCopyName("notes", new Set(["notes"]), true)).toBe("notes (2)");
  });

  it("plans flat uploads and never overwrites from the same batch", async () => {
    const existing = new Map([["a.txt", "file"], ["folder", "dir"]]);
    const nodes = [
      { type: "file", name: "a.txt", file: "A" },
      { type: "file", name: "a.txt", file: "B" },
      { type: "file", name: "folder", file: "C" },
      { type: "file", name: "b.txt", file: "D" }
    ];
    const keep = await planUploadTree(nodes, "keep-both", async () => existing);
    expect(keep.actions.map((action) => [action.op, action.name])).toEqual([
      ["write", "a (2).txt"],
      ["write", "a (3).txt"],
      ["write", "folder (2)"],
      ["write", "b.txt"]
    ]);
    expect(keep.conflicts).toHaveLength(3);

    const overwrite = await planUploadTree(nodes, "overwrite", async () => existing);
    expect(overwrite.actions.map((action) => [action.op, action.name])).toEqual([
      ["overwrite", "a.txt"],
      ["skip", "a.txt"],
      ["skip", "folder"],
      ["write", "b.txt"]
    ]);
    expect(overwrite.conflicts[0].canOverwrite).toBe(true);
    expect(overwrite.conflicts[1].canOverwrite).toBe(false);
  });

  it("merges existing folders and plans their missing subfolders first", async () => {
    const existing = new Map([
      ["docs", "dir"]
    ]);
    const tree = [
      {
        type: "dir",
        name: "docs",
        children: [
          { type: "file", name: "a.md", file: "A" },
          {
            type: "dir",
            name: "deep",
            children: [{ type: "file", name: "b.md", file: "B" }]
          }
        ]
      },
      { type: "dir", name: "empty", children: [] }
    ];
    const plan = await planUploadTree(tree, "skip", async (dir) => {
      if (dir === "docs") return new Map([["a.md", "file"]]);
      return existing;
    });
    expect(plan.actions.map((action) => [action.op, action.dir, action.name])).toEqual([
      ["skip", "docs", "a.md"],
      ["mkdir", "docs", "deep"],
      ["write", "docs/deep", "b.md"],
      ["mkdir", "", "empty"]
    ]);
    expect(plan.conflicts.map((conflict) => `${conflict.dir}/${conflict.name}`)).toEqual(["docs/a.md"]);
  });

  it("renames a folder that collides with an existing file when keeping both", async () => {
    const plan = await planUploadTree(
      [{ type: "dir", name: "docs", children: [{ type: "file", name: "a.md", file: "A" }] }],
      "keep-both",
      async () => new Map([["docs", "file"]])
    );
    expect(plan.actions.map((action) => [action.op, action.dir, action.name])).toEqual([
      ["mkdir", "", "docs (2)"],
      ["write", "docs (2)", "a.md"]
    ]);
    expect(plan.conflicts[0].canOverwrite).toBe(false);
  });

  it("plans moves with rename or skip conflict policies", () => {
    const items = [
      { name: "a.txt", kind: "file" },
      { name: "b.txt", kind: "file" }
    ];
    const existing = new Map([["b.txt", "file"], ["c.txt", "file"]]);
    expect(planMove(items, "keep-both", existing).actions.map((action) => [action.op, action.name])).toEqual([
      ["move", "a.txt"],
      ["move", "b (2).txt"]
    ]);
    expect(planMove(items, "skip", existing).actions.map((action) => [action.op, action.name])).toEqual([
      ["move", "a.txt"],
      ["skip", "b.txt"]
    ]);
  });
});

describe("site upload trees", () => {
  it("turns a folder picker's relative paths into nested nodes", () => {
    const files = [
      { name: "a.txt", webkitRelativePath: "docs/a.txt" },
      { name: "b.txt", webkitRelativePath: "docs/deep/b.txt" },
      { name: "c.txt", webkitRelativePath: "docs/c.txt" }
    ];
    const tree = buildUploadTree(files);
    expect(tree).toHaveLength(1);
    expect(tree[0].type).toBe("dir");
    expect(tree[0].name).toBe("docs");
    expect(tree[0].children.map((node) => [node.type, node.name])).toEqual([
      ["dir", "deep"],
      ["file", "a.txt"],
      ["file", "c.txt"]
    ]);
    expect(tree[0].children[0].children[0]).toMatchObject({ type: "file", name: "b.txt" });
    expect(fileNodes(files).map((node) => node.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });
});
