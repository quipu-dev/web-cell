/** What the stable cell runtime lends a host generation: building, swapping
 * generations, handing a turn off, and leaving the cell page. */
export type BuildOutcome = {
  ok: boolean;
  log: string;
  /** The built host artifact differs from the last installed one. */
  changedHost?: boolean;
  /** The built page artifact differs from the last installed one. */
  changedPage?: boolean;
};

export type InstallOutcome = {
  ok: boolean;
  text?: string;
  revision?: number;
  hostChanged?: boolean;
  pageChanged?: boolean;
  tools?: string[];
  addedTools?: string[];
  removedTools?: string[];
};

export type CellCtx = {
  cellId: string;
  name: string;
  /** Build both artifacts once and remember them for `installGeneration`. */
  buildSource(): Promise<BuildOutcome>;
  /**
   * Make the prepared artifacts the latest generation. When the host artifact
   * changed, the new host is loaded and verified but becomes current only at
   * the handoff boundary; the page may be updated by the reader independently.
   */
  installGeneration(options?: { fromTool?: boolean }): Promise<InstallOutcome>;
  /** The calling turn has ended with `reload`; activate and resume the new host. */
  finishHandoff(): Promise<void>;
  /** Leave the cell page and return to the site's cell list. */
  goHome(): void;
};
