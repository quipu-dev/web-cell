/**
 * One exclusive Web Lock per cell route. The lease is held for as long as the
 * tab is on the cell route; the browser releases it when the document goes
 * away (tab close, crash, reload). Only the site runtime touches it; cell code
 * never sees the lock.
 */

export function cellLeaseName(cellId) {
  return `softlet:cell:${cellId}`;
}

/**
 * Try to acquire the cell's exclusive lease without waiting.
 *
 * Returns `{ supported, granted, release }`. `supported` is false when this
 * browser has no Web Locks; callers should refuse to open the cell rather than
 * run without a lease. `release` is idempotent.
 */
export function acquireCellLease(cellId, locks = globalThis.navigator?.locks) {
  if (locks === undefined || locks === null || typeof locks.request !== "function") {
    return Promise.resolve({ supported: false, granted: false, release() {} });
  }
  return new Promise((resolve) => {
    let settled = false;
    let releaseLock = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const request = locks.request(
        cellLeaseName(cellId),
        { mode: "exclusive", ifAvailable: true },
        (lock) => {
          if (lock === null) {
            finish({ supported: true, granted: false, release() {} });
            return undefined;
          }
          const hold = new Promise((done) => {
            releaseLock = done;
          });
          finish({
            supported: true,
            granted: true,
            release() {
              const done = releaseLock;
              releaseLock = null;
              done?.();
            }
          });
          return hold;
        }
      );
      if (request !== undefined && typeof request.catch === "function") {
        request.catch(() => finish({ supported: true, granted: false, release() {} }));
      }
    } catch {
      finish({ supported: true, granted: false, release() {} });
    }
  });
}
