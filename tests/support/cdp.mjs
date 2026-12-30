/** A small Chrome DevTools Protocol client plus polling helpers. */

export async function waitForJson(url, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout fetching ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Runtime.consoleAPICalled") {
        const args = (message.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ");
        this.events.push(`console.${message.params.type}: ${args}`);
      }
      if (message.method === "Runtime.exceptionThrown") {
        this.events.push(
          `exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`
        );
      }
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails);
      throw new Error(`evaluate failed: ${detail}`);
    }
    return result.result?.value;
  }
}

export async function waitFor(cdp, description, expression, timeoutMs = Number(process.env.E2E_TIMEOUT ?? 90_000)) {
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = await cdp.evaluate(expression);
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

export function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

export async function clickPageUpdate(cdp, description = "page update prompt") {
  await waitFor(cdp, description, `!!document.querySelector(".cell-stale button")`);
  await cdp.evaluate(`document.querySelector(".cell-stale button").click()`);
}
