// This browser's copy of the TeX Live packages the tab's engine unpacked.
//
// Without the machine, a file BusyTeX's packs lack comes from its TeX Live
// package's container: fetched from the mirror and unpacked in the page
// (src/tex/xz.js in src/tex/container-worker.js, app/tex.js pageTree()). The
// page kept what it unpacked for the session only, so every new session
// fetched and decoded each package again: Lato, which the resume needs, is
// an 11.8 MB container and about 7 s of decoding, for 48 MB of files that
// had not changed. Here the unpacked files are kept in IndexedDB
// (`rrd-containers`) and a later session reads them back instead.
//
// What keys a copy. A container's name ("lato.tar.xz") carries no version,
// but a mirror is fixed for an image build, and its index (repo.json) names
// every container it serves; so a copy is keyed by the index's digest and
// the container's name (`containerKey()`). A new mirror is a new index and
// a new digest: its packages are unpacked afresh, and copies under an older
// index are dropped the first time one is kept under the new one.
//
// What it holds. Every package together stays under a budget (512 MiB by
// default); keeping one past it drops the least recently used first, and a
// package larger than the whole budget is not kept. The sizes and last-use
// times live in one small record (`META`), so a read does not rewrite the
// files it read. The store is a hint, as the object and format caches are:
// a failing store, or a browser without IndexedDB, is a session that
// unpacks again, never a failed compile.

export const CONTAINER_DB = "rrd-containers";
const STORE = "containers";
const META = "meta";
export const DEFAULT_MAX_BYTES = 512 * 1048576;

/** The key of a package's copy: the mirror index's digest and the container's name. */
export function containerKey(index, file) {
  return `${index}\n${file}`;
}

/** A digest of a mirror's index text, short and stable (SHA-256, hex, 16 digits). */
export async function indexDigest(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class ContainerCache {
  /**
   * @param {{get, put, delete}} store key -> value, as memoryContainerStore() / idbContainerStore()
   * @param {{maxBytes?: number, now?: () => number}} [options]
   */
  constructor(store, { maxBytes = DEFAULT_MAX_BYTES, now = () => Date.now() } = {}) {
    this.store = store;
    this.maxBytes = maxBytes;
    this.now = now;
  }

  async _meta() {
    const meta = await this.store.get(META);
    return meta && typeof meta === "object" && meta.entries ? meta : { entries: {} };
  }

  /** A package's files as kept, name -> bytes, or null. */
  async get(index, file) {
    const key = containerKey(index, file);
    const record = await this.store.get(key);
    if (!record || !Array.isArray(record.files)) return null;
    const meta = await this._meta();
    if (meta.entries[key]) {
      meta.entries[key].usedAt = this.now();
      await this.store.put(META, meta);
    }
    return new Map(record.files);
  }

  /**
   * Keep a package's files. Copies under another index go; then the least
   * recently used until everything fits. A package larger than the budget
   * is not kept. Returns whether it was.
   * @param {string} index
   * @param {string} file
   * @param {Map<string, Uint8Array>} files
   */
  async put(index, file, files) {
    let bytes = 0;
    for (const data of files.values()) bytes += data.byteLength;
    if (bytes > this.maxBytes) return false;
    const key = containerKey(index, file);
    const meta = await this._meta();
    for (const old of Object.keys(meta.entries)) {
      if (!old.startsWith(`${index}\n`)) { await this.store.delete(old); delete meta.entries[old]; }
    }
    meta.entries[key] = { bytes, usedAt: this.now() };
    const order = Object.entries(meta.entries).filter(([k]) => k !== key).sort((a, b) => a[1].usedAt - b[1].usedAt);
    let total = Object.values(meta.entries).reduce((sum, e) => sum + e.bytes, 0);
    for (const [old, entry] of order) {
      if (total <= this.maxBytes) break;
      await this.store.delete(old);
      delete meta.entries[old];
      total -= entry.bytes;
    }
    await this.store.put(key, { files: [...files], bytes });
    await this.store.put(META, meta);
    return true;
  }

  /** What is kept: key -> {bytes, usedAt}. */
  async entries() {
    return (await this._meta()).entries;
  }
}

/** A store in memory, for the suites. */
export function memoryContainerStore() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.get(key) ?? null; },
    async put(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); }
  };
}

/** This browser's store (IndexedDB `rrd-containers`). */
export function idbContainerStore(idb = globalThis.indexedDB) {
  let opened = null;
  const open = () => opened ??= new Promise((resolve, reject) => {
    const req = idb.open(CONTAINER_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (key) => run("readonly", (s) => s.get(key)).then((v) => v ?? null),
    put: (key, value) => run("readwrite", (s) => s.put(value, key)),
    delete: (key) => run("readwrite", (s) => s.delete(key))
  };
}
