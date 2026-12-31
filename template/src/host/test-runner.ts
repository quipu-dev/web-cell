/**
 * Discovers the cell's test files and runs them one file at a time. The actual
 * browser bundling and iframe execution belong to the site; the host owns the
 * test policy (which files, filtering, aggregation).
 */
import type { Vfs } from "./vfs.js";
import type { TestFileOptions, TestFileResult, TestRunOptions, TestRunResult } from "./test-types.js";

export type RunTestFile = (entry: string, options: TestFileOptions) => Promise<TestFileResult>;

const SHIM_PATH = "src/host/test-shim.js";

export function normalizeTestPath(path: string): string {
  return String(path ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

async function walkTests(vfs: Vfs, dir: string, out: string[]): Promise<void> {
  let entries: { name: string; kind: string }[];
  try {
    entries = await vfs.list(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (entry.kind === "dir") await walkTests(vfs, path, out);
    else if (/\.test\.tsx?$/.test(entry.name)) out.push(path);
  }
}

export async function discoverTestFiles(vfs: Vfs, path?: string): Promise<string[]> {
  const files: string[] = [];
  await walkTests(vfs, "src", files);
  files.sort();
  const wanted = normalizeTestPath(path ?? "");
  if (wanted === "") return files;
  return files.filter((file) => file === wanted || file.startsWith(`${wanted}/`));
}

function summarize(files: TestFileResult[], started: number, cancelled: boolean): TestRunResult {
  let total = 0;
  let passed = 0;
  let failed = 0;
  for (const file of files) {
    total += file.total;
    passed += file.passed;
    failed += file.failed;
  }
  return {
    files,
    total,
    passed,
    failed,
    durationMs: Math.max(0, performance.now() - started),
    ...(cancelled ? { cancelled: true } : {})
  };
}

export class TestRunner {
  readonly #vfs: Vfs;
  readonly #runTestFile: RunTestFile;
  #active = false;

  constructor(vfs: Vfs, runTestFile: RunTestFile) {
    this.#vfs = vfs;
    this.#runTestFile = runTestFile;
  }

  async run(options: TestRunOptions = {}, signal?: AbortSignal): Promise<TestRunResult> {
    if (this.#active) throw new Error("已有测试在运行");
    this.#active = true;
    const started = performance.now();
    const files: TestFileResult[] = [];
    let cancelled = false;
    try {
      const selected = await discoverTestFiles(this.#vfs, options.path);
      if (selected.length > 0 && !signal?.aborted) {
        const shimSource = await this.#vfs.readText(SHIM_PATH);
        const name = options.name === undefined || options.name.trim() === "" ? undefined : options.name.trim();
        for (const file of selected) {
          if (signal?.aborted) {
            cancelled = true;
            break;
          }
          try {
            const result = await this.#runTestFile(file, {
              shimSource,
              ...(name === undefined ? {} : { name }),
              ...(signal === undefined ? {} : { signal })
            });
            files.push({ ...result, file });
          } catch (error) {
            if (signal?.aborted) {
              cancelled = true;
              break;
            }
            files.push({
              file,
              total: 0,
              passed: 0,
              failed: 0,
              durationMs: 0,
              failures: [],
              loadError: error instanceof Error ? error.message : String(error)
            });
          }
        }
      } else if (signal?.aborted) {
        cancelled = true;
      }
      return summarize(files, started, cancelled);
    } finally {
      this.#active = false;
    }
  }
}
