/** What the site's boot layer lends the cell's host: the build and reload hooks. */
export type BuildOutcome = { ok: boolean; log: string };

export type CellCtx = {
  cellId: string;
  name: string;
  /** Build `src/` with esbuild-wasm in a Worker; a successful build remembers the entry URL for reload. */
  buildSource(): Promise<BuildOutcome>;
  /** Swap the running page to the last successful build (called after the turn that applied it). */
  requestReload(): void;
  /** Leave the cell page and return to the site's cell list. */
  goHome(): void;
};
