/**
 * In-place page updates: the first page generation creates the React root; a
 * later page generation (built by `apply`) renders its own App into the same
 * root. Both import the same vendor blob URLs, so they share one React
 * instance and the swap is a normal reconciliation instead of a reload. The
 * host is a separate generation behind the site runtime and is not remounted.
 */
import { createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";

type PageHost = {
  root: Root;
  mount: (component: ComponentType<any>, props: Record<string, unknown>) => void;
};

const GLOBAL_KEY = "__webCellPageHost";

function globals(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

export function mountPage(component: ComponentType<any>, container: Element, props: Record<string, unknown>): void {
  const existing = globals()[GLOBAL_KEY] as PageHost | undefined;
  if (existing !== undefined) {
    existing.mount(component, props);
    return;
  }
  const root = createRoot(container);
  const host: PageHost = {
    root,
    mount: (next, nextProps) => root.render(createElement(next, nextProps))
  };
  globals()[GLOBAL_KEY] = host;
  host.mount(component, props);
}
