// A renewal that outlives the page that asked for it.
//
// Renewing an expiring GitHub sign-in spends its refresh token the moment
// GitHub reads the request; the new pair is in the answer alone. A page left
// between the two (a project opened from the list, a reload, a closed tab)
// took the answer with it: the browser kept the spent refresh token, the
// next page's renewal was refused, and the person was signed out. The smoke
// test met it often enough, with its 40-second tokens, to wait for every
// renewal before leaving a page.
//
// A page cannot finish a request it no longer exists for (`keepalive` sends
// one, but nobody reads the answer), so a service worker makes it:
// src/host/renew-sw.js, this folder its scope, so it controls no page and
// answers no request of theirs. It keeps each answer under the refresh token
// that bought it until a page says it has stored it (`taken`), and a page
// that asks with the same refresh token meanwhile gets that answer, GitHub
// not asked twice. So the page that comes next needs no step of its own: it
// asks with the refresh token it finds stored, as ever.
//
// Where an answer waits. A sign-in kept in the browser ("Keep me signed in")
// may be asked for days later, when the worker is long stopped, so its
// answer goes to IndexedDB (`rrd-renewals`, one at a time, under the refresh
// token's SHA-256) and is removed once taken. A sign-in that is a tab's own
// is never written to disk, as its owner chose: it waits in the worker's
// memory, HOLD_MS at least, and a tab that is gone has no use for it.
// Signing out drops both, a renewal still out included (`forget`).
//
// Without service workers (or module ones) the page asks the relay itself,
// as it did.

export const RENEWALS_DB = "rrd-renewals";
const STORE = "answers";
/** How long the worker is kept running for an answer no page has taken yet. */
export const HOLD_MS = 30 * 1000;
/** How long a page waits for the worker to be running, then for its answer. */
const START_MS = 3000;
const ANSWER_MS = 45 * 1000;

/** What an answer is kept under: a digest, so a spent token is not written down again. */
async function keyOf(refresh) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(refresh)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One renewal asked of the relay: {status, answer, at}. `at` is when it was
 * answered, which its `expires_in` counts from, however much later it is read.
 */
export async function askRelay({ url, client, refresh }, doFetch, now = () => Date.now()) {
  const response = await doFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: client, grant_type: "refresh_token", refresh_token: refresh }).toString()
  });
  const answer = await response.json().catch(() => null);
  return { status: response.status, answer: answer && typeof answer === "object" ? answer : {}, at: now() };
}

/** The worker's side: renewals out and answers not yet taken. */
export class Exchanges {
  /** @param {{store?: object|null, fetchImpl?: Function, now?: Function}} [options] */
  constructor({ store = null, fetchImpl, now = () => Date.now() } = {}) {
    this.store = store;
    this.doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.now = now;
    this.entries = new Map();
  }

  /** The answer for this refresh token: one waiting, one on its way, or GitHub's. */
  async exchange(request) {
    const key = await keyOf(request.refresh);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { answer: null, taken: null };
      entry.gone = new Promise((resolve) => { entry.taken = resolve; });
      this.entries.set(key, entry);
      entry.answer = this._ask(key, request, entry);
    }
    return entry.answer;
  }

  async _ask(key, request, entry) {
    let result = null;
    try {
      // A store that fails is a sign-in as it was before this file: ask.
      const kept = this.store ? await this.store.get(key).catch(() => null) : null;
      if (kept) return (result = kept);
      result = await askRelay(request, this.doFetch, this.now);
      // Not after a sign-out meanwhile: what it dropped stays dropped.
      if (result.answer.access_token && request.keep && this.store && this.entries.get(key) === entry) {
        await this.store.put(key, result).catch(() => {});
        if (this.entries.get(key) !== entry) await this.store.remove(key).catch(() => {});
      }
      return result;
    } finally {
      // Nothing to keep of a refusal or a request that failed: the next asks again.
      if (!(result && result.answer.access_token)) this._drop(key, entry);
    }
  }

  _drop(key, entry) {
    if (this.entries.get(key) === entry) this.entries.delete(key);
    entry.taken();
  }

  /** Resolves when the answer has been taken, or there is none to take. */
  async waiting(refresh) {
    const entry = this.entries.get(await keyOf(refresh));
    if (entry) await entry.gone;
  }

  /** A page has stored the pair this refresh token bought. */
  async taken(refresh) {
    const key = await keyOf(refresh);
    const entry = this.entries.get(key);
    if (entry) this._drop(key, entry);
    if (this.store) await this.store.remove(key).catch(() => {});
  }

  /** Signed out: every answer goes, those still on their way included. */
  async forget() {
    for (const [key, entry] of [...this.entries]) this._drop(key, entry);
    if (this.store) await this.store.clear().catch(() => {});
  }
}

