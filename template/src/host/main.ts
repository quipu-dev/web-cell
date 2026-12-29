/**
 * Host entry. The site's cell runtime imports this module for each host
 * generation, calls `createHost(ctx)`, lets it load its identity and session,
 * then activates it. The host never touches the DOM; the page is a separate
 * entry and receives only the runtime's stable `CellApi`.
 */
import { Cell } from "./cell.js";
import type { CellCtx } from "./ctx.js";

export function createHost(ctx: CellCtx): Cell {
  return new Cell(ctx);
}
