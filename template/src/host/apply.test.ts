import { describe, expect, it } from "vitest";
import { checkBoundary } from "./apply.js";
import type { Vfs } from "./vfs.js";

function treeVfs(files: Record<string, string>): Vfs {
  const map = new Map(Object.entries(files));
  return {
    async list(path: string) {
      const prefix = path === "" || path === "." ? "" : `${path}/`;
      const entries = new Map<string, { name: string; kind: "file" | "dir" }>();
      for (const key of map.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash < 0) entries.set(rest, { name: rest, kind: "file" });
        else {
          const dir = rest.slice(0, slash);
          entries.set(dir, { name: dir, kind: "dir" });
        }
      }
      return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    async readText(path: string) {
      const value = map.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      return value;
    }
  } as unknown as Vfs;
}

const tokensCss = ":root { --fg: #fff; --card: #000; }\n";

function base(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "src/ui/tokens.css": tokensCss,
    "src/shell/shell.css": ".row { color: var(--fg); background: var(--card); }\n",
    "src/shell/view.tsx": 'import { useState } from "react";\nexport const x = useState;\n',
    "src/stage/App.tsx": "export default function Stage() { return null; }\n",
    ...extra
  };
}

describe("apply boundary check", () => {
  it("accepts the template shape", async () => {
    expect(await checkBoundary(treeVfs(base()))).toEqual([]);
  });

  it("rejects an uninstalled bare import in stage and shell", async () => {
    const violations = await checkBoundary(
      treeVfs(
        base({
          "src/stage/App.tsx": 'import x from "left-pad";\nexport default function Stage() { return x; }\n',
          "src/shell/view.tsx": 'import y from "lodash";\nexport const z = y;\n'
        })
      )
    );
    expect(violations.some((line) => line.includes("stage 不能导入 left-pad"))).toBe(true);
    expect(violations.some((line) => line.includes("shell 不能导入 lodash"))).toBe(true);
  });

  it("allows packages installed through deps.json", async () => {
    const violations = await checkBoundary(
      treeVfs(
        base({
          "deps.json": JSON.stringify({
            packages: { "is-odd": { version: "3.0.1", integrity: "sha512-x", chunk: "vendor/deps/is-odd.js", externals: [], dependencies: {} } }
          }),
          "src/stage/App.tsx": 'import isOdd from "is-odd";\nexport default function Stage() { return isOdd(1); }\n'
        })
      )
    );
    expect(violations).toEqual([]);
  });

  it("rejects relative imports that escape their directory", async () => {
    const violations = await checkBoundary(
      treeVfs(base({ "src/shell/view.tsx": 'import x from "../stage/App.js";\nexport const y = x;\n' }))
    );
    expect(violations.some((line) => line.includes("越出 src/shell"))).toBe(true);
  });

  it("enforces the token-only stylesheet rule", async () => {
    const ownVariable = await checkBoundary(
      treeVfs(base({ "src/shell/shell.css": ":root { --fg: red; }\n.row { color: var(--fg); }\n" }))
    );
    expect(ownVariable.some((line) => line.includes("不能定义 :root"))).toBe(true);
    expect(ownVariable.some((line) => line.includes("不能定义自己的变量"))).toBe(true);
    const missing = await checkBoundary(
      treeVfs(base({ "src/shell/shell.css": ".row { color: var(--nope); }\n" }))
    );
    expect(missing.some((line) => line.includes("tokens.css 没有的变量：--nope"))).toBe(true);
    const noTokens = await checkBoundary(treeVfs({ "src/stage/App.tsx": "export default function Stage() { return null; }\n" }));
    expect(noTokens).toContain("缺少 src/ui/tokens.css");
  });

  it("keeps the page from runtime-importing the host and vice versa", async () => {
    const pageImportsHost = await checkBoundary(
      treeVfs(
        base({
          "src/host/cell.ts": "export const host = 1;\n",
          "src/ui/App.tsx": 'import { host } from "../host/cell.js";\nexport const x = host;\n'
        })
      )
    );
    expect(pageImportsHost.some((line) => line.includes("页面不能运行时导入宿主"))).toBe(true);

    const hostImportsPage = await checkBoundary(
      treeVfs(
        base({
          "src/host/cell.ts": 'import Stage from "../stage/App.js";\nexport const host = Stage;\n'
        })
      )
    );
    expect(hostImportsPage.some((line) => line.includes("宿主不能运行时导入页面"))).toBe(true);

    const typeOnly = await checkBoundary(
      treeVfs(
        base({
          "src/host/cell.ts": "export type Host = { name: string };\nexport const host = 1;\n",
          "src/ui/App.tsx": 'import type { Host } from "../host/cell.js";\nexport const x: Host | undefined = undefined;\n'
        })
      )
    );
    expect(typeOnly).toEqual([]);
  });

  it("skips test files", async () => {
    const violations = await checkBoundary(
      treeVfs(base({ "src/shell/view.test.ts": 'import fs from "node:fs";\nexport const x = fs;\n' }))
    );
    expect(violations).toEqual([]);
  });
});
