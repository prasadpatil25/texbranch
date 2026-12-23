// The service worker that renews the GitHub sign-in, so that the answer
// outlives a page left while it was on its way (src/host/exchange.js says
// what and why). It lives here for its scope: this folder holds no page, so
// it controls none and has no fetch handler to put in anyone's way.

import { Exchanges, idbExchangeStore, HOLD_MS } from "./exchange.js";

const exchanges = new Exchanges({ store: self.indexedDB ? idbExchangeStore() : null });

self.addEventListener("message", (event) => {
  const { type, request, refresh } = event.data || {};
  if (type === "exchange") {
    const port = event.ports[0];
    event.waitUntil((async () => {
      try {
        port.postMessage({ result: await exchanges.exchange(request) });
      } catch (err) {
        port.postMessage({ error: err.message });
        return;
      }
      // An idle worker is stopped, and a tab's own sign-in waits in memory
      // alone: stay until the answer is taken, for the page that comes next.
      await Promise.race([exchanges.waiting(request.refresh), new Promise((resolve) => setTimeout(resolve, HOLD_MS))]);
    })());
  } else if (type === "taken") {
    event.waitUntil(exchanges.taken(refresh));
  } else if (type === "forget") {
    event.waitUntil(exchanges.forget());
  }
});
