// What signing out removes from this browser.
//
// Sign-out used to take the sign-in alone. The browser kept the rest: the
// "Suggest fix" provider's key when the user had asked it to be remembered
// (src/tex/fixer.js), and this browser's copies of the projects' contents --
// the editor's edits not yet on their branch (`rrd-journal`), the machines'
// disk chunks (`rrd-objects`, a private repository's whole disk), the
// preambles dumped as formats (`rrd-formats`), the tab's last compiles with
// their PDFs (`rrd-results`), and a new project's first
// files (`rrd-seeds`). A renewed sign-in no page has taken yet is there too
// (`rrd-renewals`, src/host/exchange.js). On a shared computer the next person to use the
// browser could read every one of them from its storage. Sign-out now
// clears them. What stays is what anyone may read and what is slow to fetch
// again: TeX Live's containers (`rrd-containers`), BusyTeX's files and packs,
// and the pages' settings.
//
// Only the journal holds something that exists nowhere else, so the page
// lists it first (pendingEdits() in src/tex/journal.js) and asks before
// removing a journal that is not empty.
//
// A database is emptied, not deleted: deleteDatabase waits until every
// other tab's connection closes, an open editor keeps its connections for
// the session, and a deletion left pending holds back every open behind it
// -- a new project's seed would wait for the editor tab to close. Emptying
// a store waits for nobody. A database this browser never made is not made
// here: the open that would create it is aborted, so the page that owns it
// still creates it with its stores.

import { clearAuth } from "./projects.js";
import { forgetFixKey } from "./fixer.js";

/** This browser's copies of project contents, by database. */
export const PRIVATE_DATABASES = ["rrd-journal", "rrd-objects", "rrd-formats", "rrd-results", "rrd-seeds", "rrd-renewals"];

/**
 * Empty every store of one database, if the browser has it. Resolves true
 * when there was one to empty.
 * @param {IDBFactory} idb
 * @param {string} name
 */
export function emptyDatabase(idb, name) {
  return new Promise((resolve, reject) => {
    let request;
    try { request = idb.open(name); } catch (err) { reject(err); return; }
    request.onupgradeneeded = (event) => {
      // Version 0: there was no such database. Aborting the upgrade leaves
      // none, where letting it finish would leave one with no stores, which
      // its owner's open(name, 1) would then take for its own.
      if (event.oldVersion === 0) request.transaction.abort();
    };
    request.onerror = (event) => {
      if (request.error && request.error.name === "AbortError") {
        if (event && event.preventDefault) event.preventDefault();
        resolve(false);
      } else reject(request.error);
    };
    request.onsuccess = () => {
      const db = request.result;
      const stores = Array.from(db.objectStoreNames);
      if (!stores.length) { db.close(); resolve(false); return; }
      const tx = db.transaction(stores, "readwrite");
      for (const store of stores) tx.objectStore(store).clear();
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

/**
 * Sign out: the sign-in and the provider's key from both stores, and every
 * private database emptied. A database that fails is named in `failed`;
 * the rest are still emptied.
 * @param {{session?: Storage, local?: Storage, idb?: IDBFactory|null}} where
 * @returns {Promise<{emptied: string[], failed: string[]}>}
 */
export async function signOut({ session, local, idb = globalThis.indexedDB } = {}) {
  clearAuth({ session, local });
  // null, not undefined: an absent store must not default to the page's own.
  for (const store of [session, local]) {
    try { forgetFixKey({ local: store ?? null, session: null }); } catch { /* an unusable store holds no key we can reach */ }
  }
  const emptied = [], failed = [];
  if (!idb) return { emptied, failed };
  const answers = await Promise.allSettled(PRIVATE_DATABASES.map((name) => emptyDatabase(idb, name)));
  answers.forEach((answer, i) => {
    if (answer.status === "rejected") failed.push(PRIVATE_DATABASES[i]);
    else if (answer.value) emptied.push(PRIVATE_DATABASES[i]);
  });
  return { emptied, failed };
}

/**
 * A journal entry's scope (`<endpoint>/<owner>/<repo>#<branch>`, app/tex.js
 * journalScope()) as the person knows it: the repository and the branch.
 */
export function describeScope(scope) {
  const text = String(scope || "");
  // The first #: no endpoint, owner or repository has one, a branch may.
  const hash = text.indexOf("#");
  const where = hash < 0 ? text : text.slice(0, hash);
  const branch = hash < 0 ? "" : text.slice(hash + 1);
  const parts = where.split("/").filter(Boolean);
  return { repo: parts.slice(-2).join("/"), branch };
}
