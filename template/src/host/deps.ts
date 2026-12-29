/**
 * npm dependencies installed into the cell: fetch a package tarball from a
 * registry, verify its integrity, extract it, resolve its `dependencies`
 * recursively, bundle one ESM chunk per requested package with esbuild-wasm
 * (in the site's deps Worker) and record the result in `deps.json`.
 *
 * The chunk lives under `vendor/deps/` next to the prebundled vendor files.
 * React and friends stay external: the chunk imports `__VENDOR:react`-style
 * tokens that the site replaces with the cell's vendor blob URLs at load, so
 * every dependency shares the one React instance the page already runs.
 */
import type { Vfs } from "./vfs.js";

export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

const DEPS_FILE = "deps.json";
const CHUNK_DIR = "vendor/deps";

/** Specifiers bundled in the cell's vendor/ that a dependency shares instead of shipping its own. */
export const DEP_EXTERNALS = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom/client"
];

const MAX_PACKAGES = 48;
const MAX_TARBALL_BYTES = 30 * 1024 * 1024;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;

export type InstalledPackage = {
  version: string;
  /** `sha512-…` (or the registry's shasum) the tarball was verified against. */
  integrity: string;
  /** Chunk path relative to the cell root. */
  chunk: string;
  /** Bare specifiers left external (`react` and friends). */
  externals: string[];
  /** The closure this chunk was bundled from: package name → chosen version. */
  dependencies: Record<string, string>;
};

export type DependenciesFile = { packages: Record<string, InstalledPackage> };

// ---------- dependency file ----------

export function parseDependencies(text: string): DependenciesFile {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { packages: {} };
    const raw = (parsed as { packages?: unknown }).packages;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { packages: {} };
    const packages: Record<string, InstalledPackage> = {};
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.version !== "string" || typeof entry.integrity !== "string" || typeof entry.chunk !== "string") continue;
      packages[name] = {
        version: entry.version,
        integrity: entry.integrity,
        chunk: entry.chunk,
        externals: Array.isArray(entry.externals) ? entry.externals.filter((s): s is string => typeof s === "string") : [],
        dependencies:
          entry.dependencies !== null && typeof entry.dependencies === "object" && !Array.isArray(entry.dependencies)
            ? Object.fromEntries(
                Object.entries(entry.dependencies as Record<string, unknown>).filter(
                  (pair): pair is [string, string] => typeof pair[1] === "string"
                )
              )
            : {}
      };
    }
    return { packages };
  } catch {
    return { packages: {} };
  }
}

export function formatDependencies(file: DependenciesFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

export function chunkPathOf(name: string): string {
  return `${CHUNK_DIR}/${name.replace(/^@/, "").replace(/\//g, "__")}.js`;
}

/** Split a comma/whitespace separated argument into specs or names. */
export function splitList(input: string): string[] {
  return input
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function parseSpec(raw: string): { name: string; range: string } {
  const spec = raw.trim();
  const at = spec.lastIndexOf("@");
  if (at > 0) {
    const name = spec.slice(0, at);
    const range = spec.slice(at + 1).trim();
    return { name, range: range === "" ? "latest" : range };
  }
  return { name: spec, range: "latest" };
}

// ---------- semver subset ----------

type SemVer = { major: number; minor: number; patch: number; prerelease: string };
type Bound = { op: ">=" | ">" | "<=" | "<" | "="; version: SemVer };

function parseVersion(text: string): SemVer | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? ""
  };
}

function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === "") return 1;
  if (b.prerelease === "") return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (va === undefined || vb === undefined) return a.localeCompare(b);
  return compareSemVer(va, vb);
}

