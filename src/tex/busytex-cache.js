// BusyTeX's copy in this browser: what is kept, where, and for how long.
//
// The tab's TeX is about 400 MB of files. The 341 MB data pack (and biber's
// 21 MB one) are kept by their own Emscripten loaders in IndexedDB
// (EM_PRELOAD_CACHE, 64 MB chunks); everything else -- the engine's 32 MB
// wasm, biber's 10 MB, the pack's 7 MB loader script, which the pipeline
// also fetches a second time as text for its package list -- was left to
// the browser's HTTP cache. Measured in Chrome with one profile and two
// sessions: the pack came from IndexedDB the second time (2.3 s against a
// 17.4 s download), and the engine's wasm was downloaded again anyway. On
// a disk with 1.1 GB free, Chrome's HTTP cache shrinks until entries that
// size are not kept at all, and storage that is not persistent is evicted
// whole when space runs out, so a user saw the whole download every session.
//
// So:
// - The workers fetch the assets folder's files through Cache Storage
//   (AssetCache), under a name made of the release's pinned SHA-256
//   (SOURCE.txt): a new build is a new cache, the old one is deleted, and an
//   unchanged build is never downloaded again. The .data packs are left to
//   the loaders' IndexedDB -- keeping them here too would hold them twice.
//   Scripts the upstream code loads with importScripts() (synchronous, so
//   it cannot wait on a cache) are fetched ahead and handed over as blob
//   URLs.
// - The page asks for persistent storage (keepStorage()) once BusyTeX has
//   loaded; Chrome grants it without asking by its own measures, Firefox
//   asks the user. Persistent storage is not evicted under disk pressure.
// - Stale entries in EM_PRELOAD_CACHE are removed (planPrune()): packs the
//   page no longer loads (texlive-basic and texlive-recommended were 290 MB
//   when all three tiers loaded), chunks past a pack's current count, and
//   chunks with no metadata, which is what a write refused for quota leaves.
// - The page says where BusyTeX came from (describeLoad()) and the editor's
//   settings show the storage and can clear it.

export const CACHE_PREFIX = "rrd-busytex-";
export const PRELOAD_DB = "EM_PRELOAD_CACHE";

/** The cache's name for one BusyTeX build, from SOURCE.txt's pinned SHA-256; null without one. */
export function cacheNameFor(sourceText) {
  const m = /SHA-256\s+([0-9a-f]{64})/i.exec(String(sourceText || ""));
  return m ? CACHE_PREFIX + m[1].slice(0, 16).toLowerCase() : null;
}

/** Whether `url` is a file this cache keeps: in the assets folder, and not a .data pack. */
export function keeps(url, base) {
  const href = String(url);
  return href.startsWith(String(base)) && !/\.data(\?|$)/.test(href) && !/SOURCE\.txt(\?|$)/.test(href);
}

/**
 * Cache Storage in front of fetch, for one assets folder. A cache that cannot
 * be opened (no Cache Storage, no SOURCE.txt, a refused write) is a plain
 * fetch: the copy is a saving, never a condition.
 */
export class AssetCache {
  /**
   * @param {Object} options
   * @param {string|URL} options.base the assets folder
   * @param {CacheStorage} [options.caches]
   * @param {typeof fetch} [options.fetch]
   * @param {string|null} [options.name] the cache's name; open() reads it from SOURCE.txt
   */
  constructor({ base, caches = globalThis.caches, fetch = globalThis.fetch.bind(globalThis), name = null }) {
    this.base = new URL(String(base)).href;
    this.caches = caches || null;
    this._fetch = fetch;
    this.name = name;
    this.stats = { name, hits: 0, misses: 0, hitBytes: 0, missBytes: 0 };
    this._open = null;
  }

  /** An AssetCache whose name comes from the folder's SOURCE.txt. */
  static async open(options) {
    const cache = new AssetCache(options);
    if (!cache.caches) return cache;
    try {
      const response = await cache._fetch(new URL("SOURCE.txt", cache.base).href, { cache: "no-cache" });
      if (response.ok) cache.name = cacheNameFor(await response.text());
    } catch { /* no name: no cache */ }
    cache.stats.name = cache.name;
    return cache;
  }

  get enabled() {
    return !!(this.caches && this.name);
  }

  _store() {
    this._open ??= this.caches.open(this.name);
    return this._open;
  }

