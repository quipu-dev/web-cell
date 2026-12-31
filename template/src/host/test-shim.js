/**
 * The browser-side Vitest shim used by cell tests. It is intentionally small:
 * describe/it/expect plus the matcher subset the template tests use. A test
 * bundle maps the bare `vitest` import to this module, so both the test file
 * and the generated entry share one test registry.
 */

const DEFAULT_TIMEOUT_MS = 5000;
const tests = [];
const suiteStack = [];

export function describe(name, fn) {
  suiteStack.push(String(name));
  try {
    const result = fn();
    if (result !== undefined && typeof result.then === "function") {
      throw new Error("describe 回调必须是同步函数");
    }
  } finally {
    suiteStack.pop();
  }
}
describe.skip = () => {};

function registerTest(name, fn, timeout) {
  const full = [...suiteStack, String(name)].join(" › ");
  tests.push({
    name: full,
    fn,
    ...(typeof timeout === "number" ? { timeout } : {})
  });
}

export function it(name, fn, timeout) {
  registerTest(name, fn, timeout);
}
it.skip = () => {};
export const test = it;
test.skip = it.skip;

function now() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function pretty(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "function") return "[Function]";
  if (typeof value === "symbol") return String(value);
  if (isAsymmetric(value)) return String(value);
  try {
    const seen = new WeakSet();
    return JSON.stringify(
      value,
      (_key, item) => {
        if (typeof item === "bigint") return `${item}n`;
        if (typeof item === "function") return "[Function]";
        if (typeof item === "undefined") return undefined;
        if (item !== null && typeof item === "object") {
          if (seen.has(item)) return "[Circular]";
          seen.add(item);
        }
        return item;
      },
      2
    ) ?? String(value);
  } catch {
    return String(value);
  }
}

const ASYMMETRIC = Symbol.for("cell.test.asymmetric");

function isAsymmetric(value) {
  return value !== null && typeof value === "object" && value[ASYMMETRIC] === true;
}

function asymmetric(match) {
  return {
    [ASYMMETRIC]: true,
    asymmetricMatch: match,
    toString() {
      return "asymmetricMatcher";
    }
  };
}

function seenPair(seen, a, b) {
  for (const [left, right] of seen) {
    if (left === a && right === b) return true;
  }
  return false;
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function equals(a, b, strict = false, seen = []) {
  if (isAsymmetric(b)) return b.asymmetricMatch(a);
  if (isAsymmetric(a)) return a.asymmetricMatch(b);
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  }
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    return ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && a.constructor === b.constructor && sameBytes(a, b);
  }
  if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
    return a instanceof ArrayBuffer && b instanceof ArrayBuffer && sameBytes(new Uint8Array(a), new Uint8Array(b));
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    if (seenPair(seen, a, b)) return true;
    seen.push([a, b]);
    for (let index = 0; index < a.length; index += 1) {
      if (!equals(a[index], b[index], strict, seen)) return false;
    }
    return true;
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [key, value] of a) {
      if (!b.has(key) || !equals(value, b.get(key), strict, seen)) return false;
    }
    return true;
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
    for (const value of a) {
      if (!b.has(value)) return false;
    }
    return true;
  }

  if (seenPair(seen, a, b)) return true;
  seen.push([a, b]);
  const keysA = Object.keys(a).filter((key) => strict || a[key] !== undefined);
  const keysB = Object.keys(b).filter((key) => strict || b[key] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!equals(a[key], b[key], strict, seen)) return false;
  }
  return true;
}

function matchesObject(actual, expected, seen = []) {
  if (isAsymmetric(expected)) return expected.asymmetricMatch(actual);
  if (expected === null || typeof expected !== "object") return equals(actual, expected, false, seen);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    if (seenPair(seen, actual, expected)) return true;
    seen.push([actual, expected]);
    for (let index = 0; index < expected.length; index += 1) {
      if (!matchesObject(actual[index], expected[index], seen)) return false;
    }
    return true;
  }
  if (actual === null || typeof actual !== "object") return false;
  if (seenPair(seen, actual, expected)) return true;
  seen.push([actual, expected]);
  for (const key of Object.keys(expected)) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    if (!matchesObject(actual[key], expected[key], seen)) return false;
  }
  return true;
}

