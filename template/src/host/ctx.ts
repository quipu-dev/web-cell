/** What the site's boot layer lends the cell's host: machine config and the build/reload hooks. */
export type MachineConfig = {
  baseURL: string;
  model: string;
  apiKey: string;
  provider?: string;
  contextWindow?: number;
};

export const DEFAULT_MACHINE: MachineConfig = {
  baseURL: "https://api.deepseek.com",
  model: "deepseek-flash",
  apiKey: ""
};

export type BuildOutcome = { ok: boolean; log: string };

export type CellCtx = {
  cellId: string;
  name: string;
  readMachineConfig(): MachineConfig;
  saveMachineConfig(config: MachineConfig): void;
  /** Build `src/` with esbuild-wasm in a Worker; a successful build remembers the entry URL for reload. */
  buildSource(): Promise<BuildOutcome>;
  /** Swap the running page to the last successful build (called after the turn that applied it). */
  requestReload(): void;
};
