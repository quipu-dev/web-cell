import { describe, expect, it } from "vitest";
import { acquireCellLease, cellLeaseName } from "../../site/cell-lease.js";

class FakeLocks {
  held = new Set();
  calls: Array<{ name: string; ifAvailable?: boolean; mode?: string }> = [];

  request(name, options, callback) {
    this.calls.push({ name, ifAvailable: options?.ifAvailable, mode: options?.mode });
    if (options?.ifAvailable === true && this.held.has(name)) {
      return Promise.resolve(callback(null));
    }
    this.held.add(name);
    return new Promise((resolve, reject) => {
      let result;
      try {
        result = callback({ name, mode: options?.mode });
      } catch (error) {
        this.held.delete(name);
        reject(error);
        return;
      }
      Promise.resolve(result).then(
        () => {
          this.held.delete(name);
          resolve(undefined);
        },
        (error) => {
          this.held.delete(name);
          reject(error);
        }
      );
    });
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("cell lease", () => {
  it("uses one exclusive lock name per cell", () => {
    expect(cellLeaseName("a/b")).toBe("softlet:cell:a/b");
    expect(cellLeaseName("other")).not.toBe(cellLeaseName("a/b"));
  });

  it("grants one tab, denies a second, and releases the name", async () => {
    const locks = new FakeLocks();
    const first = await acquireCellLease("cell-1", locks);
    expect(first).toMatchObject({ supported: true, granted: true });
    expect(locks.calls[0]).toEqual({ name: "softlet:cell:cell-1", ifAvailable: true, mode: "exclusive" });

    const second = await acquireCellLease("cell-1", locks);
    expect(second).toMatchObject({ supported: true, granted: false });

    const otherCell = await acquireCellLease("cell-2", locks);
    expect(otherCell).toMatchObject({ supported: true, granted: true });

    first.release();
    first.release();
    await tick();
    const third = await acquireCellLease("cell-1", locks);
    expect(third).toMatchObject({ supported: true, granted: true });
    otherCell.release();
    third.release();
  });

  it("refuses to pretend a lease exists without Web Locks", async () => {
    const result = await acquireCellLease("cell-1", null);
    expect(result).toMatchObject({ supported: false, granted: false });
    expect(typeof result.release).toBe("function");
    expect(() => result.release()).not.toThrow();
  });
});
