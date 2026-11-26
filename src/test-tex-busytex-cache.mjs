// Tests for src/tex/busytex-cache.js: BusyTeX's copy in this browser.
//
// The bug this exists for: every session downloaded the engine again,
// because its files were left to the HTTP cache, which a nearly full disk
// shrinks to nothing, and the site's storage was not persistent. The checks
// are what makes the copy hold: a file kept once is answered from Cache
// Storage with no request; a new build (another SHA-256 in SOURCE.txt) is a
// new cache and the old one goes; the 341 MB packs are never kept a second
// time beside their loaders' IndexedDB copy; a refused write costs the next
// session, never this one; and the IndexedDB clean-up removes exactly the
// stale packs and orphaned chunks, never a pack the page loads.
//
// Run with: node src/test-tex-busytex-cache.mjs

import {
  CACHE_PREFIX, cacheNameFor, keeps, AssetCache, dropCaches, planPrune,
  prunePreloadCache, keepStorage, storageReport, clearBusytexCopy, describeLoad
} from "./tex/busytex-cache.js";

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
const tick = () => new Promise((r) => setTimeout(r, 10));

const SHA = "4f63731fe4ec9238d877846074ab424350add6f6e956944def389e6752d2c78b";
const SOURCE = `BusyTeX assets-v1.4.1\nhttps://example/busytex-assets.tar.gz\nSHA-256 ${SHA}\nData packs: TeX Live 2026.\n`;
const BASE = "http://app.test/spikes/tex/image/busytex/";

/** Cache Storage in memory; `failPut` refuses writes as a full quota does. */
class FakeCaches {
  constructor() { this.stores = new Map(); this.failPut = false; }
  async open(name) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    const store = this.stores.get(name);
    const owner = this;
    return {
      async match(url) { const r = store.get(url); return r ? r.clone() : undefined; },
      async put(url, response) {
        if (owner.failPut) throw new Error("QuotaExceededError");
        store.set(url, new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers }));
      }
    };
  }
  async keys() { return [...this.stores.keys()]; }
  async delete(name) { return this.stores.delete(name); }
}

/** A network: each file a body of its size, every request counted. */
function network(files, { source = SOURCE } = {}) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url: url.replace(BASE, ""), cache: init.cache || null });
    if (url === BASE + "SOURCE.txt") return source === null ? new Response("", { status: 404 }) : new Response(source);
    const name = url.replace(BASE, "");
    if (!(name in files)) return new Response("missing", { status: 404 });
    const body = new Uint8Array(files[name]).fill(7);
    return new Response(body, { status: 200, headers: { "content-length": String(body.length), "content-type": name.endsWith(".wasm") ? "application/wasm" : "text/javascript" } });
  };
  return { fetch, calls };
}

console.log("names and what is kept");
{
  eq("the build's name is its SHA-256's first 16 digits", cacheNameFor(SOURCE), CACHE_PREFIX + SHA.slice(0, 16));
  eq("no SHA-256, no name", cacheNameFor("BusyTeX something"), null);
  check("an engine file is kept", keeps(BASE + "busytex.wasm", BASE) && keeps(BASE + "texlive-extra.js", BASE));
  check("a .data pack is not: its loader keeps it in IndexedDB", !keeps(BASE + "texlive-extra.data", BASE) && !keeps(BASE + "biber.data?x=1", BASE));
  check("SOURCE.txt is not: it names the cache", !keeps(BASE + "SOURCE.txt", BASE));
  check("a file outside the folder is not", !keeps("http://app.test/src/tex/busytex.js", BASE));
}

