/**
 * Page entry. The site imports this module for each page generation and calls
 * `mount(container, cell)`. The host is already running behind the stable cell
 * runtime; a later page generation renders into the same React root, and the
 * host is left alone.
 */
import "./tokens.css";
import "./base.css";
import "./stage.css";
import { App } from "./App.js";
import { mountPage } from "./hot.js";
import type { CellApi } from "../contract.js";

export async function mount(container: Element, cell: CellApi): Promise<{ dispose(): void }> {
  (globalThis as Record<string, unknown>).__webCell = { cell };
  mountPage(App as never, container, { cell });
  return {
    dispose() {
      // React's unmount cleans the page's subscriptions; the runtime owns the host.
    }
  };
}