function pathParts(path) {
  if (Array.isArray(path)) return path.map(String);
  return String(path)
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter((part) => part !== "");
}

function lookupPath(value, parts) {
  let current = value;
  for (const part of parts) {
    if (current === null || current === undefined) return { found: false };
    const holder = Object(current);
    if (!(part in holder)) return { found: false };
    current = holder[part];
  }
  return { found: true, value: current };
}

const matchers = {
  toBe(actual, expected) {
    return { pass: Object.is(actual, expected), message: `to be ${pretty(expected)}` };
  },
  toEqual(actual, expected) {
    return { pass: equals(actual, expected), message: `to equal ${pretty(expected)}` };
  },
  toStrictEqual(actual, expected) {
    return { pass: equals(actual, expected, true), message: `to strictly equal ${pretty(expected)}` };
  },
  toContain(actual, expected) {
    if (typeof actual === "string") {
      return { pass: actual.includes(String(expected)), message: `to contain ${pretty(expected)}` };
    }
    if (Array.isArray(actual)) {
      return { pass: actual.some((item) => equals(item, expected)), message: `to contain ${pretty(expected)}` };
    }
    return { pass: false, message: `to contain ${pretty(expected)}` };
  },
  toMatch(actual, expected) {
    const text = String(actual);
    const pass =
      expected instanceof RegExp ? expected.test(text) : text.includes(String(expected));
    return { pass, message: `to match ${pretty(String(expected))}` };
  },
  toMatchObject(actual, expected) {
    return { pass: matchesObject(actual, expected), message: `to match object ${pretty(expected)}` };
  },
  toHaveLength(actual, expected) {
    return {
      pass: actual !== null && actual !== undefined && actual.length === expected,
      message: `to have length ${pretty(expected)}`
    };
  },
  toHaveProperty(actual, path, ...rest) {
    const parts = pathParts(path);
    const hit = lookupPath(actual, parts);
    let pass = hit.found;
    if (hit.found && rest.length > 0) pass = equals(hit.value, rest[0]);
    return { pass, message: `to have property ${JSON.stringify(String(path))}` };
  },
  toBeUndefined(actual) {
    return { pass: actual === undefined, message: "to be undefined" };
  },
  toBeDefined(actual) {
    return { pass: actual !== undefined, message: "to be defined" };
  },
  toBeNull(actual) {
    return { pass: actual === null, message: "to be null" };
  },
  toBeTruthy(actual) {
    return { pass: Boolean(actual), message: "to be truthy" };
  },
  toBeFalsy(actual) {
    return { pass: !actual, message: "to be falsy" };
  },
  toBeGreaterThan(actual, expected) {
    return { pass: actual > expected, message: `to be greater than ${pretty(expected)}` };
  },
  toBeGreaterThanOrEqual(actual, expected) {
    return { pass: actual >= expected, message: `to be greater than or equal to ${pretty(expected)}` };
  },
  toBeLessThan(actual, expected) {
    return { pass: actual < expected, message: `to be less than ${pretty(expected)}` };
  },
  toBeLessThanOrEqual(actual, expected) {
    return { pass: actual <= expected, message: `to be less than or equal to ${pretty(expected)}` };
  },
  toBeInstanceOf(actual, expected) {
    return { pass: actual instanceof expected, message: `to be an instance of ${expected?.name ?? "constructor"}` };
  },
  toBeCloseTo(actual, expected, digits = 2) {
    const tolerance = Math.pow(10, -digits) / 2;
    return {
      pass: Math.abs(actual - expected) < tolerance,
      message: `to be close to ${pretty(expected)}`
    };
  },
  toThrow(actual, expected) {
    if (typeof actual !== "function") {
      return { pass: false, message: "to be a function that throws" };
    }
    let threw = false;
    let error;
    try {
      actual();
    } catch (caught) {
      threw = true;
      error = caught;
    }
    if (!threw) return { pass: false, message: "to throw" };
    if (expected === undefined) return { pass: true, message: "to throw" };
    const message = error instanceof Error ? error.message : String(error);
    let matched = false;
    if (expected instanceof RegExp) matched = expected.test(message);
    else if (typeof expected === "string") matched = message.includes(expected);
    else if (typeof expected === "function") matched = error instanceof expected;
    else matched = true;
    return { pass: matched, message: expected === undefined ? "to throw" : `to throw ${pretty(expected)}` };
  }
};