function parseComparator(token: string): Bound[] | undefined {
  const text = token.trim().replace(/\.[xX*]/g, "");
  if (text === "" || text === "*" || text === "x" || text === "X") return [];
  const match = /^(>=|<=|>|<|=|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(text);
  if (!match) return undefined;
  const op = match[1] ?? "";
  const major = Number(match[2]);
  const minor = match[3] === undefined ? undefined : Number(match[3]);
  const patch = match[4] === undefined ? undefined : Number(match[4]);
  const pre = match[5];
  const lower: SemVer = { major, minor: minor ?? 0, patch: patch ?? 0, prerelease: pre ?? "" };
  switch (op) {
    case "^": {
      if (major > 0) return [{ op: ">=", version: lower }, { op: "<", version: { major: major + 1, minor: 0, patch: 0, prerelease: "" } }];
      if (minor === undefined) return [{ op: ">=", version: lower }, { op: "<", version: { major: 1, minor: 0, patch: 0, prerelease: "" } }];
      if (minor > 0) return [{ op: ">=", version: lower }, { op: "<", version: { major: 0, minor: minor + 1, patch: 0, prerelease: "" } }];
      if (patch === undefined) return [{ op: ">=", version: lower }, { op: "<", version: { major: 0, minor: 1, patch: 0, prerelease: "" } }];
      return [{ op: ">=", version: lower }, { op: "<", version: { major: 0, minor: 0, patch: patch + 1, prerelease: "" } }];
    }
    case "~": {
      const upper = minor === undefined ? { major: major + 1, minor: 0, patch: 0, prerelease: "" } : { major, minor: minor + 1, patch: 0, prerelease: "" };
      return [{ op: ">=", version: lower }, { op: "<", version: upper }];
    }
    case "":
    case "=": {
      if (minor === undefined) {
        const upper = { major: major + 1, minor: 0, patch: 0, prerelease: "" };
        return [{ op: ">=", version: lower }, { op: "<", version: upper }];
      }
      if (patch === undefined) {
        return [{ op: ">=", version: lower }, { op: "<", version: { major, minor: minor + 1, patch: 0, prerelease: "" } }];
      }
      return [{ op: "=", version: lower }];
    }
    case ">=":
    case "<":
      return [{ op, version: lower }];
    case ">":
      if (minor === undefined) return [{ op: ">=", version: { major: major + 1, minor: 0, patch: 0, prerelease: "" } }];
      if (patch === undefined) return [{ op: ">=", version: { major, minor: minor + 1, patch: 0, prerelease: "" } }];
      return [{ op: ">", version: lower }];
    case "<=":
      if (minor === undefined) return [{ op: "<", version: { major: major + 1, minor: 0, patch: 0, prerelease: "" } }];
      if (patch === undefined) return [{ op: "<", version: { major, minor: minor + 1, patch: 0, prerelease: "" } }];
      return [{ op: "<=", version: lower }];
    default:
      return undefined;
  }
}

function parseRange(range: string): Bound[][] {
  const sets: Bound[][] = [];
  for (const part of String(range).split("||")) {
    const text = part.trim();
    if (text === "") {
      sets.push([]);
      continue;
    }
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    if (hyphen) {
      const lo = parseComparator(`>=${hyphen[1]}`) ?? [];
      const hi = parseComparator(`<=${hyphen[2]}`) ?? [];
      sets.push([...lo, ...hi]);
      continue;
    }
    const bounds: Bound[] = [];
    let ok = true;
    for (const token of text.split(/\s+/)) {
      const parsed = parseComparator(token);
      if (parsed === undefined) {
        ok = false;
        break;
      }
      bounds.push(...parsed);
    }
    // An unparseable range matches nothing rather than silently matching everything.
    sets.push(ok ? bounds : [{ op: "=", version: { major: -1, minor: 0, patch: 0, prerelease: "" } }]);
  }
  return sets;
}

export function satisfies(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  if (parsed === undefined) return false;
  return parseRange(range).some((bounds) =>
    bounds.every((bound) => {
      const cmp = compareSemVer(parsed, bound.version);
      switch (bound.op) {
        case ">=":
          return cmp >= 0;
        case ">":
          return cmp > 0;
        case "<=":
          return cmp <= 0;
        case "<":
          return cmp < 0;
        case "=":
          return cmp === 0;
      }
    })
  );
}

/** Highest published version satisfying `range`; dist-tags win when the range names one. */
export function pickVersion(versions: string[], range: string, distTags?: Record<string, string>): string | undefined {
  const trimmed = (range ?? "").trim();
  if (trimmed !== "" && distTags !== undefined && typeof distTags[trimmed] === "string") {
    const tagged = distTags[trimmed]!;
    if (versions.includes(tagged)) return tagged;
  }
  const effective = trimmed === "" || trimmed === "latest" || trimmed === "*" ? "*" : trimmed;
  const matching = versions.filter((version) => satisfies(version, effective));
  if (matching.length === 0) return undefined;
  const stable = matching.filter((version) => !version.includes("-"));
  const pool = stable.length > 0 ? stable : matching;
  return [...pool].sort(compareVersions).at(-1);
}

// ---------- integrity ----------

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

async function digest(algo: string, bytes: Uint8Array): Promise<Uint8Array> {
  const result = await crypto.subtle.digest(algo, bytes as unknown as BufferSource);
  return new Uint8Array(result);
}

const INTEGRITY_ALGOS: Array<{ name: string; algo: string }> = [
  { name: "sha512", algo: "SHA-512" },
  { name: "sha384", algo: "SHA-384" },
  { name: "sha256", algo: "SHA-256" },
  { name: "sha1", algo: "SHA-1" }
];

/** Verify a tarball against npm's integrity string (or the legacy hex shasum). */
export async function verifyIntegrity(bytes: Uint8Array, integrity?: string, shasum?: string): Promise<boolean> {
  if (typeof integrity === "string" && integrity.trim() !== "") {
    const entries = integrity
      .trim()
      .split(/\s+/)
      .map((entry) => {
        const dash = entry.indexOf("-");
        return dash > 0 ? { algo: entry.slice(0, dash), hash: entry.slice(dash + 1) } : undefined;
      })
      .filter((entry): entry is { algo: string; hash: string } => entry !== undefined);
    for (const { name, algo } of INTEGRITY_ALGOS) {
      const match = entries.find((entry) => entry.algo === name);
      if (match === undefined) continue;
      return toBase64(await digest(algo, bytes)) === match.hash;
    }
    return false;
  }
  if (typeof shasum === "string" && /^[0-9a-f]{40}$/i.test(shasum.trim())) {
    const hex = [...(await digest("SHA-1", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return hex === shasum.trim().toLowerCase();
  }
  return false;
}

// ---------- tarball extraction ----------

function readCString(header: Uint8Array, start: number, length: number): string {
  let end = start;
  const limit = start + length;
  while (end < limit && header[end] !== 0) end += 1;
  return new TextDecoder().decode(header.subarray(start, end));
}

function parseOctal(header: Uint8Array, start: number, length: number): number {
  const field = header.subarray(start, start + length);
  if ((field[0]! & 0x80) !== 0) {
    // GNU base-256
    let value = 0;
    for (let i = 1; i < field.length; i += 1) value = value * 256 + field[i]!;
    return value;
  }
  const text = new TextDecoder().decode(field).replace(/\0.*$/, "").trim();
  if (text === "") return 0;
  const parsed = Number.parseInt(text, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePax(data: Uint8Array): { path?: string } {
  const text = new TextDecoder().decode(data);
  const out: { path?: string } = {};
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) break;
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length - 1);
    offset += length;
    const eq = record.indexOf("=");
    if (eq < 0) continue;
    if (record.slice(0, eq) === "path") out.path = record.slice(eq + 1);
  }
  return out;
}

/**
 * Parse a tar archive into relative file paths, dropping the leading root
 * component (`package/` in npm tarballs). Directories, links and PAX/GNU
 * metadata entries are consumed, not returned.
 */
export function untar(archive: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  let pendingPath: string | undefined;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    let empty = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        empty = false;
        break;
      }
    }
    if (empty) break;
    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const dataStart = offset + 512;
    const data = archive.subarray(dataStart, Math.min(archive.length, dataStart + size));
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === "x" || type === "g") {
      const pax = parsePax(data);
      if (type === "x" && pax.path !== undefined) pendingPath = pax.path;
      continue;
    }
    if (type === "L") {
      pendingPath = new TextDecoder().decode(data).replace(/\0+$/, "");
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "7") continue;

    const full = pendingPath ?? (prefix !== "" ? `${prefix}/${name}` : name);
    pendingPath = undefined;
    const parts = full.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.length < 2) continue;
    const rel = parts.slice(1).join("/");
    if (rel.split("/").some((part) => part === "..")) continue;
    files.set(rel, data.slice());
  }
  return files;
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const blob = new Blob([bytes as unknown as BlobPart]);
  const stream = blob.stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------- registry ----------