/** The answer waiting in IndexedDB: one, since a browser keeps one sign-in. */
export function idbExchangeStore(idb = globalThis.indexedDB) {
  let opening = null;
  const open = () => (opening ??= new Promise((resolve, reject) => {
    const request = idb.open(RENEWALS_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(request.error); };
  }));
  const run = async (mode, work) => {
    const tx = (await open()).transaction(STORE, mode);
    const request = work(tx.objectStore(STORE));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(request && request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (key) => run("readonly", (store) => store.get(key)),
    put: (key, value) => run("readwrite", (store) => { store.clear(); return store.put(value, key); }),
    remove: (key) => run("readwrite", (store) => store.delete(key)),
    clear: () => run("readwrite", (store) => store.clear())
  };
}

/** The worker once it is running, or null: it was refused, or takes too long to start. */
async function running(registration, wait) {
  if (registration.active) return registration.active;
  const worker = registration.waiting || registration.installing;
  if (!worker) return null;
  return new Promise((resolve) => {
    const done = (value) => { clearTimeout(timer); worker.removeEventListener("statechange", look); resolve(value); };
    const look = () => {
      if (worker.state === "activated") done(worker);
      else if (worker.state === "redundant") done(null);
    };
    const timer = setTimeout(() => done(null), wait);
    worker.addEventListener("statechange", look);
    look();
  });
}

/**
 * The page's side. `exchange()` answers {status, answer, at}, or null where
 * there is no worker to ask, and the page then asks the relay itself. A
 * worker that was asked and does not answer is an error, not null: it may
 * have spent the refresh token, and the next try gets its answer.
 * @param {{serviceWorker?: object, url?: URL, start?: number, wait?: number, Channel?: Function}} [options]
 */
export function renewalWorker({
  serviceWorker = globalThis.navigator?.serviceWorker,
  url = new URL("./renew-sw.js", import.meta.url),
  start = START_MS, wait = ANSWER_MS, Channel = globalThis.MessageChannel
} = {}) {
  let worker = null;
  const get = async () => {
    if (!serviceWorker || typeof serviceWorker.register !== "function") return null;
    try { return await running(await serviceWorker.register(url, { type: "module" }), start); } catch { return null; }
  };
  return {
    async exchange(request) {
      worker = await get();
      if (!worker) return null;
      const { port1, port2 } = new Channel();
      try {
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("The GitHub sign-in's renewal was not answered in time. It is tried again with the next request.")), wait);
          port1.onmessage = ({ data }) => {
            clearTimeout(timer);
            if (data && data.result) resolve(data.result);
            else reject(new TypeError((data && data.error) || "the renewal failed"));
          };
          worker.postMessage({ type: "exchange", request }, [port2]);
        });
      } finally {
        port1.close();
      }
    },
    /** This page has stored what `refresh` bought. */
    taken(refresh) {
      if (worker) worker.postMessage({ type: "taken", refresh });
    },
    /** Signed out: nothing of the sign-in may wait in the worker. */
    async forget() {
      try {
        const registration = await serviceWorker?.getRegistration?.(new URL("./", url).href);
        registration?.active?.postMessage({ type: "forget" });
      } catch { /* no worker, nothing waiting */ }
    }
  };
}
