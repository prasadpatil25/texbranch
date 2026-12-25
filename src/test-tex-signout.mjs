// Tests for what signing out removes from this browser: src/tex/signout.js,
// and the journal's listing the projects page asks about first.
//
// Sign-out took the sign-in and left the rest: the Suggest fix provider's
// key when remembered, and this browser's copies of private projects -- the
// editor's unsent edits, the machines' disk chunks, the preamble formats, a
// new project's first files -- readable from the browser's storage by the
// next person at a shared computer. Each is checked removed here, and what
// is public or a setting is checked kept. The IndexedDB stand-in does what
// the browser does where it matters: an open with no version makes a new
// database at version 1 unless the upgrade is aborted, and a database made
// with no stores would be taken by its owner's open(name, 1) as already
// made, its stores never created.
//
// Run with: node src/test-tex-signout.mjs

import { signOut, emptyDatabase, describeScope, PRIVATE_DATABASES } from "./tex/signout.js";
import { pendingEdits, memoryJournalStore, JOURNAL_MAX_AGE_MS } from "./tex/journal.js";
import { AUTH_KEY } from "./tex/projects.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

class Store {
  constructor(entries = {}) { this.map = new Map(Object.entries(entries)); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
}

/** IndexedDB, as far as emptyDatabase() uses it. `refuse` names databases whose open fails. */
function fakeIndexedDB(initial = {}, { refuse = [] } = {}) {
  const dbs = new Map(Object.entries(initial).map(([name, stores]) =>
    [name, { stores: new Map(Object.entries(stores).map(([s, rows]) => [s, new Map(Object.entries(rows))])) }]));
  const later = (fn) => setTimeout(fn, 0);
  const connection = (db) => ({
    get objectStoreNames() { return { length: db.stores.size, ...[...db.stores.keys()] }; },
    close() {},
    transaction(names) {
      const tx = { objectStore: (n) => ({ clear: () => db.stores.get(n).clear() }) };
      if (!names.length) throw new Error("InvalidAccessError: no stores");
      later(() => tx.oncomplete && tx.oncomplete());
      return tx;
    }
  });
  return {
    dbs,
    open(name, version) {
      check(`${name} is opened at whatever version it has`, version === undefined, String(version));
      const request = {};
      later(() => {
        if (refuse.includes(name)) { request.error = { name: "UnknownError" }; request.onerror({}); return; }
        if (!dbs.has(name)) {
          let aborted = false;
          const made = { stores: new Map() };
          request.result = connection(made);
          request.transaction = { abort() { aborted = true; } };
          request.onupgradeneeded && request.onupgradeneeded({ oldVersion: 0, newVersion: 1 });
          if (aborted) { request.result = undefined; request.error = { name: "AbortError" }; request.onerror({ preventDefault() {} }); return; }
          dbs.set(name, made);
        }
        request.result = connection(dbs.get(name));
        request.onsuccess();
      });
      return request;
    }
  };
}

// ------------------------------------------------------------ the journal's listing

console.log("pendingEdits");
{
  const now = Date.UTC(2026, 11, 3);
  const store = memoryJournalStore();
  const put = (scope, path, at) => store.put({ key: `${scope}\n${path}`, scope, path, id: "x", bytes: new Uint8Array([1]), at });
  await put("https://api.github.com/me/papers#thesis", "main.tex", now - 1000);
  await put("https://api.github.com/me/papers#thesis", "ch/intro.tex", now - 2000);
  await put("https://api.github.com/me/papers#cv", "cv.tex", now - 3000);
  await put("https://api.github.com/me/papers#old", "gone.tex", now - JOURNAL_MAX_AGE_MS - 1);
  const listed = await pendingEdits(store, { now });
  eq("every scope's edits, by scope and path, past their age left out",
     listed.map((e) => `${e.scope.split("#")[1]}:${e.path}`), ["cv:cv.tex", "thesis:ch/intro.tex", "thesis:main.tex"]);
  check("without their bytes", listed.every((e) => !("bytes" in e) && typeof e.at === "number"));
  check("and nothing dropped by listing", store.map.size === 4);
  eq("an empty journal lists nothing", await pendingEdits(memoryJournalStore(), { now }), []);
}

console.log("describeScope");
{
  eq("GitHub's scope", describeScope("https://api.github.com/me/papers#thesis"), { repo: "me/papers", branch: "thesis" });
  eq("GitLab's endpoint has a path of its own", describeScope("https://gitlab.com/api/v4/me/papers#cv"), { repo: "me/papers", branch: "cv" });
  eq("a branch may hold # and /", describeScope("https://codeberg.org/api/v1/me/papers#fix/#12"), { repo: "me/papers", branch: "fix/#12" });
}

// ------------------------------------------------------------ signing out

console.log("emptyDatabase");
{
  const idb = fakeIndexedDB({ "rrd-objects": { bytes: { a: 1, b: 2 }, meta: { a: {}, b: {} } } });
  eq("a database with stores is emptied", await emptyDatabase(idb, "rrd-objects"), true);
  eq("every store of it", [...idb.dbs.get("rrd-objects").stores.values()].map((s) => s.size), [0, 0]);
  eq("one the browser does not have answers false", await emptyDatabase(idb, "rrd-formats"), false);
  check("and is not made: its owner still makes it with its stores", !idb.dbs.has("rrd-formats"));
  const bare = fakeIndexedDB({ "rrd-seeds": {} });
  eq("one with no stores answers false", await emptyDatabase(bare, "rrd-seeds"), false);
  let refused = null;
  try { await emptyDatabase(fakeIndexedDB({}, { refuse: ["rrd-journal"] }), "rrd-journal"); } catch (err) { refused = err; }
  check("an open that fails is an error, not 'nothing there'", refused && refused.name === "UnknownError", JSON.stringify(refused));
}

console.log("signOut");
{
  const local = new Store({
    [AUTH_KEY]: JSON.stringify({ kind: "github", token: "gho_secret", repo: "me/papers" }),
    "rrd.fix.key": "sk-remembered", "rrd.fix": JSON.stringify({ provider: "anthropic", remember: true }),
    "tex.theme": "dark", "tex.engineKind": "wasm"
  });
  const session = new Store({ "rrd.fix.key": "sk-tab" });
  const idb = fakeIndexedDB({
    "rrd-journal": { edits: { k: { path: "main.tex" } } },
    "rrd-objects": { bytes: { c1: 1 }, meta: { c1: {} } },
    "rrd-seeds": { seeds: { s: {} } },
    "rrd-containers": { containers: { lato: {} } },
    "EM_PRELOAD_CACHE": { PACKAGES: { p: {} } }
  });
  const result = await signOut({ local, session, idb });
  check("the sign-in is gone", local.getItem(AUTH_KEY) === null && session.getItem(AUTH_KEY) === null);
  check("the Suggest fix key is gone from both stores", local.getItem("rrd.fix.key") === null && session.getItem("rrd.fix.key") === null);
  check("the provider choice and the page's settings stay",
        local.getItem("rrd.fix") !== null && local.getItem("tex.theme") === "dark" && local.getItem("tex.engineKind") === "wasm");
  eq("the private databases this browser has are emptied", result, { emptied: ["rrd-journal", "rrd-objects", "rrd-seeds"], failed: [] });
  check("their rows are gone", ["rrd-journal", "rrd-objects", "rrd-seeds"].every((n) => [...idb.dbs.get(n).stores.values()].every((s) => s.size === 0)));
  check("TeX Live's containers and BusyTeX's packs stay (public, slow to fetch again)",
        idb.dbs.get("rrd-containers").stores.get("containers").size === 1 && idb.dbs.get("EM_PRELOAD_CACHE").stores.get("PACKAGES").size === 1);
  check("the one it does not have is not made", !idb.dbs.has("rrd-formats"));
  eq("the private databases are the journal, the chunks, the formats, the tab's results, the seeds and an untaken renewal", PRIVATE_DATABASES,
     ["rrd-journal", "rrd-objects", "rrd-formats", "rrd-results", "rrd-seeds", "rrd-renewals"]);

  const partial = fakeIndexedDB({ "rrd-journal": { edits: { k: {} } }, "rrd-objects": { bytes: { c: 1 } } }, { refuse: ["rrd-objects"] });
  const local2 = new Store({ [AUTH_KEY]: "{}" });
  const out = await signOut({ local: local2, session: new Store(), idb: partial });
  eq("a database that fails is named, the rest still emptied", out, { emptied: ["rrd-journal"], failed: ["rrd-objects"] });
  check("and the sign-in is gone anyway", local2.getItem(AUTH_KEY) === null);

  const local3 = new Store({ [AUTH_KEY]: "{}", "rrd.fix.key": "k" });
  eq("without IndexedDB it signs out all the same", await signOut({ local: local3, idb: null }), { emptied: [], failed: [] });
  check("the key too, with no tab store", local3.getItem(AUTH_KEY) === null && local3.getItem("rrd.fix.key") === null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
