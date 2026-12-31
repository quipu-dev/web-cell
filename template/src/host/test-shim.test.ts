import { describe, it } from "vitest";
import * as shim from "./test-shim.js";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function passes(fn: () => unknown, message: string): void {
  try {
    fn();
  } catch (error) {
    throw new Error(`${message}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function fails(fn: () => unknown, message: string): void {
  let thrown = false;
  try {
    fn();
  } catch {
    thrown = true;
  }
  check(thrown, message);
}

async function failsAsync(fn: () => Promise<unknown>, message: string): Promise<void> {
  let thrown = false;
  try {
    await fn();
  } catch {
    thrown = true;
  }
  check(thrown, message);
}

describe("test shim", () => {
  it("matches equality, negation and asymmetric arrays", () => {
    passes(() => shim.expect(1).toBe(1), "toBe accepts equal values");
    fails(() => shim.expect(1).toBe(2), "toBe rejects different values");
    passes(() => shim.expect(1).not.toBe(2), "not toBe accepts different values");
    fails(() => shim.expect({ a: 1 }).not.toEqual({ a: 1 }), "not toEqual rejects equal objects");
    passes(() => shim.expect([1, 2, 3]).toEqual(shim.expect.arrayContaining([2, 3])), "arrayContaining matches");
    fails(() => shim.expect([1, 2]).toEqual(shim.expect.arrayContaining([3])), "arrayContaining rejects");
    passes(() => shim.expect({ a: 1, b: { c: 2 } }).toMatchObject({ b: { c: 2 } }), "toMatchObject matches a subtree");
    passes(() => shim.expect("hello").toContain("ell"), "toContain matches a string");
    passes(() => shim.expect({ a: 1 }).toHaveProperty("a", 1), "toHaveProperty finds a path");
    fails(() => shim.expect({ a: 1 }).not.toHaveProperty("a"), "not toHaveProperty rejects a present key");
    passes(() => shim.expect([1, 2]).toHaveLength(2), "toHaveLength counts entries");
    passes(() => shim.expect(new Uint8Array(2)).toBeInstanceOf(Uint8Array), "toBeInstanceOf checks constructors");
    passes(() => shim.expect(5).toBeGreaterThanOrEqual(5), "toBeGreaterThanOrEqual accepts equality");
    passes(() => shim.expect(5).toBeLessThanOrEqual(5), "toBeLessThanOrEqual accepts equality");
  });

  it("matches thrown errors and numbers", () => {
    passes(() => shim.expect(() => { throw new Error("boom"); }).toThrow("boom"), "toThrow matches a message");
    passes(() => shim.expect(() => undefined).not.toThrow(), "not toThrow accepts a quiet function");
    fails(() => shim.expect(() => undefined).toThrow(), "toThrow rejects a quiet function");
    passes(() => shim.expect(90.9).toBeCloseTo(90.9, 1), "toBeCloseTo accepts equal numbers");
    fails(() => shim.expect(90.9).toBeCloseTo(91.1, 1), "toBeCloseTo rejects distant numbers");
    passes(() => shim.expect("hello").toMatch(/ell/), "toMatch accepts a regular expression");
  });

  it("awaits resolved and rejected promises", async () => {
    await shim.expect(Promise.resolve(3)).resolves.toBe(3);
    await shim.expect(Promise.reject(new Error("nope"))).rejects.toThrow("nope");
    await shim.expect(Promise.reject({ code: "x", extra: 1 })).rejects.toMatchObject({ code: "x" });
    await failsAsync(async () => {
      await shim.expect(Promise.resolve(3)).rejects.toBe(3);
    }, "rejects rejects a fulfilled promise");
    await failsAsync(async () => {
      await shim.expect(Promise.reject(new Error("nope"))).resolves.toBe(3);
    }, "resolves rejects a rejected promise");
  });

  it("runs registered tests, filters by name and reports failures", async () => {
    shim.describe("inner", () => {
      shim.it("passes", () => undefined);
      shim.it("fails", () => {
        throw new Error("boom");
      });
    });
    const filtered = await shim.__run({ name: "passes" });
    check(filtered.total === 2, "the filter still reports the registered total");
    check(filtered.passed === 1 && filtered.failed === 0, "the name filter selects one test");
    const result = await shim.__run({});
    check(result.total === 2, "both registered tests are counted");
    check(result.passed === 1 && result.failed === 1, "one test passes and one fails");
    check(result.failures[0]?.name.includes("fails") === true, "the failure names the test");
    check(result.failures[0]?.message.includes("boom") === true, "the failure keeps the error message");
  });
});