type RegistryVersion = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  dist?: { tarball?: string; integrity?: string; shasum?: string };
};

type RegistryMetadata = {
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, RegistryVersion>;
};

function metadataUrl(registry: string, name: string): string {
  const encoded = name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  return `${registry.replace(/\/+$/, "")}/${encoded}`;
}

export type ResolvedPackage = {
  name: string;
  version: string;
  integrity: string;
  /** Files relative to the package root, with the tar's leading component stripped. */
  files: Map<string, Uint8Array>;
  /** package name → chosen version, for the closure recorded in deps.json. */
  dependencies: Record<string, string>;
};

export type ResolveOptions = {
  registry?: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  onStep?: (text: string) => void;
};

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("已停止安装");
    error.name = "AbortError";
    throw error;
  }
}

async function fetchJson(fetcher: typeof fetch, url: string, signal?: AbortSignal): Promise<unknown> {
  checkAborted(signal);
  const response = await fetcher(url, { ...(signal === undefined ? {} : { signal }) });
  if (!response.ok) throw new Error(`registry 请求失败：HTTP ${response.status} ${url}`);
  return await response.json();
}

/**
 * Resolve `requests` plus every transitive dependency into one closure. One
 * version per package name: a conflicting range is an error rather than a
 * nested install.
 */
