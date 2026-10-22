// Fetching the parts of a streamed disk image a machine is about to read.
//
// v86 streams an image by range: when the guest reads a block the buffer does
// not hold, it fetches the chunk around it and the guest waits. One request at
// a time, on the critical path. A boot and a first compile on the TeX image
// read 145 chunks in 138 such requests (spikes/tex/warm-image.mjs records
// them into image.json as `warm`); at 40 ms of latency per request that is
// over five seconds of a first compile spent waiting on round trips, and the
// kernel's own boot -- which reads nothing from the disk -- leaves several
// seconds in which they could have been made.
//
// So the recorded set is read up front, through the buffer's own get(): the
// same path the guest's reads take, so whatever the buffer is -- the raw
// image fetched by range, or the image as zstd parts (`use_parts`) -- it
// fetches, decompresses and caches exactly as it would for the guest, and the
// guest's later read is a cache hit. Adjacent chunks are merged into one read,
// a few reads are in flight at once, and nothing about the guest's own reads
// changes: v86's handle_read fills only blocks the cache does not hold, so a
// read landing after hydration or the guest wrote one of its blocks leaves
// the write standing (for part files, with guardPartReads in v86.js).

/**
 * The byte ranges to read for a set of chunk indices.
 *
 * @param {number[]} chunks chunk indices, in any order
 * @param {number} chunkSize bytes per chunk
 * @param {Object} [options]
 * @param {number} [options.size] the image's length; ranges are clipped to it
 * @param {number} [options.maxBytes] the most one range may carry
 * @returns {Array<{offset: number, length: number}>}
 */
export function prefetchRanges(chunks, chunkSize, { size = Infinity, maxBytes = 4 * 1024 * 1024 } = {}) {
  if (!(chunkSize > 0)) return [];
  const sorted = [...new Set(chunks)].filter((c) => Number.isInteger(c) && c >= 0).sort((a, b) => a - b);
  const ranges = [];
  for (const chunk of sorted) {
    const offset = chunk * chunkSize;
    if (offset >= size) break;
    const length = Math.min(chunkSize, size - offset);
    const last = ranges[ranges.length - 1];
    if (last && last.offset + last.length === offset && last.length + length <= maxBytes) {
      last.length += length;
    } else {
      ranges.push({ offset, length });
    }
  }
  return ranges;
}

/**
 * Read the ranges through the buffer, so they land in its cache.
 *
 * @param {{get: (offset: number, length: number, done: (bytes: Uint8Array) => void) => void}} buffer
 *   v86's streamed buffer, raw or part files
 * @param {Array<{offset: number, length: number}>} ranges from prefetchRanges
 * @param {Object} [options]
 * @param {number} [options.concurrency]
 * @returns {Promise<{fetched: number, bytes: number}>}
 */
export async function prefetch(buffer, ranges, { concurrency = 4 } = {}) {
  const outcome = { fetched: 0, bytes: 0 };
  if (!buffer || typeof buffer.get !== "function" || !ranges.length) return outcome;
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const { offset, length } = ranges[next++];
      await new Promise((resolve) => buffer.get(offset, length, () => resolve()));
      outcome.fetched++;
      outcome.bytes += length;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
  return outcome;
}
