// A browser copy of edits the branch does not have yet.
//
// An edit reaches the guest's disk two seconds after the typing stops, and
// the branch fifteen seconds later (the project lane) or after two idle
// minutes (the machine lane). The disk is the emulator's memory: until one of
// those lands, the edit lives in this tab and nowhere else. The page asks
// before it is closed or reloaded with work owed ("Leave site?"), which covers
// a deliberate close; a crash, a killed tab or a laptop lid closing in that
// window took the edit with it. From a comparison with TeXlyre, which keeps
// its project in IndexedDB: this keeps only what is owed.
//
// What it is, and is not:
//
// - Each editor save records the file's bytes under the branch's scope
//   (endpoint, repository, branch) and its path. A project commit that lands
//   settles every entry whose bytes it carried (the blob ids agree); a newer
//   save of the same path replaces the entry, so an edit made while a commit
//   is out stays recorded after it lands.
// - At boot, after the pull, the entries are compared with what the disk now
//   holds. An entry the disk already has (a machine sync carried it, or the
//   project lane did and the pull wrote it back) is dropped. What is left are
//   edits this browser made that neither the disk nor the branch has, and
//   they are offered -- never applied by themselves: the branch may have
//   moved since (a web edit), and choosing between the two is the user's.
// - It is never read as the branch's state. It touches neither git lane, so
//   the two-lanes invariant (AGENTS.md) is not in play: a restored entry is
//   written to the disk and marked dirty like an edit, and syncs like one.
//
// Operations run one at a time, in the order asked: a record and a settle
// racing through IndexedDB could otherwise drop the newer bytes.

import { blobId } from "../core/objectid.js";

/** Entries older than this are dropped when the journal is next read. */
export const JOURNAL_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export class EditJournal {
  /**
   * @param {{getAll(): Promise<object[]>, put(entry: object): Promise<void>, delete(key: string): Promise<void>}} store
   * @param {{now?: () => number}} [options]
   */
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this._chain = Promise.resolve();
  }

  static key(scope, path) { return `${scope}\n${path}`; }

  _queue(fn) {
    const next = this._chain.then(fn);
    // A failing store must not wedge the queue for the operations after it.
    this._chain = next.catch(() => {});
    return next;
  }

  /** The bytes a save just wrote (or failed to write) for `path`. */
  record(scope, path, bytes) {
    const copy = new Uint8Array(bytes);
    const at = this.now();
    return this._queue(async () => {
      const id = await blobId(copy);
      await this.store.put({ key: EditJournal.key(scope, path), scope, path, id, bytes: copy, at });
    });
  }

  /** A path deleted or renamed away: its entry would bring it back. */
  drop(scope, path) {
    return this._queue(() => this.store.delete(EditJournal.key(scope, path)));
  }

  /**
   * After a project commit landed: drop every entry of the scope whose bytes
   * the commit's index names (`index`: path -> blob id).
   */
  settle(scope, index) {
    return this._queue(async () => {
      for (const entry of await this._entries(scope)) {
        if (index.get(entry.path) === entry.id) await this.store.delete(entry.key);
      }
    });
  }

  /** Every entry of a scope, oldest dropped on the way. */
  entries(scope) {
    return this._queue(() => this._entries(scope));
  }

  /**
   * The entries a boot should offer: those whose bytes the disk does not
   * hold. `diskBytes` maps each entry's path to the disk's bytes, or has no
   * value for a file the disk lacks. Entries the disk already holds are
   * dropped here.
   */
  recover(scope, diskBytes) {
    return this._queue(async () => {
      const offered = [];
      for (const entry of await this._entries(scope)) {
        const disk = diskBytes.get(entry.path);
        if (disk && await blobId(disk) === entry.id) await this.store.delete(entry.key);
        else offered.push(entry);
      }
      return offered.sort((a, b) => a.path.localeCompare(b.path));
    });
  }

  async _entries(scope) {
    const all = await this.store.getAll();
    const fresh = [];
    for (const entry of all) {
      if (this.now() - (entry.at || 0) > JOURNAL_MAX_AGE_MS) { await this.store.delete(entry.key); continue; }
      if (entry.scope === scope) fresh.push({ ...entry, bytes: new Uint8Array(entry.bytes) });
    }
    return fresh;
  }
}

/**
 * Every scope's entries still within their age, without their bytes, for
 * the projects page's sign-out (src/tex/signout.js): it asks before
 * removing edits that exist nowhere else. Reads only; drops nothing.
 * @returns {Promise<{scope: string, path: string, at: number}[]>}
 */
export async function pendingEdits(store, { now = Date.now() } = {}) {
  const all = await store.getAll();
  return all.filter((entry) => now - (entry.at || 0) <= JOURNAL_MAX_AGE_MS)
    .map(({ scope, path, at }) => ({ scope, path, at }))
    .sort((a, b) => a.scope.localeCompare(b.scope) || a.path.localeCompare(b.path));
}

/** An in-memory store, for the suites and for a browser without IndexedDB. */
export function memoryJournalStore() {
  const map = new Map();
  return {
    map,
    async getAll() { return [...map.values()].map((entry) => ({ ...entry })); },
    async put(entry) { map.set(entry.key, { ...entry, bytes: new Uint8Array(entry.bytes) }); },
    async delete(key) { map.delete(key); }
  };
}

/** The browser's store: IndexedDB `rrd-journal`. Null where there is none. */
export function idbJournalStore(name = "rrd-journal") {
  if (typeof indexedDB === "undefined") return null;
  let opened = null;
  const db = () => (opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("edits", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  }));
  const done = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  return {
    async getAll() {
      const request = (await db()).transaction("edits").objectStore("edits").getAll();
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },
    async put(entry) {
      const tx = (await db()).transaction("edits", "readwrite");
      tx.objectStore("edits").put(entry);
      await done(tx);
    },
    async delete(key) {
      const tx = (await db()).transaction("edits", "readwrite");
      tx.objectStore("edits").delete(key);
      await done(tx);
    }
  };
}