export async function resolveDependencies(
  requests: { name: string; range: string }[],
  options: ResolveOptions = {}
): Promise<Map<string, ResolvedPackage>> {
  const registry = options.registry ?? DEFAULT_REGISTRY;
  const fetcher = options.fetch ?? fetch;
  const signal = options.signal;
  const metaCache = new Map<string, RegistryMetadata>();
  const chosen = new Map<string, ResolvedPackage>();
  let totalBytes = 0;
  const queue = [...requests];

  const getMeta = async (name: string): Promise<RegistryMetadata> => {
    const cached = metaCache.get(name);
    if (cached !== undefined) return cached;
    const meta = (await fetchJson(fetcher, metadataUrl(registry, name), signal)) as RegistryMetadata;
    if (meta === null || typeof meta !== "object" || meta.versions === undefined) {
      throw new Error(`registry 里没有 ${name} 的元数据（${registry}）`);
    }
    metaCache.set(name, meta);
    return meta;
  };

  while (queue.length > 0) {
    const request = queue.shift()!;
    const existing = chosen.get(request.name);
    if (existing !== undefined) {
      const wildcard = request.range === "" || request.range === "*" || request.range === "latest";
      if (!wildcard && !satisfies(existing.version, request.range)) {
        throw new Error(`依赖版本冲突：${request.name} 已被固定为 ${existing.version}，又要求 ${request.range}`);
      }
      continue;
    }
    if (chosen.size >= MAX_PACKAGES) throw new Error(`依赖太多（上限 ${MAX_PACKAGES} 个包）`);
    checkAborted(signal);
    options.onStep?.(`读取 ${request.name}@${request.range}`);
    const meta = await getMeta(request.name);
    const versions = Object.keys(meta.versions ?? {});
    const version = pickVersion(versions, request.range, meta["dist-tags"]);
    if (version === undefined) {
      throw new Error(`找不到 ${request.name}@${request.range}（registry：${registry}）`);
    }
    const versionMeta = meta.versions?.[version];
    if (versionMeta === undefined) throw new Error(`${request.name}@${version} 缺少元数据`);
    const dist = versionMeta.dist ?? {};
    const tarballRaw = typeof dist.tarball === "string" ? dist.tarball : "";
    if (tarballRaw === "") throw new Error(`${request.name}@${version} 没有 dist.tarball`);
    const tarballUrl = new URL(tarballRaw, `${registry.replace(/\/+$/, "")}/`).href;
    const integrity = typeof dist.integrity === "string" && dist.integrity !== "" ? dist.integrity : typeof dist.shasum === "string" ? `shasum:${dist.shasum}` : "";
    if (integrity === "") throw new Error(`${request.name}@${version} 缺少 integrity，拒绝安装`);

    checkAborted(signal);
    options.onStep?.(`下载 ${request.name}@${version}`);
    const response = await fetcher(tarballUrl, { ...(signal === undefined ? {} : { signal }) });
    if (!response.ok) throw new Error(`下载失败：${request.name}@${version} HTTP ${response.status}`);
    const tarball = new Uint8Array(await response.arrayBuffer());
    if (tarball.length > MAX_TARBALL_BYTES) throw new Error(`${request.name}@${version} 的 tarball 太大（上限 ${MAX_TARBALL_BYTES} 字节）`);
    totalBytes += tarball.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`依赖总体积太大（上限 ${MAX_TOTAL_BYTES} 字节）`);

    const verified =
      dist.integrity !== undefined && dist.integrity !== ""
        ? await verifyIntegrity(tarball, dist.integrity)
        : await verifyIntegrity(tarball, undefined, dist.shasum);
    if (!verified) throw new Error(`${request.name}@${version} integrity 校验失败`);

    const files = untar(await gunzip(tarball));
    if (!files.has("package.json")) throw new Error(`${request.name}@${version} 的 tarball 里没有 package.json`);

    const dependencies: Record<string, string> = {};
    const depsMeta = versionMeta.dependencies ?? {};
    const optional = versionMeta.optionalDependencies ?? {};
    for (const [depName, depRange] of Object.entries(depsMeta)) {
      if (typeof depRange !== "string") continue;
      if (depName in optional) continue;
      queue.push({ name: depName, range: depRange });
      dependencies[depName] = "";
    }
    chosen.set(request.name, { name: request.name, version, integrity, files, dependencies });
  }

  // Stamp the chosen version of each direct dependency into the closure record.
  for (const pkg of chosen.values()) {
    for (const depName of Object.keys(pkg.dependencies)) {
      pkg.dependencies[depName] = chosen.get(depName)?.version ?? "";
    }
  }
  return chosen;
}

