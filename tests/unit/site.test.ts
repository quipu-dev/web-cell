import { describe, expect, it } from "vitest";
import { parseSiteRoute } from "../../site/home.js";
import { escapeHtml, fileHash, parentPath } from "../../site/ui.js";

describe("site routing and helpers", () => {
  it("recognizes the three site pages and scoped file paths", () => {
    expect(parseSiteRoute("#/")).toEqual({ page: "cells" });
    expect(parseSiteRoute("#/settings")).toEqual({ page: "settings" });
    expect(parseSiteRoute("#/files")).toEqual({ page: "files", path: "" });
    expect(parseSiteRoute("#/files/cells/a%20b/src/App.tsx")).toEqual({
      page: "files",
      path: "cells/a b/src/App.tsx"
    });
  });

  it("round-trips file paths through the hash helper", () => {
    expect(fileHash("")).toBe("#/files");
    expect(parentPath("cells/x/src/App.tsx")).toBe("cells/x/src");
    expect(parentPath("one.txt")).toBe("");
  });

  it("escapes markup and quotes for interpolated HTML", () => {
    expect(escapeHtml('<a href="x">&\'</a>')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;'&lt;/a&gt;");
  });
});
