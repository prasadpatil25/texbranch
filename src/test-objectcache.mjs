// Tests for the browser's copy of chunk objects (src/core/objectcache.js).
//
// The cache sits under every boot's hydration, so the two things it must
// never do are hand back bytes that are not the object asked for, and turn a
// storage problem into a failed boot. Both are checked here against the
// memory store; what the cache saves a machine -- requests, and whether the
// disk comes out right -- is checked in test-engine.mjs, through Machine.
// The IndexedDB store needs a browser and is exercised by the page.
//
// Run with: node src/test-objectcache.mjs

import { ObjectCache, memoryStore, idbStore, DEFAULT_MAX_BYTES } from "./core/objectcache.js";
import { blobId } from "./core/objectid.js";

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

const enc = new TextEncoder();
const object = async (text) => { const bytes = enc.encode(text); return { bytes, id: await blobId(bytes) }; };

console.log("\nwhat comes back is what was asked for");
{
  const cache = new ObjectCache({ store: memoryStore() });
  const a = await object("chunk a");
  eq("a miss is null", await cache.get(a.id), null);
  await cache.put(a.id, a.bytes);
  eq("a hit is the bytes", new TextDecoder().decode(await cache.get(a.id)), "chunk a");

  // The store hands back something else under the id: damage, a bug, a
  // different build writing the same database. It is not the object.
  cache.store.bytes.set(a.id, enc.encode("something else"));
  eq("bytes that do not hash to their id are refused", await cache.get(a.id), null);
  check("and dropped from the store", !cache.store.bytes.has(a.id) && !cache.store.meta.has(a.id));
  eq("the counts say what happened", [cache.stats.hits, cache.stats.misses, cache.stats.rejected], [1, 1, 1]);
  check("the stored copy is the cache's own, not the caller's buffer",
        await (async () => { const b = await object("mine"); await cache.put(b.id, b.bytes); b.bytes.fill(0); return !!await cache.get(b.id); })());
}

console.log("\nthe least recently used go first");
{
  let clock = 0;
  const cache = new ObjectCache({ store: memoryStore(), maxBytes: 30, now: () => ++clock });
  const items = [];
  for (const name of ["one.....", "two.....", "three...", "four...."]) items.push(await object(name)); // 8 bytes each
  for (const item of items) await cache.put(item.id, item.bytes);   // used 1..4
  await cache.touch([items[0].id]);                                  // one is used again: 5
  await cache.trim();
  eq("over budget, the oldest use is evicted until it fits", [...cache.store.meta.keys()].sort(),
     [items[0].id, items[2].id, items[3].id].sort());
  eq("and counted", cache.stats.evicted, 1);
  await cache.trim();
  eq("a cache within budget is left alone", cache.store.meta.size, 3);
  await cache.touch(["an id nobody stored"]);
  eq("touching what is not there adds nothing", cache.store.meta.size, 3);
  check("the default budget is a gigabyte", DEFAULT_MAX_BYTES === 1024 ** 3);
}

console.log("\na storage problem is never the caller's");
{
  const failing = new ObjectCache({ store: {
    get: async () => { throw new Error("blocked"); }, put: async () => { throw new Error("quota"); },
    touch: async () => { throw new Error("quota"); }, delete: async () => { throw new Error("quota"); },
    entries: async () => { throw new Error("blocked"); }
  } });
  const a = await object("chunk a");
  let threw = false;
  try {
    eq("a failing read is a miss", await failing.get(a.id), null);
    await failing.put(a.id, a.bytes);
    await failing.touch([a.id]);
    await failing.trim();
  } catch { threw = true; }
  check("and nothing throws", !threw);
  eq("each failure is counted", failing.stats.errors, 4);
  eq("without IndexedDB there is no store, and the page runs without a cache", idbStore(), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