// ---------- chunk bundling ----------

export type ChunkFile = [path: string, value: string | Uint8Array];

const TEXT_EXTENSIONS = new Set(["js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "txt", "map"]);

function isTextFile(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return TEXT_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/** Flatten a closure into the virtual `node_modules/` tree the deps Worker reads. */
export function closureFiles(closure: Map<string, ResolvedPackage>): ChunkFile[] {
  const out: ChunkFile[] = [];
  for (const pkg of closure.values()) {
    for (const [relative, bytes] of pkg.files) {
      const path = `node_modules/${pkg.name}/${relative}`;
      out.push([path, isTextFile(relative) ? new TextDecoder().decode(bytes) : bytes]);
    }
  }
  return out;
}

type WorkerChunkReply = { ok: true; chunks: Record<string, string> } | { ok: false; log: string };

function bundleChunks(entries: string[], files: ChunkFile[], signal?: AbortSignal): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error("已停止安装");
      error.name = "AbortError";
      reject(error);
      return;
    }
    const worker = new Worker("/deps-worker.js", { type: "module" });
    let settled = false;
    const finish = (outcome: { ok: true; value: Record<string, string> } | { ok: false; error: unknown }): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      try {
        worker.terminate();
      } catch {
        // already gone
      }
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };
    const onAbort = (): void => {
      const error = new Error("已停止安装");
      error.name = "AbortError";
      finish({ ok: false, error });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as WorkerChunkReply;
      if (message.ok) finish({ ok: true, value: message.chunks });
      else finish({ ok: false, error: new Error(message.log) });
    };
    worker.onerror = (event: ErrorEvent) => {
      finish({ ok: false, error: new Error(`deps Worker 错误：${event.message || "未知"}`) });
    };
    worker.postMessage({ entries, files, externals: DEP_EXTERNALS });
  });
}