  /** fetch(), answered from the cache when it holds the file, and kept in it when it did not. */
  async fetch(input, init = undefined) {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, this.base).href;
    const method = (init && init.method) || (input && input.method) || "GET";
    if (!this.enabled || !keeps(url, this.base) || method !== "GET") return this._fetch(input, init);
    let store = null;
    try {
      store = await this._store();
      const hit = await store.match(url);
      if (hit) {
        this.stats.hits++;
        this.stats.hitBytes += Number(hit.headers.get("content-length")) || 0;
        return hit;
      }
    } catch { store = null; }
    if (!store) return this._fetch(input, init);
    // Two asks for one file at once share one download: the pipeline fetches
    // the pack's loader script as text while the same script is fetched
    // ahead for importScripts(), 7 MB twice on a first session.
    if (this._inflight?.has(url)) {
      const shared = await this._inflight.get(url);
      if (shared) return new Response(shared.body, { status: 200, statusText: shared.statusText, headers: shared.headers });
      return this._fetch(input, init);
    }
    this._inflight ??= new Map();
    let settle;
    this._inflight.set(url, new Promise((resolve) => { settle = resolve; }));
    try {
      return await this._miss(url, store, input, init, settle);
    } finally {
      settle(null);
      this._inflight.delete(url);
    }
  }

  async _miss(url, store, input, init, share) {
    const response = await this._fetch(input, init);
    if (response.status !== 200 || response.headers.get("content-range")) return response;
    // The body is read whole and the cache and the caller each get a response
    // made from it. Handed the network's response (or its clone), Chrome's
    // Cache.put() refused busytex.wasm's 31 MB with "encountered a network
    // error" every time, with or without compileStreaming reading the other
    // branch -- measured in a worker; the scripts beside it, small, were kept
    // -- so the engine was downloaded every session regardless.
    const body = await response.arrayBuffer();
    const headers = new Headers(response.headers);
    const copy = () => new Response(body, { status: 200, statusText: response.statusText, headers });
    share({ body, statusText: response.statusText, headers });
    this.stats.misses++;
    this.stats.missBytes += body.byteLength;
    // Kept behind the caller's back: a refused write (quota) costs the next
    // session a download, not this one its file; it is counted for the page.
    store.put(url, copy()).catch((err) => {
      this.stats.putErrors = (this.stats.putErrors || 0) + 1;
      this.stats.putError = `${err && err.name}: ${err && err.message}`;
    });
    return copy();
  }

  /**
   * A script for importScripts(), which cannot wait: fetched through the
   * cache and handed over as a blob URL. A script the cache does not keep, or
   * one that will not fetch, is its own URL, as before.
   */
  async scriptUrl(url) {
    const href = new URL(String(url), this.base).href;
    if (!this.enabled || !keeps(href, this.base) || typeof URL.createObjectURL !== "function") return href;
    try {
      const response = await this.fetch(href);
      if (!response.ok) return href;
      return URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "text/javascript" }));
    } catch {
      return href;
    }
  }

  /** Delete every other build's cache. */
  async dropOthers() {
    if (!this.enabled) return [];
    return dropCaches(this.caches, this.name);
  }
}

/** Delete this app's BusyTeX caches, but `keep`. */
export async function dropCaches(caches, keep = null) {
  if (!caches) return [];
  const dropped = [];
  for (const key of await caches.keys()) {
    if (key.startsWith(CACHE_PREFIX) && key !== keep) {
      await caches.delete(key);
      dropped.push(key);
    }
  }
  return dropped;
}

// --- the loaders' IndexedDB ----------------------------------------------------

/** The data file a loader's key is about: "metadata/<path>texlive-extra.data" -> its path and name. */
function packOf(key, prefix) {
  const rest = key.slice(prefix.length);
  const chunk = prefix === "package/" ? /\/(\d+)$/.exec(rest) : null;
  const path = chunk ? rest.slice(0, -chunk[0].length) : rest;
  return { path, name: path.split("/").pop(), chunk: chunk ? Number(chunk[1]) : null };
}

/**
 * What to delete from EM_PRELOAD_CACHE. Kept: every data file named in `keep`
 * (by file name), with as many chunks as its metadata counts. Removed: other
 * packs, chunks past the count, and chunks no metadata vouches for.
 *
 * @param {Array<{key: string, value: {chunkCount?: number}}>} metadata
 * @param {string[]} packageKeys
 * @param {string[]} keep data file names, e.g. ["texlive-extra.data", "biber.data"]
 * @returns {{metadata: string[], packages: string[], packs: string[]}}
 */
export function planPrune(metadata, packageKeys, keep) {
  const keepNames = new Set(keep);
  const counts = new Map();
  const out = { metadata: [], packages: [], packs: [] };
  for (const { key, value } of metadata) {
    if (!key.startsWith("metadata/")) continue;
    const { path, name } = packOf(key, "metadata/");
    if (keepNames.has(name)) counts.set(path, Number(value && value.chunkCount) || 0);
    else { out.metadata.push(key); if (!out.packs.includes(name)) out.packs.push(name); }
  }
  for (const key of packageKeys) {
    if (!key.startsWith("package/")) continue;
    const { path, name, chunk } = packOf(key, "package/");
    if (!counts.has(path) || chunk === null || chunk >= counts.get(path)) {
      out.packages.push(key);
      if (!keepNames.has(name) && !out.packs.includes(name)) out.packs.push(name);
    }
  }
  return out;
}

function request(req) {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}

/**
 * Open the loaders' database without ever creating it: a database this made
 * would exist with no stores at version 1, and the loaders, which create
 * their stores only on an upgrade, would then fail every write.
 */
