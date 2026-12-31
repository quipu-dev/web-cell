import { describe, expect, it } from "vitest";
import { createCellLinkBroker } from "../../site/cell-link.js";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe("runtime cell link", () => {
  it("connects only the current host and page ends and reports peer changes", async () => {
    const broker = createCellLinkBroker();
    const host = broker.host();
    const page = broker.page();
    const hostPeers: boolean[] = [];
    const pagePeers: boolean[] = [];
    host.link.onPeer((present) => hostPeers.push(present));
    page.link.onPeer((present) => pagePeers.push(present));

    expect(host.link.peer).toBe(false);
    expect(page.link.peer).toBe(false);
    expect(host.link.post("too-early")).toBe(false);

    host.attach();
    expect(host.link.peer).toBe(false);
    page.attach();
    expect(host.link.peer).toBe(true);
    expect(page.link.peer).toBe(true);
    expect(hostPeers).toEqual([false, true]);
    expect(pagePeers).toEqual([false, true]);

    const received: unknown[] = [];
    page.link.onMessage((message) => received.push(message));
    expect(host.link.post({ hello: "page" })).toBe(true);
    await tick();
    expect(received).toEqual([{ hello: "page" }]);

    host.detach();
    expect(page.link.peer).toBe(false);
    expect(page.link.post("nowhere")).toBe(false);
    expect(host.link.post("nowhere")).toBe(false);

    host.attach();
    expect(page.link.peer).toBe(true);
    host.link.post("again");
    await tick();
    expect(received.at(-1)).toBe("again");
    broker.dispose();
  });

  it("drops messages when the other generation is absent", async () => {
    const broker = createCellLinkBroker();
    const host = broker.host();
    const page = broker.page();
    const received: unknown[] = [];

    host.attach();
    page.attach();
    host.link.post("queued-not-listened");
    await tick();
    expect(received).toEqual([]);

    page.link.onMessage((message) => received.push(message));
    await tick();
    expect(received).toEqual(["queued-not-listened"]);

    page.detach();
    host.link.post("lost-with-generation");
    await tick();
    page.attach();
    page.link.onMessage((message) => received.push(message));
    await tick();
    expect(received).toEqual(["queued-not-listened"]);
    broker.dispose();
  });

  it("resets the channel when either generation is replaced", async () => {
    const broker = createCellLinkBroker();
    const host1 = broker.host();
    const page1 = broker.page();
    const received: string[] = [];
    host1.attach();
    page1.attach();
    page1.link.onMessage((message) => received.push(String(message)));
    host1.link.post("from-host-1");
    await tick();
    expect(received).toEqual(["from-host-1"]);

    const host2 = broker.host();
    host2.attach();
    expect(host1.link.peer).toBe(false);
    expect(host2.link.peer).toBe(true);
    expect(page1.link.peer).toBe(true);
    host1.link.post("stale-host");
    host2.link.post("from-host-2");
    await tick();
    expect(received).toEqual(["from-host-1", "from-host-2"]);

    const page2 = broker.page();
    page2.attach();
    expect(page1.link.peer).toBe(false);
    expect(page2.link.peer).toBe(true);
    expect(host2.link.peer).toBe(true);
    expect(received).toEqual(["from-host-1", "from-host-2"]);
    const received2: string[] = [];
    page2.link.onMessage((message) => received2.push(String(message)));
    host2.link.post("to-page-2");
    await tick();
    expect(received2).toEqual(["to-page-2"]);
    broker.dispose();
    expect(host2.link.post("closed")).toBe(false);
  });
});
