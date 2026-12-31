import { describe, expect, it } from "vitest";
import {
  chunkPathOf,
  closureFiles,
  formatDependencies,
  gunzip,
  parseDependencies,
  parseSpec,
  pickVersion,
  satisfies,
  splitList,
  untar,
  verifyIntegrity,
  type ResolvedPackage
} from "./deps.js";

function tarHeader(name: string, size: number, type: string): Uint8Array {
  const header = new Uint8Array(512);
  const encoder = new TextEncoder();
  header.set(encoder.encode(name).subarray(0, 100), 0);
  header.set(encoder.encode("0000644\0"), 100);
  header.set(encoder.encode("0000000\0"), 108);
  header.set(encoder.encode("0000000\0"), 116);
  header.set(encoder.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
  header.set(encoder.encode("00000000000\0"), 136);
  header[156] = type.charCodeAt(0);
  header.set(encoder.encode("ustar\0"), 257);
  header.set(encoder.encode("00"), 263);
  return header;
}

function tarEntry(name: string, content: Uint8Array, type = "0"): Uint8Array[] {
  const header = tarHeader(name, content.length, type);
  const padded = new Uint8Array(Math.ceil(content.length / 512) * 512);
  padded.set(content, 0);
  return [header, padded];
}

function tar(entries: Array<{ name: string; content: Uint8Array; type?: string }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) chunks.push(...tarEntry(entry.name, entry.content, entry.type));
  chunks.push(new Uint8Array(1024));
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const encoder = new TextEncoder();

async function digest(algorithm: "SHA-1" | "SHA-512", data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(algorithm, data));
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("semver subset", () => {
  it("matches caret, tilde, exact and comparison ranges", () => {
    expect(satisfies("7.0.0", "^7.0.0")).toBe(true);
    expect(satisfies("7.2.1", "^7.0.0")).toBe(true);
    expect(satisfies("8.0.0", "^7.0.0")).toBe(false);
    expect(satisfies("0.2.5", "^0.2.3")).toBe(true);
    expect(satisfies("0.3.0", "^0.2.3")).toBe(false);
    expect(satisfies("0.0.4", "^0.0.3")).toBe(false);
    expect(satisfies("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfies("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfies("1.2.3", "1.2.3")).toBe(true);
    expect(satisfies("1.2.4", "1.2.3")).toBe(false);
    expect(satisfies("1.5.0", ">=1.2.3 <2.0.0")).toBe(true);
    expect(satisfies("2.0.0", ">=1.2.3 <2.0.0")).toBe(false);
    expect(satisfies("3.1.0", "1.x || >=3.0.0")).toBe(true);
    expect(satisfies("2.1.0", "1.x || >=3.0.0")).toBe(false);
    expect(satisfies("1.4.0", "1.2.0 - 1.5.0")).toBe(true);
    expect(satisfies("1.6.0", "1.2.0 - 1.5.0")).toBe(false);
  });

  it("picks the highest satisfying version and prefers stable ones", () => {
    const versions = ["1.0.0", "1.2.0", "1.9.3", "2.0.0-beta.1", "2.0.0", "2.1.0-beta.2"];
    expect(pickVersion(versions, "^1.0.0")).toBe("1.9.3");
    expect(pickVersion(versions, "^2.0.0-beta.1")).toBe("2.0.0");
    expect(pickVersion(versions, "*")).toBe("2.0.0");
    expect(pickVersion(versions, "latest", { latest: "1.2.0" })).toBe("1.2.0");
    expect(pickVersion(versions, "next", { next: "2.1.0-beta.2" })).toBe("2.1.0-beta.2");
    expect(pickVersion(versions, "^9.0.0")).toBeUndefined();
  });
});

describe("spec parsing and dependency file", () => {
  it("splits name and version, scoped names included", () => {
    expect(parseSpec("is-number@7.0.0")).toEqual({ name: "is-number", range: "7.0.0" });
    expect(parseSpec("is-number")).toEqual({ name: "is-number", range: "latest" });
    expect(parseSpec("@scope/pkg@^1.2.0")).toEqual({ name: "@scope/pkg", range: "^1.2.0" });
    expect(parseSpec("@scope/pkg")).toEqual({ name: "@scope/pkg", range: "latest" });
  });

  it("splits comma or whitespace separated lists", () => {
    expect(splitList("a@1.0.0, b@2.0.0  c")).toEqual(["a@1.0.0", "b@2.0.0", "c"]);
  });

  it("sanitises chunk paths for scoped packages", () => {
    expect(chunkPathOf("is-number")).toBe("vendor/deps/is-number.js");
    expect(chunkPathOf("@scope/pkg")).toBe("vendor/deps/scope__pkg.js");
  });

  it("round-trips deps.json and tolerates garbage", () => {
    const file = {
      packages: {
        "is-odd": {
          version: "3.0.1",
          integrity: "sha512-abc",
          chunk: "vendor/deps/is-odd.js",
          externals: ["react"],
          dependencies: { "is-number": "7.0.0" }
        }
      }
    };
    expect(parseDependencies(formatDependencies(file))).toEqual(file);
    expect(parseDependencies("not json")).toEqual({ packages: {} });
    expect(parseDependencies('{"packages":{"bad":{},"ok":{"version":"1.0.0","integrity":"x","chunk":"c"}}}')).toEqual({
      packages: {
        ok: { version: "1.0.0", integrity: "x", chunk: "c", externals: [], dependencies: {} }
      }
    });
  });
});

describe("integrity", () => {
  const data = encoder.encode("tarball-bytes");

  it("accepts a matching sha512 integrity and rejects a wrong one", async () => {
    const good = `sha512-${base64(await digest("SHA-512", data))}`;
    expect(await verifyIntegrity(data, good)).toBe(true);
    expect(await verifyIntegrity(data, `sha512-${base64(await digest("SHA-512", encoder.encode("other")))}`)).toBe(false);
  });

  it("falls back to the legacy hex shasum", async () => {
    const shasum = hex(await digest("SHA-1", data));
    expect(await verifyIntegrity(data, undefined, shasum)).toBe(true);
    expect(await verifyIntegrity(data, undefined, "0".repeat(40))).toBe(false);
    expect(await verifyIntegrity(data, undefined, undefined)).toBe(false);
  });
});

describe("tarball extraction", () => {
  it("unzips and strips the leading package/ component", async () => {
    const archive = tar([
      { name: "package/package.json", content: encoder.encode('{"name":"x"}') },
      { name: "package/index.js", content: encoder.encode("module.exports = 1;\n") },
      { name: "package/lib/", content: new Uint8Array(0), type: "5" }
    ]);
    const files = untar(await gunzip(await gzip(archive)));
    expect([...files.keys()].sort()).toEqual(["index.js", "package.json"]);
    expect(new TextDecoder().decode(files.get("index.js"))).toBe("module.exports = 1;\n");
  });

  it("honours a PAX path override and rejects traversal entries", () => {
    const record = "path=package/long/name.js";
    let length = record.length + 3;
    while (String(length).length + record.length + 2 !== length) length += 1;
    const pax = encoder.encode(`${length} ${record}\n`);
    const archive = tar([
      { name: "PaxHeader", content: pax, type: "x" },
      { name: "package/short.js", content: encoder.encode("paxed") },
      { name: "package/../../escape.js", content: encoder.encode("bad") }
    ]);
    const files = untar(archive);
    expect(new TextDecoder().decode(files.get("long/name.js"))).toBe("paxed");
    expect(files.has("escape.js")).toBe(false);
    expect(files.size).toBe(1);
  });

  it("flattens a closure into a virtual node_modules tree", () => {
    const closure = new Map<string, ResolvedPackage>([
      [
        "is-odd",
        {
          name: "is-odd",
          version: "3.0.1",
          integrity: "sha512-x",
          dependencies: {},
          files: new Map([
            ["index.js", encoder.encode("module.exports = 1;")],
            ["logo.png", new Uint8Array([1, 2, 3])]
          ])
        }
      ]
    ]);
    const files = closureFiles(closure);
    expect(files.find(([path]) => path === "node_modules/is-odd/index.js")?.[1]).toBe("module.exports = 1;");
    const png = files.find(([path]) => path === "node_modules/is-odd/logo.png")?.[1];
    expect(png).toBeInstanceOf(Uint8Array);
  });
});