console.log("AssetCache");
{
  const caches = new FakeCaches();
  const net = network({ "busytex.wasm": 3000, "texlive-extra.js": 500, "texlive-extra.data": 9000 });
  const cache = await AssetCache.open({ base: BASE, caches, fetch: net.fetch });
  check("open reads SOURCE.txt, revalidated", cache.enabled && net.calls[0].url === "SOURCE.txt" && net.calls[0].cache === "no-cache");
  let r = await cache.fetch(BASE + "busytex.wasm");
  eq("the first session downloads the engine", [r.status, (await r.arrayBuffer()).byteLength], [200, 3000]);
  await tick();
  net.calls.length = 0;
  r = await cache.fetch(BASE + "busytex.wasm");
  eq("the next asks the network nothing", net.calls.length, 0);
  eq("and has the same bytes and type", [(await r.arrayBuffer()).byteLength, r.headers.get("content-type")], [3000, "application/wasm"]);
  eq("counts", { hits: cache.stats.hits, misses: cache.stats.misses, hitBytes: cache.stats.hitBytes, missBytes: cache.stats.missBytes },
     { hits: 1, misses: 1, hitBytes: 3000, missBytes: 3000 });
  await cache.fetch(BASE + "texlive-extra.data");
  await cache.fetch(BASE + "texlive-extra.data");
  eq("a .data pack goes to the network each time, never into this cache", net.calls.filter((c) => c.url === "texlive-extra.data").length, 2);
  check("and is not stored", ![...caches.stores.get(cache.name).keys()].some((k) => k.endsWith(".data")));
  const missing = await cache.fetch(BASE + "nope.js");
  await tick();
  check("a 404 is passed on and not kept", missing.status === 404 && !caches.stores.get(cache.name).has(BASE + "nope.js"));
  net.calls.length = 0;
  await cache.fetch(BASE + "busytex.wasm", { method: "HEAD" });
  eq("a request that is not a GET is the network's", net.calls.length, 1);
  await cache.fetch("busytex.wasm");
  eq("a relative URL is the folder's", cache.stats.hits, 2);

  const url = await cache.scriptUrl(BASE + "texlive-extra.js");
  check("a script for importScripts() is a blob URL", url.startsWith("blob:"), url);
  await tick();
  net.calls.length = 0;
  const again = await cache.scriptUrl(BASE + "texlive-extra.js");
  check("and the next session's comes from the cache", again.startsWith("blob:") && net.calls.length === 0);
  eq("a .data's 'script URL' is itself", await cache.scriptUrl(BASE + "x.data"), BASE + "x.data");
  eq("one that will not fetch is itself", await cache.scriptUrl(BASE + "missing.js"), BASE + "missing.js");

  // Two asks for one file at once: one download, both answered.
  const twice = network({ "texlive-extra.js": 700 });
  const shared = await AssetCache.open({ base: BASE, caches: new FakeCaches(), fetch: twice.fetch });
  twice.calls.length = 0;
  const [a, b] = await Promise.all([shared.fetch(BASE + "texlive-extra.js"), shared.fetch(BASE + "texlive-extra.js")]);
  eq("two asks at once are one download", twice.calls.length, 1);
  eq("and both get the bytes", [(await a.arrayBuffer()).byteLength, (await b.arrayBuffer()).byteLength], [700, 700]);
  eq("counted once", shared.stats.misses, 1);

  // A new build: another SHA-256, another cache, the old one dropped.
  caches.stores.set("unrelated", new Map());
  const newer = await AssetCache.open({ base: BASE, caches, fetch: network({ "busytex.wasm": 10 }, { source: SOURCE.replace(SHA, "a".repeat(64)) }).fetch });
  check("a new build is a new cache", newer.name !== cache.name);
  eq("dropOthers removes the old build's and leaves the rest", await newer.dropOthers(), [cache.name]);
  check("the unrelated cache stays", caches.stores.has("unrelated"));
}

console.log("when the copy cannot be kept");
{
  const caches = new FakeCaches();
  caches.failPut = true;
  const net = network({ "busytex.wasm": 100 });
  const cache = await AssetCache.open({ base: BASE, caches, fetch: net.fetch });
  const r = await cache.fetch(BASE + "busytex.wasm");
  eq("a refused write (quota) still answers this session", [r.status, (await r.arrayBuffer()).byteLength], [200, 100]);
  await tick();
  eq("and is counted for the page", [cache.stats.putErrors, cache.stats.putError], [1, "Error: QuotaExceededError"]);
  const none = await AssetCache.open({ base: BASE, caches: null, fetch: net.fetch });
  check("no Cache Storage: a plain fetch", !none.enabled && (await none.fetch(BASE + "busytex.wasm")).status === 200);
  const unnamed = await AssetCache.open({ base: BASE, caches: new FakeCaches(), fetch: network({}, { source: null }).fetch });
  check("no SOURCE.txt: no cache, since nothing would tell a new build from an old", !unnamed.enabled);
  eq("dropCaches with no Cache Storage", await dropCaches(null), []);
}

