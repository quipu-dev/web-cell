/**
 * Builds `dist/site/` — the static site deployed to Cloudflare Pages:
 *  - `site/*` copied as-is (boot layer: home, file browser, loader);
 *  - `template/**` copied with `template-manifest.json` (a browser cannot list
 *    static directories, so the manifest lists every file);
 *  - `vendor/*.js` prebundled React & friends with `__VENDOR:` placeholders for
 *    cross-vendor imports, plus `vendor-manifest.json`;
 *  - `esbuild/esbuild.js` + `esbuild/esbuild.wasm` from esbuild-wasm.
 */
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "site");
const require = createRequire(import.meta.url);

async function walk(dir, base = dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, base)));
    else files.push(relative(base, full).split("\\").join("/"));
  }
  return files.sort();
}

function namedEntry(pkg, keys) {
  const valid = keys.filter((key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key));
  return `export { ${valid.join(", ")} } from "${pkg}";\n`;
}

const vendorExternals = {
  name: "vendor-externals",
  setup(build) {
    build.onResolve({ filter: /^(react|react-dom|react\/jsx-runtime|react\/jsx-dev-runtime|react-dom\/client)$/ }, (args) => {
      if (args.importer === "" || args.importer === "<stdin>") return null;
      return { path: `__VENDOR:${args.path}`, external: true };
    });
  }
};

const vendorEntries = {
  "react.js": namedEntry("react", Object.keys(require("react"))),
  "react-jsx-runtime.js": namedEntry("react/jsx-runtime", Object.keys(require("react/jsx-runtime"))),
  "react-dom.js": namedEntry("react-dom", Object.keys(require("react-dom"))),
  "react-dom-client.js": namedEntry("react-dom/client", Object.keys(require("react-dom/client"))),
  "react-markdown.js": `export { default } from "react-markdown";\n`,
  "remark-gfm.js": `export { default } from "remark-gfm";\n`
};

async function main() {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  // 1. site boot layer
  for (const file of await walk(join(root, "site"))) {
    await mkdir(dirname(join(out, file)), { recursive: true });
    await cp(join(root, "site", file), join(out, file));
  }

  // 2. template closure + manifest
  const templateFiles = await walk(join(root, "template"));
  for (const file of templateFiles) {
    await mkdir(dirname(join(out, "template", file)), { recursive: true });
    await cp(join(root, "template", file), join(out, "template", file));
  }
  await writeFile(join(out, "template-manifest.json"), `${JSON.stringify({ files: templateFiles }, null, 2)}\n`);

  // 3. vendor bundles + manifest
  await mkdir(join(out, "vendor"), { recursive: true });
  const vendorFiles = Object.keys(vendorEntries);
  for (const [name, contents] of Object.entries(vendorEntries)) {
    const result = await esbuild.build({
      stdin: { contents, resolveDir: root, loader: "js" },
      bundle: true,
      format: "esm",
      write: false,
      minify: true,
      platform: "browser",
      target: "es2022",
      plugins: [vendorExternals],
      logLevel: "silent"
    });
    let text = result.outputFiles[0].text;
    // CJS packages (react-dom) call require() for their React dependency. The
    // banner gives the bundle an ESM import plus a `require` the esbuild
    // helper will pick up; the `__VENDOR:` tokens become blob URLs at load.
    const tokens = [...new Set([...text.matchAll(/__VENDOR:[a-z\-/]+/g)].map((match) => match[0]))];
    if (tokens.length > 0) {
      const imports = tokens.map((token, index) => `import * as __dep${index} from ${JSON.stringify(token)};`).join("\n");
      const cases = tokens
        .map((token, index) => `if (id === ${JSON.stringify(token)}) return __dep${index};`)
        .join(" ");
      text = `${imports}\nfunction require(id) { ${cases} throw new Error("unsupported require: " + id); }\n${text}`;
    }
    await writeFile(join(out, "vendor", name), text);
  }
  await writeFile(join(out, "vendor-manifest.json"), `${JSON.stringify({ files: vendorFiles }, null, 2)}\n`);

  // 4. esbuild-wasm runtime
  const wasmDir = join(root, "node_modules", "esbuild-wasm");
  await mkdir(join(out, "esbuild"), { recursive: true });
  await cp(join(wasmDir, "esm", "browser.js"), join(out, "esbuild", "esbuild.js"));
  await cp(join(wasmDir, "esbuild.wasm"), join(out, "esbuild", "esbuild.wasm"));

  const sizes = [];
  for (const file of await walk(out)) {
    const info = await readFile(join(out, file));
    sizes.push(`${file} ${info.length}`);
  }
  console.log(`built dist/site (${sizes.length} files)`);
  for (const line of sizes.filter((entry) => /^(vendor|esbuild)\//.test(entry) || entry.endsWith(".json"))) {
    console.log(`  ${line}`);
  }
}

await main();
