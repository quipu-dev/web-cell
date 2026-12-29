import { describe, expect, it } from "vitest";
import { formatVerifyResult } from "./verify.js";

describe("verify result formatting", () => {
  it("reports a clean pass with the checked file count", () => {
    expect(formatVerifyResult({ ok: true, files: 49, errors: [] })).toEqual({
      text: "类型检查通过（49 个文件，0 个错误）。"
    });
  });

  it("formats diagnostics with location, code and message", () => {
    const result = formatVerifyResult({
      ok: true,
      files: 3,
      errors: [{ file: "src/stage/App.tsx", line: 2, column: 7, code: 2322, message: "Type 'string' is not assignable to type 'number'." }]
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("类型检查发现 1 个错误");
    expect(result.text).toContain("src/stage/App.tsx(2,7): error TS2322: Type 'string' is not assignable to type 'number'.");
  });

  it("caps long error lists and reports the remainder", () => {
    const errors = Array.from({ length: 45 }, (_, index) => ({
      file: "src/a.ts",
      line: index + 1,
      column: 1,
      code: 2322,
      message: "bad"
    }));
    const result = formatVerifyResult({ ok: true, files: 1, errors });
    expect(result.text).toContain(`类型检查发现 45 个错误`);
    expect(result.text).toContain("…还有 5 条错误");
    expect(result.text.split("\n").filter((line) => line.includes("error TS2322")).length).toBe(40);
  });

  it("surfaces a worker failure as an error result", () => {
    const result = formatVerifyResult({ ok: false, error: "TypeScript 编译器加载失败" });
    expect(result).toEqual({ text: "类型检查失败：TypeScript 编译器加载失败", isError: true });
  });
});