console.log("planPrune");
{
  const P = "%2Fsrc%2Ftex%2Fbuild/wasm/";
  const metadata = [
    { key: `metadata/${P}texlive-extra.data`, value: { uuid: "u", chunkCount: 6 } },
    { key: `metadata/${P}texlive-basic.data`, value: { uuid: "u", chunkCount: 2 } },
    { key: `metadata/${P}biber.data`, value: { uuid: "b", chunkCount: 1 } }
  ];
  const packages = [
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `package/${P}texlive-extra.data/${i}`),
    `package/${P}texlive-basic.data/0`, `package/${P}texlive-basic.data/1`,
    `package/${P}texlive-recommended.data/0`, `package/${P}texlive-recommended.data/1`,
    `package/${P}biber.data/0`
  ];
  const plan = planPrune(metadata, packages, ["texlive-extra.data", "biber.data"]);
  eq("a pack no longer loaded: its metadata", plan.metadata, [`metadata/${P}texlive-basic.data`]);
  eq("its chunks, an older build's chunks past the count, and chunks no metadata vouches for", plan.packages, [
    `package/${P}texlive-extra.data/6`, `package/${P}texlive-extra.data/7`,
    `package/${P}texlive-basic.data/0`, `package/${P}texlive-basic.data/1`,
    `package/${P}texlive-recommended.data/0`, `package/${P}texlive-recommended.data/1`
  ]);
  eq("named for the console", plan.packs, ["texlive-basic.data", "texlive-recommended.data"]);
  const kept = planPrune(metadata.slice(0, 1), packages.slice(0, 6), ["texlive-extra.data"]);
  eq("a cache that is right is left alone", [kept.metadata, kept.packages, kept.packs], [[], [], []]);
  // A write refused for quota leaves chunks and no metadata.
  const orphan = planPrune([], [`package/${P}texlive-extra.data/0`], ["texlive-extra.data"]);
  eq("chunks a refused write left are removed, even of a kept pack", orphan.packages, [`package/${P}texlive-extra.data/0`]);
  eq("but the kept pack is not called stale", orphan.packs, []);
  eq("no IndexedDB, nothing pruned", await prunePreloadCache({ indexedDB: null, keep: [] }), { metadata: [], packages: [], packs: [] });
}

console.log("the page's side");
{
  let asked = 0;
  eq("persistent already: not asked again", await keepStorage({ persisted: async () => true, persist: async () => { asked++; return true; } }), true);
  eq("not yet: asked", [await keepStorage({ persisted: async () => false, persist: async () => { asked++; return true; } }), asked], [true, 1]);
  eq("refused", await keepStorage({ persisted: async () => false, persist: async () => false }), false);
  eq("no storage API", await keepStorage(undefined), false);
  eq("an API that throws", await keepStorage({ persisted: async () => { throw new Error("x"); } }), false);

  const caches = new FakeCaches();
  await caches.open(CACHE_PREFIX + "1");
  await caches.open("other");
  const idb = {
    databases: async () => [{ name: "EM_PRELOAD_CACHE" }, { name: "rrd-objects" }],
    deleteDatabase(name) { const req = {}; setTimeout(() => (name === "EM_PRELOAD_CACHE" ? req.onblocked() : req.onsuccess())); return req; }
  };
  const report = await storageReport({ storage: { estimate: async () => ({ usage: 400 * 1048576, quota: 10 * 1073741824 }), persisted: async () => false }, caches, indexedDB: idb });
  eq("the report", report, { usage: 400 * 1048576, quota: 10 * 1073741824, persisted: false, caches: [CACHE_PREFIX + "1"], packs: true });
  const cleared = await clearBusytexCopy({ caches, indexedDB: idb });
  eq("clear: its caches, and the packs' database once the worker lets go", cleared, { caches: [CACHE_PREFIX + "1"], database: "after-reload" });
  check("another cache stays", caches.stores.has("other"));
}

console.log("describeLoad");
{
  const first = describeLoad({ ms: 17446, packBytes: 341568560, assets: { hits: 0, misses: 3, missBytes: 41 * 1048576 }, persisted: true });
  eq("a first session", first, "BusyTeX is ready in 17.4 s: downloaded 326 MB of TeX packs and 41 MB of engine files, kept in this browser for next time; the copy is kept (persistent storage)");
  const next = describeLoad({ ms: 2297, packBytes: 0, assets: { hits: 3, misses: 0, missBytes: 0 }, persisted: false, pruned: ["texlive-basic.data"] });
  eq("a later one, storage not persistent, a stale pack removed", next,
     "BusyTeX is ready in 2.3 s: from this browser's copy, nothing downloaded; the browser may clear the copy when the disk runs low (storage not persistent); removed stale copies of texlive-basic.data");
  check("no em dash in what the console says", !/—/.test(first + next));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
