// The browser's own copy of a machine's chunk objects, so a boot does not
// download what this browser already holds.
//
// A boot hydrates every chunk the manifest names, one host request each, and
// every request skips the HTTP cache (bypassCache: a ref read must never be
// stale, and reads share the one setting). So a branch rebooted in the same
// browser an hour later downloaded its whole live set again, and spent a
// request of the hour's rate limit per chunk doing it. An object's id is the
// git hash of its bytes, so a copy kept under that id can never go stale:
// what changed on the branch has a new id, and is fetched. The cache holds
// only what was fetched or uploaded here -- hydration fills it, a sync adds
// what it committed -- so the next boot of a branch this browser last synced
// fetches nothing at all.
//
// Every hit is checked: the bytes are hashed again and must give back the id
// they were stored under, or the entry is dropped and the host asked instead.
// That holds whether or not the manifest carries digests, so a damaged
// store can cost a request but never a wrong chunk on the disk. The objects
// are the stored bytes -- ciphertext on an encrypted machine -- so nothing is
// kept here in a form the branch does not already hold it in. It is still a
// copy of the repository's contents in this browser's storage, which outlives
// the tab; the page offers no lane to read it, and clearing site data clears it.
//
// A hint, never a dependency: a store that fails, a quota that refuses, a
// browser without IndexedDB -- each just means the host is asked, as before.
// Least-recently-used entries are evicted down to a byte budget after a
// hydration and after a sync, never in the middle of one.

import { blobId } from "./objectid.js";

/** The budget when the caller names none: what a few machines' live sets come to. */
export const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

export class ObjectCache {
  /**
   * @param {Object} options
   * @param {Object} options.store memoryStore() or idbStore()
   * @param {number} [options.maxBytes]
   * @param {() => number} [options.now] for the tests
   */
  constructor({ store, maxBytes = DEFAULT_MAX_BYTES, now = () => Date.now() }) {
    this.store = store;
    this.maxBytes = maxBytes;
    this.now = now;
    this.stats = { hits: 0, misses: 0, rejected: 0, puts: 0, evicted: 0, errors: 0 };
  }

  /** The object's bytes if this browser holds them intact, else null. */
  async get(id) {
    let bytes = null;
    try {
      bytes = await this.store.get(id);
    } catch {
      this.stats.errors++;
    }
    if (!bytes) { this.stats.misses++; return null; }
    if (await blobId(bytes) !== id) {
      this.stats.rejected++;
      try { await this.store.delete([id]); } catch { this.stats.errors++; }
      return null;
    }
    this.stats.hits++;
    return bytes;
  }

  /** Keep an object's bytes under its id. The caller has the id from hashing them. */
  async put(id, bytes) {
    try {
      await this.store.put(id, bytes, this.now());
      this.stats.puts++;
    } catch {
      this.stats.errors++;
    }
  }

  /** Mark objects used now, so eviction takes others first. */
  async touch(ids) {
    if (!ids.length) return;
    try { await this.store.touch(ids, this.now()); } catch { this.stats.errors++; }
  }

  /** Evict least-recently-used entries until the cache fits its budget. */
  async trim() {
    try {
      const entries = await this.store.entries();
      let total = entries.reduce((sum, e) => sum + e.size, 0);
      if (total <= this.maxBytes) return;
      const victims = [];
      for (const entry of entries.sort((a, b) => a.used - b.used)) {
        if (total <= this.maxBytes) break;
        victims.push(entry.id);
        total -= entry.size;
      }
      await this.store.delete(victims);
      this.stats.evicted += victims.length;
    } catch {
      this.stats.errors++;
    }
  }
}

/** A store in memory: the suites' store, and the shape idbStore() keeps. */
export function memoryStore() {
  const bytes = new Map();
  const meta = new Map();
  return {
    bytes, meta,
    async get(id) { return bytes.get(id) || null; },
    async put(id, value, used) {
      bytes.set(id, new Uint8Array(value));
      meta.set(id, { id, size: value.length, used });
    },
    async touch(ids, used) { for (const id of ids) if (meta.has(id)) meta.get(id).used = used; },
    async delete(ids) { for (const id of ids) { bytes.delete(id); meta.delete(id); } },
    async entries() { return [...meta.values()].map((e) => ({ ...e })); }
  };
}

/**
 * A store in IndexedDB. Bytes and bookkeeping are kept apart, so trimming
 * reads a few small records per object rather than every object's bytes.
 *
 * @param {string} [name] the database
 * @returns {Object|null} null where the platform has no IndexedDB
 */
export function idbStore(name = "rrd-objects") {
  if (typeof indexedDB === "undefined") return null;
  let opened = null;
  const db = () => (opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("bytes");
      request.result.createObjectStore("meta", { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  }));
  const done = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  const result = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return {
    async get(id) {
      const value = await result((await db()).transaction("bytes").objectStore("bytes").get(id));
      return value ? new Uint8Array(value) : null;
    },
    async put(id, value, used) {
      const tx = (await db()).transaction(["bytes", "meta"], "readwrite");
      tx.objectStore("bytes").put(value, id);
      tx.objectStore("meta").put({ id, size: value.length, used });
      await done(tx);
    },
    async touch(ids, used) {
      const tx = (await db()).transaction("meta", "readwrite");
      const meta = tx.objectStore("meta");
      for (const id of ids) {
        const request = meta.get(id);
        request.onsuccess = () => { if (request.result) meta.put({ ...request.result, used }); };
      }
      await done(tx);
    },
    async delete(ids) {
      const tx = (await db()).transaction(["bytes", "meta"], "readwrite");
      for (const id of ids) { tx.objectStore("bytes").delete(id); tx.objectStore("meta").delete(id); }
      await done(tx);
    },
    async entries() {
      return result((await db()).transaction("meta").objectStore("meta").getAll());
    }
  };
}
