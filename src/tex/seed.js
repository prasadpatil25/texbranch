// A new project's first files, handed from the projects page to the editor.
//
// A project made from a template or a .zip cannot be committed by the
// projects page: a fresh branch's first commit has to be its machine's, or
// the branch is born without a manifest (AGENTS.md, "two lanes"). So the
// page leaves the files here, in this browser, under a random id it puts in
// the editor's URL (`seed=`), and the editor writes them onto the new disk
// in place of the one-line starter, the way an upload writes files. They
// then reach the branch with the first sync, like any other edit.
//
// A seed is for one branch and is used once: the editor checks the branch,
// and drops the seed once the files are on the disk. One older than a day
// is not used and is cleared, so an abandoned tab leaves nothing behind for
// long. Nothing here is the project's state; losing a seed loses a project
// that never existed.

import { isTreePath } from "./project.js";

const DB = "rrd-seeds";
const STORE = "seeds";
export const SEED_TTL_MS = 24 * 60 * 60 * 1000;
/** A seed is a project's sources, not its build: refused past this. */
export const SEED_MAX_BYTES = 256 * 1048576;

/** An id nobody guesses, so one tab's seed is not another's. */
function newId() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A store in memory, for the suites. */
export function memorySeedStore() {
  const map = new Map();
  return {
    async get(id) { return map.get(id) ?? null; },
    async put(id, value) { map.set(id, value); },
    async delete(id) { map.delete(id); },
    async keys() { return [...map.keys()]; }
  };
}

/** This browser's store (IndexedDB). Every call opens and closes it: a seed is written and read once. */
export function idbSeedStore(idb = globalThis.indexedDB) {
  function open() {
    return new Promise((resolve, reject) => {
      const req = idb.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function run(mode, fn) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  return {
    get: (id) => run("readonly", (s) => s.get(id)).then((v) => v ?? null),
    put: (id, value) => run("readwrite", (s) => s.put(value, id)),
    delete: (id) => run("readwrite", (s) => s.delete(id)),
    keys: () => run("readonly", (s) => s.getAllKeys())
  };
}

/**
 * Leave a project's first files for the editor.
 * @param {Object} store
 * @param {{branch: string, files: Array<{path: string, bytes: Uint8Array}>, main?: string}} seed
 * @returns {Promise<string>} the id for the editor's URL
 */
export async function putSeed(store, { branch, files, main = null }, { now = Date.now() } = {}) {
  if (!branch) throw new Error("a seed is for one branch");
  if (!files || !files.length) throw new Error("a seed needs files");
  let total = 0;
  for (const f of files) {
    if (!isTreePath(f.path)) throw new Error(`${f.path} cannot be a project file`);
    total += f.bytes.length;
  }
  if (total > SEED_MAX_BYTES) throw new Error(`these files are ${(total / 1048576).toFixed(0)} MB; a new project takes at most ${SEED_MAX_BYTES / 1048576} MB`);
  await clearOld(store, now);
  const id = newId();
  await store.put(id, { branch, main, files: files.map(({ path, bytes }) => ({ path, bytes })), created: now });
  return id;
}

/**
 * The files left for `branch` under `id`, or null when there are none for it
 * (another branch's, too old, or already used).
 */
export async function takeSeed(store, id, branch, { now = Date.now() } = {}) {
  if (!id) return null;
  const seed = await store.get(id);
  if (!seed || seed.branch !== branch) return null;
  if (!(now - seed.created < SEED_TTL_MS)) { await store.delete(id); return null; }
  return { main: seed.main || null, files: seed.files };
}

export function dropSeed(store, id) {
  return store.delete(id);
}

/** Seeds older than a day, gone. */
async function clearOld(store, now) {
  for (const id of await store.keys()) {
    const seed = await store.get(id);
    if (!seed || !(now - seed.created < SEED_TTL_MS)) await store.delete(id);
  }
}