function externalsOf(js: string): string[] {
  return [...new Set([...js.matchAll(/__VENDOR:([A-Za-z0-9/-]+)/g)].map((match) => match[1]!))];
}

// ---------- install / remove ----------

export async function readDependencies(vfs: Vfs): Promise<DependenciesFile> {
  const raw = await vfs.readText(DEPS_FILE).catch(() => "{}");
  return parseDependencies(raw);
}

export async function writeDependencies(vfs: Vfs, file: DependenciesFile): Promise<void> {
  await vfs.writeText(DEPS_FILE, formatDependencies(file));
}

export type InstallOptions = {
  registry?: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  onStep?: (text: string) => void;
};

export type InstallOutcome = InstalledPackage & { name: string; chunkBytes: number };

/**
 * Install the requested packages: resolve their closures, bundle one chunk per
 * requested package, write chunks under `vendor/deps/` and update `deps.json`.
 */
export async function installDependencies(vfs: Vfs, specs: string[], options: InstallOptions = {}): Promise<InstallOutcome[]> {
  const requests = specs.map(parseSpec).filter((request) => request.name !== "");
  if (requests.length === 0) return [];
  const closure = await resolveDependencies(requests, options);
  const files = closureFiles(closure);
  const entries = requests.map((request) => request.name);
  const chunks = await bundleChunks(entries, files, options.signal);

  const file = await readDependencies(vfs);
  const outcomes: InstallOutcome[] = [];
  for (const request of requests) {
    const name = request.name;
    const pkg = closure.get(name);
    const js = chunks[name];
    if (pkg === undefined || typeof js !== "string") throw new Error(`打包 ${name} 失败：没有产出 chunk`);
    const chunk = chunkPathOf(name);
    await vfs.writeText(chunk, js);
    const record: InstalledPackage = {
      version: pkg.version,
      integrity: pkg.integrity,
      chunk,
      externals: externalsOf(js),
      dependencies: { ...pkg.dependencies }
    };
    file.packages[name] = record;
    outcomes.push({ name, chunkBytes: js.length, ...record });
  }
  await writeDependencies(vfs, file);
  return outcomes;
}

export async function removeDependencies(vfs: Vfs, names: string[]): Promise<string[]> {
  const file = await readDependencies(vfs);
  const removed: string[] = [];
  for (const name of names) {
    const entry = file.packages[name];
    if (entry === undefined) continue;
    delete file.packages[name];
    await vfs.remove(entry.chunk).catch(() => undefined);
    removed.push(name);
  }
  if (removed.length > 0) await writeDependencies(vfs, file);
  return removed;
}

export async function describeDependencies(vfs: Vfs): Promise<string> {
  const file = await readDependencies(vfs);
  const names = Object.keys(file.packages).sort();
  if (names.length === 0) return "还没有安装任何依赖。";
  return names
    .map((name) => {
      const entry = file.packages[name]!;
      const deps = Object.entries(entry.dependencies)
        .map(([dep, version]) => `${dep}@${version}`)
        .join("、");
      return `${name}@${entry.version} → ${entry.chunk}${deps === "" ? "" : `（依赖：${deps}）`}`;
    })
    .join("\n");
}
