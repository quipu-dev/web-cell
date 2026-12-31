/**
 * Builds `dist/site/` — the static site deployed to Cloudflare Pages:
 *  - `site/*` copied as-is (boot layer: home, file browser, loader);
 *  - `template/**` copied, plus a generated `deps.json` seed;
 *  - `vendor/*.js` prebundled React & friends with `__VENDOR:` placeholders for
 *    cross-vendor imports;
 *  - `test/react-dom-server.js` is the browser build used only by the cell test
 *    runtime, never copied into a cell;
 *  - `template-manifest.json` lists every file copied into a new cell with a
 *    stable content version and per-file SHA-256 (the boot layer's template
 *    cache checks the version and verifies downloads);
 *  - `esbuild/esbuild.js` + `esbuild/esbuild.wasm` from esbuild-wasm.
 *  - `sw.js` is generated from `scripts/sw.js` with the current app-shell
 *    list and a content version, so a deploy invalidates the PWA cache.
 */
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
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

async function bundleVendorContents(contents) {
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
  return text;
}

async function main() {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  // 1. site boot layer
  for (const file of await walk(join(root, "site"))) {
    await mkdir(dirname(join(out, file)), { recursive: true });
    await cp(join(root, "site", file), join(out, file));
  }

  // 2. template closure; the generated deps.json is part of the seed too
  const templateFiles = await walk(join(root, "template"));
  for (const file of templateFiles) {
    await mkdir(dirname(join(out, "template", file)), { recursive: true });
    await cp(join(root, "template", file), join(out, "template", file));
  }
  await writeFile(join(out, "template", "deps.json"), "{}\n");

  // 3. vendor bundles
  await mkdir(join(out, "vendor"), { recursive: true });
  for (const [name, contents] of Object.entries(vendorEntries)) {
    await writeFile(join(out, "vendor", name), await bundleVendorContents(contents));
  }

  // The tests' react-dom/server is built only for the browser test runtime;
  // it is not part of the cell closure and cells do not pay for it.
  const testRuntime = await bundleVendorContents(
    'export { renderToStaticMarkup, renderToString, renderToReadableStream } from "react-dom/server";\n'
  );
  await mkdir(join(out, "test"), { recursive: true });
  await writeFile(join(out, "test", "react-dom-server.js"), testRuntime);

  // The template cache seeds a new cell from this manifest: one version over
  // every copied file, and a hash per file so a partial or corrupted download
  // never becomes the cached template.
  const targets = [
    ...(await walk(join(out, "template"))).map((file) => ({ path: file, url: `/template/${file}` })),
    ...(await walk(join(out, "vendor"))).map((file) => ({ path: `vendor/${file}`, url: `/vendor/${file}` }))
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const version = createHash("sha256");
  const templateEntries = [];
  for (const target of targets) {
    const bytes = await readFile(join(out, target.url.slice(1)));
    templateEntries.push({
      path: target.path,
      url: target.url,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex")
    });
    version.update(target.path);
    version.update("\0");
    version.update(bytes);
    version.update("\0");
  }
  await writeFile(
    join(out, "template-manifest.json"),
    `${JSON.stringify({ version: version.digest("hex"), files: templateEntries }, null, 2)}\n`
  );

  // 4. esbuild-wasm runtime
  const wasmDir = join(root, "node_modules", "esbuild-wasm");
  await mkdir(join(out, "esbuild"), { recursive: true });
  await cp(join(wasmDir, "esm", "browser.js"), join(out, "esbuild", "esbuild.js"));
  await cp(join(wasmDir, "esbuild.wasm"), join(out, "esbuild", "esbuild.wasm"));

  // The cell artifact cache survives ordinary site deploys, so its key must
  // track only the build runtime. Hash the compiler, worker, resolver and
  // token/cache format; the generated module replaces the source stub.
  const buildRuntime = createHash("sha256");
  for (const file of [
    "build-tokens.js",
    "build-cache.js",
    "cell-build.js",
    "esbuild-worker.js",
    "esbuild/esbuild.js",
    "esbuild/esbuild.wasm"
  ]) {
    buildRuntime.update(file);
    buildRuntime.update("\0");
    buildRuntime.update(await readFile(join(out, file)));
    buildRuntime.update("\0");
  }
  await writeFile(
    join(out, "build-runtime.js"),
    `export const BUILD_RUNTIME_VERSION = ${JSON.stringify(buildRuntime.digest("hex"))};\n`
  );

  // 5. TypeScript compiler, libs and @types for the verify Worker
  const tsLibDir = join(root, "node_modules", "typescript", "lib");
  await mkdir(join(out, "ts", "lib"), { recursive: true });
  await cp(join(tsLibDir, "typescript.js"), join(out, "ts", "typescript.js"));
  const copiedLibs = [];
  for (const name of await readdir(tsLibDir)) {
    if (/^lib\..*\.d\.ts$/.test(name)) {
      await cp(join(tsLibDir, name), join(out, "ts", "lib", name));
      copiedLibs.push(name);
    }
  }
  // The verify worker prefetches exactly the libs its compiler options reference.
  const libClosure = new Set();
  const pendingLibs = ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts", "lib.dom.asynciterable.d.ts"];
  while (pendingLibs.length > 0) {
    const name = pendingLibs.pop();
    if (libClosure.has(name) || !copiedLibs.includes(name)) continue;
    libClosure.add(name);
    const text = await readFile(join(tsLibDir, name), "utf8");
    for (const match of text.matchAll(/\/\/\/\s*<reference\s+lib="([^"]+)"/g)) {
      pendingLibs.push(`lib.${match[1]}.d.ts`);
    }
  }
  await writeFile(join(out, "ts", "lib-manifest.json"), `${JSON.stringify({ files: [...libClosure].sort() }, null, 2)}\n`);

  const fromReact = createRequire(realpathSync(join(root, "node_modules/@types/react/package.json")));
  const typePackages = [
    { dir: dirname(realpathSync(join(root, "node_modules/@types/react/package.json"))), prefix: "react" },
    { dir: dirname(realpathSync(join(root, "node_modules/@types/react-dom/package.json"))), prefix: "react-dom" },
    { dir: dirname(fromReact.resolve("csstype/package.json")), prefix: "csstype" }
  ];
  const typeFiles = [];
  for (const { dir, prefix } of typePackages) {
    for (const file of await walk(dir)) {
      if (!file.endsWith(".d.ts")) continue;
      await mkdir(dirname(join(out, "ts", "types", prefix, file)), { recursive: true });
      await cp(join(dir, file), join(out, "ts", "types", prefix, file));
      typeFiles.push(`${prefix}/${file}`);
    }
  }
  typeFiles.sort();
  await writeFile(join(out, "ts", "types-manifest.json"), `${JSON.stringify({ files: typeFiles }, null, 2)}\n`);

  // 6. PWA app-shell service worker. The version covers every file the worker
  // may cache, so a changed deploy also changes the worker bytes and cache
  // name. Template and vendor files are deliberately outside this version:
  // the OPFS template cache owns them.
  const swTemplate = await readFile(join(root, "scripts", "sw.js"), "utf8");
  const versionToken = '"__SOFTLET_VERSION__"';
  const shellToken = "__SOFTLET_SHELL__";
  if (!swTemplate.includes(versionToken) || !swTemplate.includes(shellToken)) {
    throw new Error("scripts/sw.js is missing a build placeholder");
  }
  const shellFiles = (await walk(join(root, "site")))
    .filter((file) => file !== "_headers" && file !== "sw.js")
    // Cloudflare Pages redirects /index.html to /. Cache the served start URL
    // rather than the redirected path.
    .map((file) => (file === "index.html" ? "/" : `/${file}`));
  const cachedFiles = (await walk(out)).filter(
    (file) =>
      !file.startsWith("template/") &&
      !file.startsWith("vendor/") &&
      file !== "template-manifest.json" &&
      file !== "_headers"
  );
  const swVersion = createHash("sha256");
  for (const file of cachedFiles) {
    swVersion.update(file);
    swVersion.update("\0");
    swVersion.update(await readFile(join(out, file)));
    swVersion.update("\0");
  }
  swVersion.update(swTemplate);
  const sw = swTemplate
    .replace(versionToken, JSON.stringify(swVersion.digest("hex")))
    .replace(shellToken, JSON.stringify(shellFiles, null, 2));
  await writeFile(join(out, "sw.js"), sw);

  const sizes = [];
  for (const file of await walk(out)) {
    const info = await readFile(join(out, file));
    sizes.push(`${file} ${info.length}`);
  }
  console.log(`built dist/site (${sizes.length} files)`);
  for (const line of sizes.filter((entry) => /^(vendor|esbuild|test)\//.test(entry) || entry.endsWith(".json"))) {
    console.log(`  ${line}`);
  }
}

await main();
