import { describe, expect, it } from "vitest";
import { formatTestResult } from "./test.js";
import type { TestFileResult, TestRunResult } from "./test-types.js";

function file(overrides: Partial<TestFileResult> = {}): TestFileResult {
  return {
    file: "src/host/example.test.ts",
    total: 1,
    passed: 1,
    failed: 0,
    durationMs: 1,
    failures: [],
    ...overrides
  };
}

function run(files: TestFileResult[], overrides: Partial<TestRunResult> = {}): TestRunResult {
  return {
    files,
    total: files.reduce((sum, item) => sum + item.total, 0),
    passed: files.reduce((sum, item) => sum + item.passed, 0),
    failed: files.reduce((sum, item) => sum + item.failed, 0),
    durationMs: 1,
    ...overrides
  };
}

describe("test result formatting", () => {
  it("summarizes a clean run", () => {
    expect(formatTestResult(run([file(), file({ file: "src/shell/other.test.ts", passed: 2, total: 2 })]))).toEqual({
      text: "测试通过：2 个文件，3 个用例。"
    });
  });

  it("lists failing tests with their file and message", () => {
    const result = formatTestResult(
      run([
        file({
          passed: 0,
          failed: 1,
          failures: [{ name: "suite › failing", message: "expected 1 to be 2" }]
        })
      ])
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("测试失败：1 个文件，1 个用例失败");
    expect(result.text).toContain("src/host/example.test.ts");
    expect(result.text).toContain("✗ suite › failing");
    expect(result.text).toContain("expected 1 to be 2");
  });

  it("reports build and load errors separately from test failures", () => {
    const result = formatTestResult(
      run([
        file({
          total: 0,
          passed: 0,
          failed: 0,
          loadError: "构建测试失败：\ncell:src/x.test.ts:1:1 lost"
        })
      ])
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("1 个加载错误");
    expect(result.text).toContain("✗ 构建测试失败：");
    expect(result.text).toContain("cell:src/x.test.ts:1:1 lost");
  });

  it("reports cancelled, empty and filter-only runs", () => {
    expect(formatTestResult(run([], { cancelled: true }))).toEqual({ text: "测试已停止", isError: true });
    expect(formatTestResult(run([])).text).toContain("没有找到测试文件");
    const noMatch = formatTestResult(run([file({ passed: 0, total: 2 })]));
    expect(noMatch.isError).toBe(true);
    expect(noMatch.text).toContain("没有匹配测试条件的用例");
    expect(noMatch.text).toContain("2 个用例");
  });

  it("truncates long failure output", () => {
    const failures = Array.from({ length: 60 }, (_, index) => ({
      name: `failure ${index}`,
      message: "x".repeat(400)
    }));
    const result = formatTestResult(run([file({ passed: 0, failed: 60, failures })]));
    expect(result.text.length).toBeLessThan(9000);
    expect(result.text).toContain("输出已截断");
  });
});
