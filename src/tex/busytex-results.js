// What the tab's engine keeps of each document's last good compile.
//
// Two things were lost, one at every click and one at every reload:
//
// - A recompile with nothing changed ran the engine once anyway: 15 s for the
//   ETSII thesis template, to print the PDF already on the screen. The
//   machine answers that from its disk (compile.js upToDate()) and GitHub
//   from the last build (actions.js lastBuildIfCurrent()).
// - The files a pass reads back (.aux, .toc, .bbl) were the page's, in
//   memory, so a session's first compile started from nothing: 45 s for the
//   same document, where the next took 15 s.
//
// So this browser keeps, per project, document and engine, the files a pass
// reads back and, when that compile owed nothing, its PDF, SyncTeX and log
// beside a signature of everything it read (sourcesSignature()). The same
// signature is the same answer, in this session or a later one; any other
// starts from the kept files, as a second compile in one session does.
//
// The signature is by content, SHA-256: a kept answer is shown as current
// without the engine being asked, so a digest that could collide, or a time
// that a sync or a clone moves, is not enough. As with latexmk and the other
// two engines, a document that prints the date is not recompiled for it;
// Clean is (BusytexCompiler.forget()).
//
// These are copies of private projects: signing out empties the database
// (signout.js).

export const RESULTS_DB = "rrd-results";

/**
 * The shape of a record and the way the runs are made: raised when either
 * changes what a compile prints from the same sources, so older answers are
 * not taken for current ones.
 */
export const RESULTS_VERSION = 1;

/** Kept for at most this many documents, and this much altogether. */
export const KEEP_RECORDS = 20;
export const KEEP_BYTES = 128 * 1024 * 1024;
/** An answer (PDF, SyncTeX, logs) larger than this is not kept past the session. */
export const ANSWER_BYTES = 32 * 1024 * 1024;

/** Written this long after a compile: one that recompiles as it is typed in writes once it pauses. */
const WRITE_DELAY_MS = 2000;

const digests = new WeakMap();

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** SHA-256 of bytes, once per array: the page's copies of unchanged files are the same arrays. */
function digestOf(bytes) {
  let pending = digests.get(bytes);
  if (!pending) {
    pending = crypto.subtle.digest("SHA-256", bytes).then(hex);
    digests.set(bytes, pending);
  }
  return pending;
}

/**
 * The digest of what a compile reads: the project's files by path and
 * content but those `leave` names, and `context`, whatever else decides the
 * output (the engine, its release, the TeX tree). Null where the browser has
 * no SubtleCrypto (a page not served securely): nothing is then kept.
 *
 * @param {Map<string, Uint8Array>} project
 * @param {Object} context
 * @param {(path: string) => boolean} [leave]
 * @returns {Promise<string|null>}
 */
export async function sourcesSignature(project, context, leave = () => false) {
  if (!globalThis.crypto || !crypto.subtle) return null;
  const paths = [...project.keys()].filter((path) => !leave(path)).sort();
  const files = await Promise.all(paths.map(async (path) => [path, await digestOf(project.get(path))]));
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([context, files]))));
}

/** Bytes alone in their buffer: a store clones the whole buffer behind a view. */
const alone = (bytes) => bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
const alones = (map) => new Map([...map].map(([path, bytes]) => [path, alone(bytes)]));
const weigh = (map) => [...map.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);

/** The keys to drop: the oldest, until what is left is within both limits. */
export function overLimits(sizes, { records = KEEP_RECORDS, bytes = KEEP_BYTES } = {}) {
  const newest = [...sizes].sort((a, b) => b.savedAt - a.savedAt);
  const drop = [];
  let total = 0, count = 0;
  for (const { key, bytes: size } of newest) {
    if (count < records && total + size <= bytes) { count++; total += size; }
    else drop.push(key);
  }
  return drop;
}

