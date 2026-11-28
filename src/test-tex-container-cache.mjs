// Tests for this browser's copy of unpacked TeX Live packages
// (src/tex/container-cache.js).
//
// Without the machine, the tab unpacks a package's container for a file its
// engine lacks; a new session used to fetch and decode it again (Lato: 11.8
// MB and about 7 s). The copy must come back whole, never outlive the mirror
// index it was unpacked from, and stay under its budget by dropping what was
// used least recently, without rewriting the files on every read.
//
// Run with: node src/test-tex-container-cache.mjs

import { ContainerCache, memoryContainerStore, containerKey, indexDigest } from "./tex/container-cache.js";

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

const files = (n, size) => new Map(Array.from({ length: n }, (_, i) => [`f${i}.tfm`, new Uint8Array(size).fill(i)]));

console.log("a package kept and read back");
{
  const store = memoryContainerStore();
  const cache = new ContainerCache(store);
  eq("nothing kept: none", await cache.get("idx1", "lato.tar.xz"), null);
  const lato = new Map([["lato.sty", new TextEncoder().encode("\\ProvidesPackage{lato}")], ["Lato-Regular.tfm", new Uint8Array([1, 2, 3])]]);
  check("kept", await cache.put("idx1", "lato.tar.xz", lato));
  const back = await cache.get("idx1", "lato.tar.xz");
  eq("read back whole, names and bytes", [...back].map(([n, d]) => [n, [...d]]), [...lato].map(([n, d]) => [n, [...d]]));
  eq("under another index: none (a new mirror unpacks afresh)", await cache.get("idx2", "lato.tar.xz"), null);
}

console.log("a new index drops the old copies");
{
  const store = memoryContainerStore();
  const cache = new ContainerCache(store);
  await cache.put("old", "lato.tar.xz", files(2, 10));
  await cache.put("old", "fira.tar.xz", files(2, 10));
  await cache.put("new", "lato.tar.xz", files(2, 10));
  eq("only the new index's copy is left", Object.keys(await cache.entries()), [containerKey("new", "lato.tar.xz")]);
  eq("and the old files are gone from the store", [...store.map.keys()].filter((k) => k.startsWith("old\n")), []);
}

console.log("the budget");
{
  let clock = 0;
  const store = memoryContainerStore();
  const cache = new ContainerCache(store, { maxBytes: 300, now: () => ++clock });
  await cache.put("i", "a.tar.xz", files(1, 100));
  await cache.put("i", "b.tar.xz", files(1, 100));
  await cache.get("i", "a.tar.xz");            // a is now the more recently used
  await cache.put("i", "c.tar.xz", files(1, 150));
  eq("past the budget, the least recently used goes", Object.keys(await cache.entries()).sort(),
     [containerKey("i", "a.tar.xz"), containerKey("i", "c.tar.xz")]);
  eq("its files with it", await cache.get("i", "b.tar.xz"), null);
  check("a package larger than the whole budget is not kept", !(await cache.put("i", "huge.tar.xz", files(1, 400))));
  eq("and nothing else went for it", Object.keys(await cache.entries()).length, 2);
}

console.log("a read rewrites only the small record");
{
  const store = memoryContainerStore();
  const puts = [];
  const watched = { ...store, put: async (key, value) => { puts.push(key); return store.put(key, value); } };
  const cache = new ContainerCache(watched);
  await cache.put("i", "lato.tar.xz", files(3, 10));
  puts.length = 0;
  await cache.get("i", "lato.tar.xz");
  eq("only the meta record is written on a read", puts, ["meta"]);
}

console.log("the index's digest");
{
  const a = await indexDigest('{"lato":{"file":"lato.tar.xz"}}');
  check("short hex", /^[0-9a-f]{16}$/.test(a), a);
  eq("stable", await indexDigest('{"lato":{"file":"lato.tar.xz"}}'), a);
  check("another index, another digest", (await indexDigest('{"lato":{"file":"lato2.tar.xz"}}')) !== a);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
