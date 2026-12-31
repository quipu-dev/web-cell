/**
 * Selection state for the files page. Selection only exists while the
 * dedicated selection mode is active; leaving the mode drops every name.
 */
export function createSelectionModel() {
  let active = false;
  let names = new Set();
  let anchor = null;

  return {
    isActive: () => active,
    enter() {
      active = true;
      names = new Set();
      anchor = null;
    },
    leave() {
      active = false;
      names = new Set();
      anchor = null;
    },
    has: (name) => names.has(name),
    get size() {
      return names.size;
    },
    names: () => [...names],
    get anchor() {
      return anchor;
    },
    set(name, selected) {
      if (!active) return;
      if (selected) names.add(name);
      else names.delete(name);
      anchor = name;
    },
    add(name) {
      if (!active) return;
      names.add(name);
      anchor = name;
    },
    toggle(name) {
      if (!active) return;
      if (names.has(name)) names.delete(name);
      else names.add(name);
      anchor = name;
    },
    selectOnly(name) {
      if (!active) return;
      names = new Set([name]);
      anchor = name;
    },
    selectRange(order, target) {
      if (!active) return;
      const to = order.indexOf(target);
      const from = anchor === null ? -1 : order.indexOf(anchor);
      if (from === -1 || to === -1) {
        names = new Set([target]);
        anchor = target;
        return;
      }
      const [start, end] = from <= to ? [from, to] : [to, from];
      names = new Set(order.slice(start, end + 1));
    },
    selectAll(order) {
      if (!active) return;
      names = new Set(order);
      anchor = order[0] ?? null;
    },
    replace(next, nextAnchor = next[0] ?? null) {
      if (!active) return;
      names = new Set(next);
      anchor = nextAnchor;
    },
    clear() {
      if (!active) return;
      names = new Set();
      anchor = null;
    },
    sync(existing) {
      for (const name of [...names]) {
        if (!existing.has(name)) names.delete(name);
      }
      if (anchor !== null && !existing.has(anchor)) anchor = null;
    }
  };
}
