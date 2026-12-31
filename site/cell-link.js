/**
 * The runtime-owned link between the current host generation and the current
 * page generation of one cell route.
 *
 * Each side gets a long-lived public link object and a fresh endpoint per
 * generation. The broker connects a host end and a page end with one
 * MessageChannel and only while both are current; detaching closes the
 * channel and drops queued messages, so a message never crosses a generation
 * boundary. Cell code cannot close the underlying ports.
 */
export function createCellLinkBroker(options = {}) {
  const Channel = options.MessageChannel ?? globalThis.MessageChannel;
  let host = null;
  let page = null;
  let channel = null;
  let closed = false;

  function createSide() {
    const messageListeners = new Set();
    const peerListeners = new Set();
    let port = null;
    let peer = false;
    let pending = [];
    let disposed = false;

    const link = {
      get peer() {
        return peer;
      },
      post(message, transfer) {
        if (disposed || port === null || !peer) return false;
        if (transfer === undefined) port.postMessage(message);
        else port.postMessage(message, transfer);
        return true;
      },
      onMessage(listener) {
        if (typeof listener !== "function") throw new TypeError("link listener 必须是函数");
        if (disposed) return () => {};
        messageListeners.add(listener);
        while (pending.length > 0 && messageListeners.size > 0) deliver(pending.shift());
        return () => messageListeners.delete(listener);
      },
      onPeer(listener) {
        if (typeof listener !== "function") throw new TypeError("link peer listener 必须是函数");
        if (disposed) return () => {};
        peerListeners.add(listener);
        notifyOne(listener, peer);
        return () => peerListeners.delete(listener);
      }
    };

    function notifyOne(listener, value) {
      try {
        listener(value);
      } catch (error) {
        console.error("cell link peer listener failed", error);
      }
    }

    function deliver(message) {
      if (disposed) return;
      if (messageListeners.size === 0) {
        pending.push(message);
        return;
      }
      for (const listener of [...messageListeners]) notifyOne(listener, message);
    }

    const side = {
      link,
      attachPort(next) {
        if (disposed) return;
        port = next;
        port.onmessage = (event) => deliver(event.data);
      },
      dropPort() {
        if (port === null) return;
        port.onmessage = null;
        port.close();
        port = null;
        pending = [];
      },
      setPeer(next) {
        if (disposed || peer === next) return;
        peer = next;
        for (const listener of [...peerListeners]) notifyOne(listener, next);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        side.dropPort();
        messageListeners.clear();
        peerListeners.clear();
        peer = false;
      }
    };
    return side;
  }

  function dropConnection() {
    if (channel === null) return;
    if (host !== null) host.dropPort();
    if (page !== null) page.dropPort();
    channel.port1.close();
    channel.port2.close();
    channel = null;
    if (host !== null) host.setPeer(false);
    if (page !== null) page.setPeer(false);
  }

  function connect() {
    if (closed || channel !== null || host === null || page === null) return;
    if (typeof Channel !== "function") throw new Error("MessageChannel 不可用");
    channel = new Channel();
    host.attachPort(channel.port1);
    page.attachPort(channel.port2);
    host.setPeer(true);
    page.setPeer(true);
  }

  function attachHost(side) {
    if (closed || host === side) return;
    if (host !== null) dropConnection();
    host = side;
    connect();
  }

  function attachPage(side) {
    if (closed || page === side) return;
    if (page !== null) dropConnection();
    page = side;
    connect();
  }

  function detachHost(side) {
    if (host !== side) return;
    dropConnection();
    host = null;
  }

  function detachPage(side) {
    if (page !== side) return;
    dropConnection();
    page = null;
  }

  function makeEnd(kind) {
    const side = createSide();
    return {
      link: side.link,
      attach() {
        if (kind === "host") attachHost(side);
        else attachPage(side);
      },
      detach() {
        if (kind === "host") detachHost(side);
        else detachPage(side);
      },
      dispose() {
        if (kind === "host") detachHost(side);
        else detachPage(side);
        side.dispose();
      }
    };
  }

  return {
    host() {
      return makeEnd("host");
    },
    page() {
      return makeEnd("page");
    },
    dispose() {
      if (closed) return;
      closed = true;
      dropConnection();
      const oldHost = host;
      const oldPage = page;
      host = null;
      page = null;
      oldHost?.dispose();
      oldPage?.dispose();
    }
  };
}