function invokeMatcher(name, actual, args, not) {
  const matcher = matchers[name];
  if (matcher === undefined) throw new Error(`vitest 垫片不支持 matcher：${name}`);
  const result = matcher(actual, ...args);
  if (not ? result.pass : !result.pass) {
    throw new Error(`expected ${pretty(actual)} ${not ? "not " : ""}${result.message}`);
  }
}

function runMatcher(name, value, args, not, asyncMode) {
  if (asyncMode === null) {
    invokeMatcher(name, value, args, not);
    return undefined;
  }
  return (async () => {
    let actual;
    let rejected = false;
    try {
      actual = await value;
    } catch (error) {
      actual = error;
      rejected = true;
    }
    if (asyncMode === "resolves" && rejected) {
      throw new Error(`expected promise to resolve, but it rejected with ${errorMessage(actual)}`);
    }
    if (asyncMode === "rejects" && !rejected) {
      throw new Error(`expected promise to reject, but it resolved with ${pretty(actual)}`);
    }
    if (asyncMode === "rejects" && name === "toThrow") {
      invokeMatcher(name, () => {
        throw actual;
      }, args, not);
      return;
    }
    invokeMatcher(name, actual, args, not);
  })();
}

function makeExpectation(value, not = false, asyncMode = null) {
  const expectation = {
    get not() {
      return makeExpectation(value, !not, asyncMode);
    },
    get resolves() {
      return makeExpectation(value, not, "resolves");
    },
    get rejects() {
      return makeExpectation(value, not, "rejects");
    }
  };
  for (const name of Object.keys(matchers)) {
    expectation[name] = (...args) => runMatcher(name, value, args, not, asyncMode);
  }
  return expectation;
}

export function expect(value) {
  return makeExpectation(value);
}

expect.arrayContaining = (items) =>
  asymmetric((actual) =>
    Array.isArray(actual) && items.every((item) => actual.some((candidate) => equals(candidate, item)))
  );
expect.objectContaining = (object) =>
  asymmetric((actual) => actual !== null && typeof actual === "object" && matchesObject(actual, object));
expect.stringContaining = (part) =>
  asymmetric((actual) => typeof actual === "string" && actual.includes(String(part)));

export async function __run(options = {}) {
  const started = now();
  const filter = typeof options.name === "string" && options.name !== "" ? options.name : "";
  const failures = [];
  let passed = 0;
  let failed = 0;
  for (const entry of tests) {
    if (filter !== "" && !entry.name.includes(filter)) continue;
    const timeoutMs =
      typeof entry.timeout === "number"
        ? entry.timeout
        : typeof options.timeoutMs === "number"
          ? options.timeoutMs
          : DEFAULT_TIMEOUT_MS;
    try {
      if (typeof entry.fn !== "function") throw new Error(`测试没有函数体：${entry.name}`);
      let timer;
      const call = Promise.resolve().then(() => entry.fn());
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`测试超时（${timeoutMs}ms）：${entry.name}`)), timeoutMs);
      });
      try {
        await Promise.race([call, timeout]);
      } finally {
        clearTimeout(timer);
      }
      passed += 1;
    } catch (error) {
      failed += 1;
      failures.push({
        name: entry.name,
        message: errorMessage(error),
        ...(error instanceof Error && typeof error.stack === "string" ? { stack: error.stack } : {})
      });
    }
  }
  return { total: tests.length, passed, failed, failures, durationMs: Math.max(0, now() - started) };
}
