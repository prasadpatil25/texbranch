// Pack the TeX disk image the way v86 can stream it compressed.
//
// The page boots an image-backed machine through v86's streamed buffer: the
// emulator asks for the disk offsets it needs, and the browser fetches them
// as HTTP ranges of the one 2.5 GiB file. The same buffer, told to
// `use_parts`, reads the disk as one file per fixed-size chunk instead
// (vendor/v86/libv86.js, `Aa`): each chunk arrives over the wire compressed
// and is decompressed by the wasm zstd the emulator already carries. Nothing
// about the access pattern changes -- still on demand, still cached -- but
// the TeX tree content that dominates a boot and a first compile is text and
// binaries that compress 2-3x, where raw ranges carried it as-is.
//
// The naming rule is v86's, not ours: for a base URL ending `tex-disk.zst`
// the basename becomes `tex-disk-` and chunk `[start, start + chunk)` lives
// at `tex-disk-<start>-<start + chunk>.zst`. v86 decompresses every chunk to
// exactly the chunk size -- it asks its decoder for that many bytes -- so a
// final partial chunk is zero-padded rather than written short. A missing
// chunk is not an error v86 survives (its fetch helper retries forever), so
// every chunk is written, all-zero ones included; they compress to a few
// dozen bytes each.
//
// The parts sit in image/parts/ beside the image, and the record the page
// already reads -- image.json -- gains a `parts` entry describing them,
// including the digest of the image they were packed from. The page boots
// from the parts (v86's `use_parts`) only when that digest is the record's
// own: a rebuilt image whose parts were not repacked boots from the raw file,
// never from another build's parts. Reads through a part-file buffer go
// through guardPartReads (src/device/v86.js), which keeps written blocks
// visible where libv86's own part reads would answer with the image's bytes.
//
// Run from anywhere:  node spikes/tex/pack-image.mjs [--chunk 262144]
// Reads spikes/tex/image/tex-disk.img (refusing when image.json does not
// describe it), writes spikes/tex/image/parts/, and updates image.json. A
// rerun over an unchanged image skips the chunks it already wrote.

import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, statSync, unlinkSync, writeFileSync
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";

import { PROFILE } from "../../src/tex/profile.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const IMAGE_PATH = join(HERE, "image", "tex-disk.img");
const PARTS_DIR = join(HERE, "image", "parts");
const META_PATH = join(HERE, "image", "image.json");

/**
 * The part size, which the page passes to v86 as fixed_chunk_size: the
 * page's own chunk size, 256 KiB. Measured on the image, the 129 chunks a
 * boot and a first compile read cost 11.0 MB of zstd as 256 KiB parts and
 * 22.1 MB as 1 MiB parts -- a bigger part drags in neighbours nobody reads
 * (70 MB raw for the same set) -- against 32.3 MB as raw ranges. The whole
 * image is 818.8 MB in 10240 files against 798.6 MB in 2560.
 */
export const PART_CHUNK = PROFILE.chunkSize;

/**
 * Split an image into zstd chunks and record them beside it.
 *
 * @param {Object} options
 * @param {string} options.source the raw disk image
 * @param {string} options.outDir where the chunk files go
 * @param {string} [options.metaPath] the record to update; refused when it
 *   does not describe `source`, because that record ties the parts to a disk
 * @param {number} [options.chunkSize]
 * @param {(step: Object) => void} [options.onStep]
 * @returns {{base: string, chunkSize: number, bytes: number, files: number,
 *   compressedBytes: number, written: number, skipped: number}}
 */
export function packImage({
  source, outDir, metaPath = join(dirname(source), "image.json"),
  chunkSize = PART_CHUNK, onStep = () => {}
} = {}) {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`chunkSize must be a positive integer, got ${chunkSize}`);
  }
  const bytes = statSync(source).size;
  const sourceMtime = statSync(source).mtimeMs;

  // image.json is what ties the parts to an image, so it has to be in hand
  // and about this disk before any of them are written.
  if (!existsSync(metaPath)) {
    throw new Error(
      `no ${metaPath}; the parts are only usable beside a record that ` +
      `describes the disk. Build the image first (node spikes/tex/build-image.mjs).`
    );
  }
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (meta.bytes !== bytes) {
    throw new Error(
      `${metaPath} describes a ${meta.bytes}-byte image but ${basename(source)} ` +
      `is ${bytes} bytes; the record and the disk have to be the same build.`
    );
  }

  // The base name is chosen for v86's parser: the page points it at
  // `<base>.zst`, and the emulator then asks for `<base>-<start>-<end>.zst`.
  const base = basename(source, extname(source));
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const chunks = Math.ceil(bytes / chunkSize);
  const produced = new Set();
  const buffer = Buffer.alloc(chunkSize);
  const fd = openSync(source, "r");
  let written = 0;
  let skipped = 0;
  let compressedBytes = 0;
  try {
    for (let index = 0; index < chunks; index++) {
      const start = index * chunkSize;
      const read = readSync(fd, buffer, 0, chunkSize, start);
      // v86 slices exactly chunkSize out of every chunk it decompresses, so
      // the last one is padded, not short.
      if (read < chunkSize) buffer.fill(0, read);
      const name = `${base}-${start}-${start + chunkSize}.zst`;
      produced.add(name);
      const path = join(outDir, name);
      const fresh = existsSync(path) && statSync(path).mtimeMs >= sourceMtime;
      if (fresh) {
        skipped++;
        compressedBytes += statSync(path).size;
      } else {
        const packed = zstdCompressSync(buffer);
        writeFileSync(path, packed);
        written++;
        compressedBytes += packed.length;
      }
      if ((index + 1) % 256 === 0 || index + 1 === chunks) {
        onStep({ written, skipped, chunks, done: index + 1, compressedBytes });
      }
    }
  } finally {
    closeSync(fd);
  }

  // A rebuild at another chunk size leaves names this run does not own;
  // removing them keeps the directory exactly the set v86 may ask for.
  for (const name of readdirSync(outDir)) {
    if (name.startsWith(`${base}-`) && name.endsWith(".zst") && !produced.has(name)) {
      unlinkSync(join(outDir, name));
    }
  }

  // The digest ties the parts to the build they were cut from; the page
  // boots from them only when it is the record's own.
  meta.parts = { chunkSize, files: chunks, bytes, compressedBytes, sha256: meta.sha256 };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");

  return { base, chunkSize, bytes, files: chunks, compressedBytes, written, skipped };
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--chunk");
  const chunkSize = at >= 0 ? Number(args[at + 1]) : PART_CHUNK;
  console.log(`packing ${IMAGE_PATH} into ${chunkSize}-byte zstd chunks`);
  const started = Date.now();
  const result = packImage({
    source: IMAGE_PATH, outDir: PARTS_DIR, metaPath: META_PATH, chunkSize,
    onStep: ({ written, skipped, chunks, done }) => {
      process.stdout.write(
        `  chunk ${done}/${chunks} (${written} written, ${skipped} skipped)\r`
      );
    }
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const mb = (n) => (n / 1048576).toFixed(1);
  console.log(
    `\n  ${result.files} chunks: ${mb(result.bytes)} MB raw -> ` +
    `${mb(result.compressedBytes)} MB zstd (${(result.bytes / result.compressedBytes).toFixed(2)}x), ` +
    `${result.written} written, ${result.skipped} skipped in ${secs} s`
  );
  console.log(`  recorded in ${META_PATH}, chunks in ${PARTS_DIR}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  await main();
}
