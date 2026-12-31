/** Shapes exchanged between the host test runner, the site's browser runtime and the `test` tool. */
export type TestFailure = {
  name: string;
  message: string;
  stack?: string;
};

export type TestFileResult = {
  file: string;
  /** Tests registered in the file, including ones excluded by a name filter. */
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  failures: TestFailure[];
  loadError?: string;
};

export type TestRunResult = {
  files: TestFileResult[];
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  cancelled?: boolean;
};

export type TestRunOptions = {
  path?: string;
  name?: string;
};

/** One site-side browser execution requested by the host runner. */
export type TestFileOptions = {
  shimSource: string;
  name?: string;
  signal?: AbortSignal;
};