function openExisting(idb) {
  return new Promise((resolve) => {
    const req = idb.open(PRELOAD_DB);
    // An upgrade from nothing is a database that did not exist: aborting the
    // upgrade rolls its creation back, and the open fails into onerror.
    req.onupgradeneeded = () => req.transaction.abort();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

/** Remove what planPrune() names from EM_PRELOAD_CACHE. Never throws; a failure prunes nothing. */
export async function prunePreloadCache({ indexedDB: idb = globalThis.indexedDB, keep }) {
  if (!idb) return { metadata: [], packages: [], packs: [] };
  let db = null;
  try {
    db = await openExisting(idb);
    if (!db || !db.objectStoreNames.contains("METADATA") || !db.objectStoreNames.contains("PACKAGES")) {
      return { metadata: [], packages: [], packs: [] };
    }
    const tx = db.transaction(["METADATA", "PACKAGES"], "readonly");
    const metaStore = tx.objectStore("METADATA");
    const [metaKeys, metaValues, packageKeys] = await Promise.all([
      request(metaStore.getAllKeys()), request(metaStore.getAll()), request(tx.objectStore("PACKAGES").getAllKeys())
    ]);
    const plan = planPrune(metaKeys.map((key, i) => ({ key: String(key), value: metaValues[i] })), packageKeys.map(String), keep);
    if (plan.metadata.length || plan.packages.length) {
      const write = db.transaction(["METADATA", "PACKAGES"], "readwrite");
      for (const key of plan.metadata) write.objectStore("METADATA").delete(key);
      for (const key of plan.packages) write.objectStore("PACKAGES").delete(key);
      await new Promise((resolve, reject) => { write.oncomplete = resolve; write.onerror = () => reject(write.error); write.onabort = () => reject(write.error); });
    }
    return plan;
  } catch {
    return { metadata: [], packages: [], packs: [] };
  } finally {
    db?.close();
  }
}

// --- the page's side ----------------------------------------------------------

/** Ask for storage the browser does not evict. Resolves whether it is persistent now. */
export async function keepStorage(storage = globalThis.navigator?.storage) {
  if (!storage || !storage.persisted) return false;
  try {
    if (await storage.persisted()) return true;
    return storage.persist ? await storage.persist() : false;
  } catch {
    return false;
  }
}

/** What this site keeps, for the settings: bytes used and allowed, persistent or not, BusyTeX's copy. */
export async function storageReport({ storage = globalThis.navigator?.storage, caches = globalThis.caches, indexedDB: idb = globalThis.indexedDB } = {}) {
  const out = { usage: null, quota: null, persisted: null, caches: [], packs: false };
  try {
    if (storage?.estimate) { const e = await storage.estimate(); out.usage = e.usage ?? null; out.quota = e.quota ?? null; }
    if (storage?.persisted) out.persisted = await storage.persisted();
    if (caches) out.caches = (await caches.keys()).filter((k) => k.startsWith(CACHE_PREFIX));
    if (idb?.databases) out.packs = (await idb.databases()).some((d) => d.name === PRELOAD_DB);
  } catch { /* what could be read */ }
  return out;
}

/**
 * Forget BusyTeX's copy: its caches and the loaders' database. A database a
 * running worker holds open is deleted when that worker closes, so the
 * answer says whether it was deleted now or waits for a reload.
 */
export async function clearBusytexCopy({ caches = globalThis.caches, indexedDB: idb = globalThis.indexedDB } = {}) {
  const dropped = await dropCaches(caches);
  let database = "none";
  if (idb) {
    database = await new Promise((resolve) => {
      const req = idb.deleteDatabase(PRELOAD_DB);
      req.onsuccess = () => resolve("deleted");
      req.onerror = () => resolve("failed");
      req.onblocked = () => resolve("after-reload");
    });
  }
  return { caches: dropped, database };
}

const MB = (bytes) => `${Math.round(bytes / 1048576)} MB`;

/**
 * One line for the console: where BusyTeX came from this time and whether it
 * will still be here next time.
 * @param {{ms: number, packBytes: number, assets: {hits: number, misses: number, missBytes: number, name: string|null}|null, persisted: boolean|null, pruned?: string[]}} load
 */
export function describeLoad(load) {
  const seconds = (load.ms / 1000).toFixed(1);
  const fetched = [];
  if (load.packBytes > 0) fetched.push(`${MB(load.packBytes)} of TeX packs`);
  if (load.assets && load.assets.missBytes > 0) fetched.push(`${MB(load.assets.missBytes)} of engine files`);
  const from = fetched.length
    ? `downloaded ${fetched.join(" and ")}, kept in this browser for next time`
    : "from this browser's copy, nothing downloaded";
  const kept = load.persisted === true
    ? "the copy is kept (persistent storage)"
    : load.persisted === false
      ? "the browser may clear the copy when the disk runs low (storage not persistent)"
      : "";
  const pruned = load.pruned && load.pruned.length ? `; removed stale copies of ${load.pruned.join(", ")}` : "";
  return `BusyTeX is ready in ${seconds} s: ${from}${kept ? `; ${kept}` : ""}${pruned}`;
}
