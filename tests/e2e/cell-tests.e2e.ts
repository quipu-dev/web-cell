import { afterAll, beforeAll, it } from "vitest";
import { assert, waitFor } from "../support/cdp.mjs";
import { createEnv } from "../support/env.mjs";

let env;
let cdp;

beforeAll(async () => {
  env = await createEnv();
  cdp = env.cdp;
});

afterAll(async () => {
  await env?.close();
});

async function runTest(message: string) {
  const before = await cdp.evaluate(`window.__webCell.cell.records().then((records) => records.length)`);
  await cdp.evaluate(`window.__webCell.cell.send(${JSON.stringify(message)})`);
  await waitFor(
    cdp,
    "test tool result",
    `(async () => {
      const records = await window.__webCell.cell.records();
      return records.length > ${before} && records.some((record, index) =>
        index >= ${before} && record.type === "tool/result" && record.data.name === "test"
      );
    })()`,
    180_000
  );
  await waitFor(cdp, "test turn settled", "window.__webCell && window.__webCell.cell.running === false", 180_000);
  return await cdp.evaluate(`(async () => {
    const records = await window.__webCell.cell.records();
    return records.filter((record, index) =>
      index >= ${before} && record.type === "tool/result" && record.data.name === "test"
    ).at(-1)?.data;
  })()`);
}

const FIXTURES = {
  "src/fixtures/dom.browser.test.ts": `import { describe, expect, it } from "vitest";
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import "./dom.css";

function Counter() {
  const [value] = useState(7);
  return createElement("span", null, String(value));
}

describe("browser fixture", () => {
  it("has a real document", () => {
    expect(typeof document).toBe("object");
  });

  it("renders React and applies CSS", () => {
    const host = document.createElement("div");
    host.id = "fixture-root";
    document.body.appendChild(host);
    const root = createRoot(host);
    flushSync(() => root.render(createElement(Counter)));
    expect(host.textContent).toBe("7");
    expect(getComputedStyle(host).color).toBe("rgb(1, 2, 3)");
    flushSync(() => root.unmount());
    host.remove();
  });
});
`,
  "src/fixtures/dom.css": "#fixture-root { color: rgb(1, 2, 3); }\n",
  "src/fixtures/fail.test.ts": `import { describe, expect, it } from "vitest";
describe("failure fixture", () => {
  it("fails on purpose", () => {
    expect(1).toBe(2);
  });
});
`,
  "src/fixtures/empty.test.ts": "export const nothing = 1;\n",
  "src/fixtures/node.test.ts": `import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
describe("node fixture", () => {
  it("uses node", () => {
    expect(typeof readFileSync).toBe("function");
  });
});
`,
  "src/fixtures/broken.test.ts": "export const broken = ;\n",
  "src/fixtures/isolation/a.test.ts": `globalThis.__cellFixtureIsolation = "a";
import { describe, expect, it } from "vitest";
describe("isolation a", () => {
  it("sets a global", () => {
    expect(globalThis.__cellFixtureIsolation).toBe("a");
  });
});
`,
  "src/fixtures/isolation/b.test.ts": `import { describe, expect, it } from "vitest";
describe("isolation b", () => {
  it("does not see a", () => {
    expect(globalThis.__cellFixtureIsolation).toBeUndefined();
  });
});
`,
  "src/fixtures/filter.test.ts": `import { describe, expect, it } from "vitest";
describe("filter fixture", () => {
  it("要运行", () => {
    expect(1).toBe(1);
  });

  it("其他", () => {
    expect(1).toBe(2);
  });
});
`
};

it("runs every template test in the cell's browser test runtime", async () => {
  const result = await runTest("运行测试");
  assert(result && result.ok !== false, "the template test suite passes in the cell browser");
  assert(String(result.preview).includes("测试通过"), "the tool reports a passing summary");
  assert(
    !env.site.requests.includes("/test/runner.html"),
    "the test frame does not navigate to a redirected runner.html"
  );
  assert(
    env.model.toolSchemas.some((tools) =>
      tools.some((tool) => (tool.function?.name ?? tool.name) === "test")
    ),
    "the test tool is exposed to the model"
  );
});

it("runs failing and browser-only fixtures through the real cell tool", async () => {
  const id = await env.createCell("fixtures");
  await env.openCell(id);
  for (const [path, content] of Object.entries(FIXTURES)) {
    await cdp.evaluate(`window.__webCell.cell.vfs.writeText(${JSON.stringify(path)}, ${JSON.stringify(content)})`);
  }

  const passed = await runTest("运行测试 src/fixtures/dom.browser.test.ts");
  assert(passed && passed.ok !== false, "browser-only fixture passes");
  assert(String(passed.preview).includes("测试通过"), "browser-only fixture reports success");

  const failed = await runTest("运行测试 src/fixtures/fail.test.ts");
  assert(failed && failed.ok === false, "a failing test fails the tool");
  assert(String(failed.preview).includes("测试失败"), "failure summary is reported");
  assert(String(failed.preview).includes("failure fixture › fails on purpose"), "failure names the test");
  assert(String(failed.preview).includes("expected 1 to be 2"), "failure keeps the matcher message");

  const empty = await runTest("运行测试 src/fixtures/empty.test.ts");
  assert(empty && empty.ok === false, "a file without tests is an error");
  assert(String(empty.preview).includes("没有注册任何用例"), "empty test file is reported");

  const node = await runTest("运行测试 src/fixtures/node.test.ts");
  assert(node && node.ok === false, "a Node import fails the browser test build");
  assert(String(node.preview).includes("Node 内置模块"), "Node import error is explicit");
  assert(String(node.preview).includes("node:fs"), "Node import error names the module");

  const broken = await runTest("运行测试 src/fixtures/broken.test.ts");
  assert(broken && broken.ok === false, "a syntax error fails the browser test build");
  assert(String(broken.preview).includes("构建测试失败"), "syntax error is reported as a build failure");

  const isolated = await runTest("运行测试 src/fixtures/isolation");
  assert(isolated && isolated.ok !== false, "two files run in separate browser environments");
  assert(String(isolated.preview).includes("2 个文件"), "the directory filter selects both files");

  const filtered = await runTest("运行测试 src/fixtures/filter.test.ts 要运行");
  assert(filtered && filtered.ok !== false, "the name filter skips the failing test");
  assert(String(filtered.preview).includes("1 个用例"), "the name filter selects one test");

  const missing = await runTest("运行测试 src/fixtures/missing.test.ts");
  assert(missing && missing.ok === false, "a missing path is not a pass");
  assert(String(missing.preview).includes("没有找到测试文件"), "missing path is reported");
});
