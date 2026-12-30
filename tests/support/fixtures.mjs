export const STAGE_HELLO = `export default function Stage(_props: { cell: unknown }) {
  return <div style={{ padding: 24, fontSize: 20 }}>Hello from the cell</div>;
}
`;

export const STAGE_AUTO = `export default function Stage(_props: { cell: unknown }) {
  return <div style={{ padding: 24, fontSize: 20 }}>Auto-updated cell</div>;
}
`;

export const STAGE_BAD_TYPES = `export default function Stage(_props: { cell: unknown }) {
  const count: number = "not a number";
  return <div style={{ padding: 24, fontSize: 20 }}>{count}</div>;
}
`;

export const STAGE_DEPS = `import { useState } from "react";
import isOdd from "is-odd";
import { useLabel } from "stub-react-hook";

export default function Stage(_props: { cell: unknown }) {
  const [count] = useState(3);
  const label = useLabel();
  return (
    <div style={{ padding: 24, fontSize: 20 }}>
      {isOdd(count) ? "奇数" : "偶数"} · {label}
    </div>
  );
}
`;

export function jsWriteFile(cellId, path, content) {
  const parts = path.split("/");
  const name = parts.pop();
  const dirs = ["cells", cellId, ...parts];
  const code = [
    "const root = await navigator.storage.getDirectory();",
    "let dir = root;",
    `for (const part of ${JSON.stringify(dirs)}) dir = await dir.getDirectoryHandle(part, { create: true });`,
    `const handle = await dir.getFileHandle(${JSON.stringify(name)}, { create: true });`,
    "const writable = await handle.createWritable();",
    `await writable.write(${JSON.stringify(content)});`,
    "await writable.close();",
    'return "ok";'
  ].join("\n");
  return { name: "js", args: { code } };
}

export function jsAddProbeTool(cellId) {
  const marker = '  const byName = new Map(tools.map((tool) => [tool.name, tool]));';
  const injected =
    '  define("probe_extra", "probe extra tool", { type: "object", additionalProperties: false, properties: {} }, "probe extra", [], async () => ({ text: "probe" }));\n' +
    marker;
  const code = [
    "const root = await navigator.storage.getDirectory();",
    "let dir = root;",
    `for (const part of ${JSON.stringify(["cells", cellId, "src", "host"])}) dir = await dir.getDirectoryHandle(part);`,
    'const handle = await dir.getFileHandle("tools.ts");',
    "const text = await (await handle.getFile()).text();",
    `const marker = ${JSON.stringify(marker)};`,
    `const injected = ${JSON.stringify(injected)};`,
    'if (!text.includes("probe_extra")) {',
    '  if (!text.includes(marker)) throw new Error("tools marker missing");',
    "  const writable = await handle.createWritable();",
    "  await writable.write(text.replace(marker, injected));",
    "  await writable.close();",
    "}",
    'return "ok";'
  ].join("\n");
  return { name: "js", args: { code } };
}

export function tarBytes(files) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    chunks.push(header, padded);
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

export const STUB_PACKAGES = {
  "is-number": {
    version: "7.0.0",
    files: {
      "package.json": JSON.stringify({ name: "is-number", version: "7.0.0", main: "index.js" }),
      "index.js": 'module.exports = function isNumber(value) { return typeof value === "number"; };\n'
    }
  },
  "is-odd": {
    version: "3.0.1",
    files: {
      "package.json": JSON.stringify({
        name: "is-odd",
        version: "3.0.1",
        main: "index.js",
        dependencies: { "is-number": "^7.0.0" }
      }),
      "index.js":
        'const isNumber = require("is-number");\nmodule.exports = function isOdd(value) {\n  if (!isNumber(value)) throw new TypeError("expected a number");\n  return Math.abs(value % 2) === 1;\n};\n'
    }
  },
  "stub-react-hook": {
    version: "1.0.0",
    files: {
      "package.json": JSON.stringify({ name: "stub-react-hook", version: "1.0.0", module: "module.js", main: "module.js" }),
      "module.js":
        'import { useState } from "react";\nexport function useLabel() {\n  const [value] = useState("hook-ok");\n  return value;\n}\n'
    }
  },
  "bad-integrity": {
    version: "1.0.0",
    files: {
      "package.json": JSON.stringify({ name: "bad-integrity", version: "1.0.0", main: "index.js" }),
      "index.js": "module.exports = 1;\n"
    }
  }
};
