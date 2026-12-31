import { describe, expect, it } from "vitest";
import { hashBuildInputs } from "../../site/build-cache.js";
import { cellImportToken, renderCellImports } from "../../site/build-tokens.js";

const encoder = new TextEncoder();

describe("cell build input key", () => {
  it("normalizes file and binding order and covers contents, paths and runtime version", async () => {
    const files: [string, Uint8Array][] = [
      ["src/b.ts", encoder.encode("b")],
      ["src/a.ts", encoder.encode("a")]
    ];
    const key = await hashBuildInputs(files, ["react", "is-odd"], "runtime-1");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashBuildInputs([...files].reverse(), ["is-odd", "react"], "runtime-1")).toBe(key);
    expect(await hashBuildInputs([["src/b.ts", encoder.encode("B")], files[1]!], ["react", "is-odd"], "runtime-1")).not.toBe(key);
    expect(await hashBuildInputs([["src/renamed.ts", files[0]![1]], files[1]!], ["react", "is-odd"], "runtime-1")).not.toBe(key);
    expect(await hashBuildInputs(files, ["react"], "runtime-1")).not.toBe(key);
    expect(await hashBuildInputs(files, ["react", "is-odd"], "runtime-2")).not.toBe(key);
    expect(await hashBuildInputs([files[0]!], ["react", "is-odd"], "runtime-1")).not.toBe(key);
  });
});

describe("cell build import tokens", () => {
  it("encodes specifiers and replaces every bound token, longer specifiers first", () => {
    expect(cellImportToken("react")).toBe("__CELL_IMPORT:react;");
    expect(cellImportToken("react/jsx-runtime")).toBe("__CELL_IMPORT:react%2Fjsx-runtime;");
    const rendered = renderCellImports(
      `import "${cellImportToken("react")}";import "${cellImportToken("react-dom")}";`,
      {
        react: "blob:react",
        "react-dom": "blob:react-dom"
      }
    );
    expect(rendered).toBe('import "blob:react";import "blob:react-dom";');
  });

  it("rejects a token whose binding is missing, including a longer specifier with a bound prefix", () => {
    expect(() => renderCellImports('import "__CELL_IMPORT:missing;";', {})).toThrow("未绑定");
    expect(() => renderCellImports('import "__CELL_IMPORT:react-dom;";', { react: "blob:react" })).toThrow("未绑定");
  });
});
