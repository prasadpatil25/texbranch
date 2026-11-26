// Tests for reading the parts of a streamed image ahead of the guest.
//
// The prefetch reads through the buffer's own get(), into v86's read cache,
// which also holds every block hydration and the guest have written. The one
// thing it must never do is replace such a block with the image's original
// bytes. The buffer here mirrors libv86's streamed buffer (vendor/v86/libv86.js,
// `za`): a read that misses fetches the range and passes it through
// handle_read -- 256-byte blocks, a block already cached wins -- before
// answering; a read that hits answers from the cache.
//
// Run with: node src/test-prefetch.mjs

import { prefetchRanges, prefetch } from "./device/prefetch.js";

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

/**
 * v86's streamed buffer over an image whose every byte is its offset's low
 * byte. `fetches` records each range that went to the network.
 */
function streamedBuffer() {
  const block_cache = new Map();
  const fetches = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const buffer = {
    block_cache, fetches,
    get maxInFlight() { return maxInFlight; },
    get_from_cache(offset, length) {
      for (let i = 0; i < length / 256; i++) if (!block_cache.get(offset / 256 + i)) return undefined;
      const out = new Uint8Array(length);
      for (let i = 0; i < length / 256; i++) out.set(block_cache.get(offset / 256 + i), 256 * i);
      return out;
    },
    handle_read(offset, length, bytes) {
      for (let i = 0; i < length / 256; i++) {
        const cached = block_cache.get(offset / 256 + i);
        if (cached) bytes.set(cached, 256 * i);
        else block_cache.set(offset / 256 + i, bytes.slice(256 * i, 256 * (i + 1)));
      }
    },
    set(offset, data) {
      for (let i = 0; i < data.length / 256; i++) block_cache.set(offset / 256 + i, data.slice(256 * i, 256 * (i + 1)));
    },
    get(offset, length, callback) {
      const hit = buffer.get_from_cache(offset, length);
      if (hit) return callback(hit);
      fetches.push([offset, length]);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      setTimeout(() => {
        inFlight--;
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = (offset + i) & 0xff;
        buffer.handle_read(offset, length, bytes);
        callback(bytes);
      }, 1);
    }
  };
  return buffer;
}

// ----------------------------------------------------------------- ranges

console.log("\nturning chunks into ranges");
{
  eq("adjacent chunks become one range, gaps start another",
     prefetchRanges([3, 1, 2, 7], 1024),
     [{ offset: 1024, length: 3072 }, { offset: 7168, length: 1024 }]);
  eq("duplicates are fetched once", prefetchRanges([5, 5, 5], 1024), [{ offset: 5120, length: 1024 }]);
  eq("a range stops growing at maxBytes",
     prefetchRanges([0, 1, 2, 3], 1024, { maxBytes: 2048 }),
     [{ offset: 0, length: 2048 }, { offset: 2048, length: 2048 }]);
  eq("the last chunk is clipped to the image, and chunks past it dropped",
     prefetchRanges([2, 3, 9], 1024, { size: 2560 }), [{ offset: 2048, length: 512 }]);
  eq("nonsense in the list is ignored", prefetchRanges([-1, 1.5, "2", 0], 1024), [{ offset: 0, length: 1024 }]);
  eq("no chunk size, no ranges", prefetchRanges([1, 2], 0), []);
}

// ------------------------------------------------------------------ reading

console.log("\nreading into the cache");
{
  const buffer = streamedBuffer();
  const outcome = await prefetch(buffer, prefetchRanges([0, 1, 4], 1024), { concurrency: 2 });
  eq("each range is one read through the buffer", buffer.fetches, [[0, 2048], [4096, 1024]]);
  eq("and is reported", outcome, { fetched: 2, bytes: 3072 });
  check("its blocks are in the cache", buffer.block_cache.size === 12, `${buffer.block_cache.size} blocks`);
  check("holding the image's bytes", buffer.block_cache.get(17)[3] === ((17 * 256 + 3) & 0xff));
  let hit = null;
  buffer.get(4096, 1024, (bytes) => { hit = bytes; });
  check("so the guest's later read is answered from the cache, at once", hit && hit[0] === (4096 & 0xff));
  eq("without another fetch", buffer.fetches.length, 2);
}
{
  // Hydration or the guest wrote a block before the range came back: the
  // write stands. This is the property that makes a prefetch safe at all.
  const buffer = streamedBuffer();
  buffer.set(512, new Uint8Array(256).fill(0xee));
  await prefetch(buffer, prefetchRanges([0], 1024));
  check("a block written before the range arrived keeps the write",
        buffer.block_cache.get(2).every((b) => b === 0xee));
  check("while its neighbours come from the image", buffer.block_cache.get(3)[0] === ((3 * 256) & 0xff));
}
{
  const buffer = streamedBuffer();
  await prefetch(buffer, prefetchRanges([0, 2, 4, 6, 8, 10, 12, 14], 1024), { concurrency: 3 });
  eq("no more reads in flight than asked for", buffer.maxInFlight, 3);
  eq("and every range read", buffer.fetches.length, 8);
}
{
  eq("a buffer that cannot be read is left alone", await prefetch({}, [{ offset: 0, length: 1024 }]), { fetched: 0, bytes: 0 });
  eq("nothing to read, nothing read", await prefetch(streamedBuffer(), []), { fetched: 0, bytes: 0 });
}

console.log("\nnot the chunks the branch will hydrate");
{
  // The manifest keys its chunks by index as strings, so that is what boot hands over.
  const skip = { chunks: ["1", "2"], chunkSize: 1024 };
  eq("a chunk the branch rewrote is not fetched, and its neighbours no longer merge across it",
     prefetchRanges([0, 1, 2, 3], 1024, { skip }), [{ offset: 0, length: 1024 }, { offset: 3072, length: 1024 }]);
  eq("a branch that rewrote the whole warm set leaves nothing to prefetch",
     prefetchRanges([1, 2], 1024, { skip }), []);
  // Cut at different sizes: a warm chunk twice the manifest's goes only when
  // both of its halves are the branch's.
  eq("a warm chunk the branch covers whole is dropped",
     prefetchRanges([0, 1], 2048, { skip: { chunks: [0, 1], chunkSize: 1024 } }), [{ offset: 2048, length: 2048 }]);
  eq("one it covers in part is still fetched, for the part it does not",
     prefetchRanges([0], 2048, { skip: { chunks: [0], chunkSize: 1024 } }), [{ offset: 0, length: 2048 }]);
  eq("smaller warm chunks inside one rewritten chunk are all dropped",
     prefetchRanges([0, 1, 2, 3, 4], 512, { skip: { chunks: [0], chunkSize: 2048 } }), [{ offset: 2048, length: 512 }]);
  eq("a clipped last chunk is judged by what is left of it",
     prefetchRanges([2], 1024, { size: 2560, skip: { chunks: [2], chunkSize: 1024 } }), []);
  eq("an empty manifest skips nothing", prefetchRanges([0, 1], 1024, { skip: { chunks: [], chunkSize: 1024 } }),
     [{ offset: 0, length: 2048 }]);
  eq("and a skip without a chunk size is ignored", prefetchRanges([0], 1024, { skip: { chunks: [0], chunkSize: 0 } }),
     [{ offset: 0, length: 1024 }]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