/**
 * The records, over a store of `get`, `put` and `delete`. Every failure is a
 * compile that starts from scratch, never one that fails.
 *
 * A record: `release`, the engine's build; `files`, what a pass reads back; `project`, the project's copies
 * of those names as the compile saw them; `signature` and `answer`, both
 * null when the compile owed something.
 */
export class KeptResults {
  constructor(store, { delayMs = WRITE_DELAY_MS, now = Date.now } = {}) {
    this.store = store;
    this.delayMs = delayMs;
    this.now = now;
    this._waiting = new Map();
    this._timer = null;
    // Writes and removals in the order they were asked for.
    this._tail = Promise.resolve();
  }

  async get(key) {
    if (this._waiting.has(key)) return this._waiting.get(key);
    await this._tail;
    const record = await this.store.get(key).catch(() => null);
    return record && record.files instanceof Map && record.project instanceof Map ? record : null;
  }

  /** Keep a record, once compiles pause. */
  put(key, { files, project, release = null, signature = null, answer = null }) {
    const heavy = answer && answer.pdf.byteLength + (answer.synctex ? answer.synctex.byteLength : 0) +
      answer.logText.length + answer.rawLog.length;
    const keepAnswer = !!(signature && answer && heavy <= ANSWER_BYTES);
    this._waiting.set(key, {
      key, release, savedAt: this.now(), bytes: weigh(files) + weigh(project) + (keepAnswer ? heavy : 0),
      files: alones(files), project: alones(project),
      signature: keepAnswer ? signature : null,
      answer: keepAnswer
        ? { ...answer, pdf: alone(answer.pdf), synctex: answer.synctex ? alone(answer.synctex) : null }
        : null
    });
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), this.delayMs);
    // Node: a write still owed does not hold a finished suite open.
    this._timer.unref?.();
  }

  delete(key) {
    this._waiting.delete(key);
    return this._then(() => this.store.delete(key));
  }

  /** Write what is waiting now: the page is being hidden or left. */
  flush() {
    clearTimeout(this._timer);
    const records = [...this._waiting.values()];
    this._waiting.clear();
    for (const record of records) this._then(() => this.store.put(record));
    return this._tail;
  }

  _then(step) {
    this._tail = this._tail.then(step).catch(() => {});
    return this._tail;
  }
}

/** A store in memory, for the suites. */
export function memoryResultStore(limits) {
  const map = new Map();
  return {
    map,
    async get(key) { return map.get(key) ?? null; },
    async put(record) {
      map.set(record.key, record);
      for (const key of overLimits(map.values(), limits)) map.delete(key);
    },
    async delete(key) { map.delete(key); }
  };
}

/**
 * This browser's store (IndexedDB `rrd-results`); null where there is none.
 * The sizes are a store of their own, so making room reads no PDF, and both
 * are written in one transaction, so two tabs cannot leave a record that no
 * size names.
 */
export function idbResultStore(idb = globalThis.indexedDB, limits) {
  if (!idb) return null;
  let opened = null;
  const open = () => (opened ??= new Promise((resolve, reject) => {
    const request = idb.open(RESULTS_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("results", { keyPath: "key" });
      request.result.createObjectStore("sizes", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  }));
  const run = async (mode, step) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["results", "sizes"], mode);
      const request = step(tx.objectStore("results"), tx.objectStore("sizes"));
      tx.oncomplete = () => resolve(request ? request.result : undefined);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: (key) => run("readonly", (results) => results.get(key)).then((record) => record ?? null),
    put: (record) => run("readwrite", (results, sizes) => {
      results.put(record);
      sizes.put({ key: record.key, bytes: record.bytes, savedAt: record.savedAt });
      const all = sizes.getAll();
      all.onsuccess = () => {
        for (const key of overLimits(all.result, limits)) { results.delete(key); sizes.delete(key); }
      };
    }),
    delete: (key) => run("readwrite", (results, sizes) => { results.delete(key); sizes.delete(key); })
  };
}
