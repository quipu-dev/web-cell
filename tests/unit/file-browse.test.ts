import { describe, expect, it } from "vitest";
import { breadcrumbParts, foldBreadcrumb, sortEntries } from "../../site/files/browse.js";
import { createSelectionModel } from "../../site/files/selection.js";

const entry = (name: string, kind: "dir" | "file", size?: number, mtime?: number) => ({
  name,
  kind,
  size,
  mtime
});

describe("site file browsing order", () => {
  it("keeps directories first and sorts only files by the chosen key", () => {
    const entries = [
      entry("b.txt", "file", 4, 30),
      entry("a", "dir"),
      entry("a.txt", "file", 8, 10),
      entry("z", "dir")
    ];
    expect(sortEntries(entries, "name").map((item) => item.name)).toEqual(["a", "z", "a.txt", "b.txt"]);
    expect(sortEntries(entries, "size").map((item) => item.name)).toEqual(["a", "z", "a.txt", "b.txt"]);
    expect(sortEntries(entries, "mtime").map((item) => item.name)).toEqual(["a", "z", "b.txt", "a.txt"]);
  });
});

describe("site breadcrumb folding", () => {
  it("splits the current path from the root", () => {
    expect(breadcrumbParts("")).toEqual([{ name: "根", path: "" }]);
    expect(breadcrumbParts("cells/x/src")).toEqual([
      { name: "根", path: "" },
      { name: "cells", path: "cells" },
      { name: "x", path: "cells/x" },
      { name: "src", path: "cells/x/src" }
    ]);
  });

  it("keeps deeper segments and exposes hidden ancestors", () => {
    const parts = breadcrumbParts("a/b/c/d/e/f/g");
    const wide = foldBreadcrumb(parts);
    expect(wide.visible.map((part) => part.path)).toEqual([
      "",
      "a/b/c",
      "a/b/c/d",
      "a/b/c/d/e",
      "a/b/c/d/e/f",
      "a/b/c/d/e/f/g"
    ]);
    expect(wide.hidden.map((part) => part.name)).toEqual(["a", "b"]);

    const compact = foldBreadcrumb(parts, { compact: true });
    expect(compact.visible.map((part) => part.name)).toEqual(["根", "f", "g"]);
    expect(compact.hidden.map((part) => part.name)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("leaves short paths untouched", () => {
    const parts = breadcrumbParts("cells/x");
    expect(foldBreadcrumb(parts)).toEqual({ visible: parts, hidden: [] });
    expect(foldBreadcrumb(parts, { compact: true })).toEqual({ visible: parts, hidden: [] });
  });
});

describe("site file selection mode", () => {
  it("starts inactive and ignores selection changes until entered", () => {
    const selection = createSelectionModel();
    expect(selection.isActive()).toBe(false);
    selection.toggle("a");
    selection.selectAll(["a", "b"]);
    expect(selection.names()).toEqual([]);
    selection.enter();
    expect(selection.isActive()).toBe(true);
    selection.toggle("a");
    expect(selection.names()).toEqual(["a"]);
    selection.leave();
    expect(selection.isActive()).toBe(false);
    expect(selection.names()).toEqual([]);
  });

  it("toggles multiple entries, selects ranges from the anchor, and syncs removals", () => {
    const selection = createSelectionModel();
    selection.enter();
    selection.toggle("a");
    selection.toggle("b");
    expect(selection.names()).toEqual(["a", "b"]);
    selection.selectRange(["a", "b", "c", "d"], "d");
    expect(selection.names()).toEqual(["b", "c", "d"]);
    selection.sync(new Set(["b", "d"]));
    expect(selection.names()).toEqual(["b", "d"]);
    selection.clear();
    expect(selection.size).toBe(0);
  });

  it("replaces a selection for single-row renames and failed deletions", () => {
    const selection = createSelectionModel();
    selection.enter();
    selection.replace(["old"], "old");
    selection.replace(["new"], "new");
    expect(selection.names()).toEqual(["new"]);
    expect(selection.anchor).toBe("new");
    selection.replace([]);
    expect(selection.names()).toEqual([]);
    expect(selection.anchor).toBeNull();
  });
});
