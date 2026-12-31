/** What the stable cell runtime lends a host generation: building, swapping
 * generations, handing a turn off, running browser tests, and leaving the cell page. */
import type { CellLink } from "../contract.js";
import type { TestFileOptions, TestFileResult } from "./test-types.js";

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
  /** The current host generation's end of the runtime-owned host/page link. */
  link: CellLink;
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
  /** Bundle and execute one cell test file in the site's browser test iframe. */
  runTestFile(entry: string, options: TestFileOptions): Promise<TestFileResult>;
  /** Leave the cell page and return to the site's cell list. */
  goHome(): void;
};
