/**
 * Formats the structured result of a browser test run for the model. The test
 * tool itself never writes files or swaps generations: it runs the current
 * source and reports.
 */
import type { TestRunResult } from "./test-types.js";

const MAX_FAILURES = 40;
const MAX_TEXT = 8000;

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

export function formatTestResult(result: TestRunResult): { text: string; isError?: boolean } {
  if (result.cancelled === true) return { text: "测试已停止", isError: true };
  if (result.files.length === 0) {
    return { text: "没有找到测试文件（src/**/*.test.ts(x)）。", isError: true };
  }
  const loadErrors = result.files.filter((file) => file.loadError !== undefined).length;
  if (result.total > 0 && result.passed === 0 && result.failed === 0 && loadErrors === 0) {
    return {
      text: `没有匹配测试条件的用例（共 ${result.total} 个用例）。`,
      isError: true
    };
  }
  const failedFiles = result.files.filter((file) => file.failed > 0 || file.loadError !== undefined).length;
  if (result.failed === 0 && loadErrors === 0) {
    return { text: `测试通过：${result.files.length} 个文件，${result.passed} 个用例。` };
  }
  const lines: string[] = [
    `测试失败：${failedFiles} 个文件，${result.failed} 个用例失败${loadErrors > 0 ? `，${loadErrors} 个加载错误` : ""}（共 ${result.files.length} 个文件，${result.passed} 个用例通过）。`
  ];
  let shown = 0;
  for (const file of result.files) {
    if (file.failed === 0 && file.loadError === undefined) continue;
    lines.push(file.file);
    if (file.loadError !== undefined) {
      const [first, ...rest] = file.loadError.split("\n");
      lines.push(`  ✗ ${first ?? "加载失败"}`);
      for (const line of rest) lines.push(`    ${line}`);
      shown += 1;
    }
    for (const failure of file.failures) {
      if (shown >= MAX_FAILURES) break;
      lines.push(`  ✗ ${failure.name}`);
      lines.push(indent(failure.message || "（没有错误信息）", "    "));
      shown += 1;
    }
    if (shown >= MAX_FAILURES) break;
  }
  if (shown >= MAX_FAILURES) lines.push(`…还有更多失败（最多显示 ${MAX_FAILURES} 条）`);
  let text = lines.join("\n");
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n…（输出已截断）`;
  return { text, isError: true };
}
