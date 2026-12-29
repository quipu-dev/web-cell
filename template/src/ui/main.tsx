/**
 * The bundle's entry. The site imports the built entry as a module and calls
 * `mount(container, ctx)`; a later generation calls it again with the same
 * container, and React swaps the App in place.
 */
import "./tokens.css";
import "./base.css";
import "./stage.css";
import { App } from "./App.js";
import { mountPage } from "./hot.js";
import { createCell } from "../host/cell.js";
import type { CellCtx } from "../host/ctx.js";

export async function mount(container: Element, ctx: CellCtx): Promise<{ dispose(): void }> {
  const cell = createCell(ctx);
  await cell.init();
  (globalThis as Record<string, unknown>).__webCell = { cell, ctx };
  mountPage(App as never, container, { ctx, cell });
  return {
    dispose() {
      cell.dispose();
    }
  };
}
