// Tests for packing the disk image into the zstd chunks v86 reads when told
// to use_parts. The page boots from them when image.json's parts entry names
// the digest of the image it describes; this is the packer's contract.
//
// The contract under test is v86's, not the packer's: chunk files are named
// `<base>-<start>-<end>.zst` for the base URL the page boots with, every
// chunk decompresses to exactly the chunk size (v86 asks its decoder for
// that many bytes, so the last one is padded), and no chunk may be missing
// (v86's fetch helper retries a missing file forever). The fixtures are
// small synthetic images; the encodings are the real zstd frames.
//
// Run with: node src/test-tex-parts.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { packImage } from "../spikes/tex/pack-image.mjs";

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

/** A throwaway image directory: disk.img, image.json, parts/. */
function fixture({ size, chunkSize, meta = {}, seed = null }) {
  const dir = mkdtempSync(join(tmpdir(), "tex-parts-"));
  const source = join(dir, "disk.img");
  const bytes = Buffer.alloc(size, 0xAB);
  if (seed) seed(bytes);
  writeFileSync(source, bytes);
  const metaPath = join(dir, "image.json");
  const record = { name: "disk.img", bytes: size, sha256: "0".repeat(64), ...meta };
  writeFileSync(metaPath, JSON.stringify(record, null, 2) + "\n");
  const outDir = join(dir, "parts");
  return { dir, source, metaPath, outDir, bytes, record };
}

console.log("\na disk becomes chunks named the way v86 asks for them");
{
  const f = fixture({ size: 80, chunkSize: 32, seed: (b) => b.fill(7, 64) });
  const result = packImage({
    source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32
  });

  eq("the base name is the file's, without its extension", result.base, "disk");
  eq("one chunk per chunk-size step, last one included", result.files, 3);
  eq("the count of chunks written is all of them", result.written, 3);

  // v86's rule: basename + "-" + start + "-" + start+chunkSize + ".zst".
  const names = ["disk-0-32.zst", "disk-32-64.zst", "disk-64-96.zst"];
  check("every chunk file exists under v86's name",
        names.every((n) => existsSync(join(f.outDir, n))));

  const one = zstdDecompressSync(readFileSync(join(f.outDir, names[0])));
  const two = zstdDecompressSync(readFileSync(join(f.outDir, names[1])));
  const three = zstdDecompressSync(readFileSync(join(f.outDir, names[2])));

  eq("the first chunk is the image's first bytes", one.length, 32);
  check("and they are the image's", one.equals(f.bytes.subarray(0, 32)));
  check("the middle chunk too", two.equals(f.bytes.subarray(32, 64)));
  eq("the partial last chunk decompresses to the full chunk size", three.length, 32);
  check("its content is the image's tail, zero-padded",
        three.subarray(0, 16).equals(f.bytes.subarray(64, 80)) &&
        three.subarray(16).every((v) => v === 0));
}

console.log("\nan all-zero chunk is still a chunk");
{
  const f = fixture({ size: 64, chunkSize: 32, seed: (b) => b.fill(0) });
  packImage({ source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32 });
  const zeros = zstdDecompressSync(readFileSync(join(f.outDir, "disk-0-32.zst")));
  check("a zero chunk exists and decompresses to zeros",
        zeros.length === 32 && zeros.every((v) => v === 0));
  check("it costs almost nothing", statSync(join(f.outDir, "disk-0-32.zst")).size < 100);
}

console.log("\nthe record beside the image names the parts");
{
  const f = fixture({ size: 96, chunkSize: 32 });
  const result = packImage({
    source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32
  });
  const meta = JSON.parse(readFileSync(f.metaPath, "utf8"));
  eq("the record gains the parts entry",
     Object.keys(meta.parts), ["chunkSize", "files", "bytes", "compressedBytes", "sha256"]);
  eq("naming the build it was cut from, which the page compares before booting from it",
     meta.parts.sha256, "0".repeat(64));
  eq("with the chunk size the page must boot with", meta.parts.chunkSize, 32);
  eq("the file count", meta.parts.files, 3);
  eq("the uncompressed size", meta.parts.bytes, 96);
  eq("the size on the wire is the sum of the chunks",
     meta.parts.compressedBytes,
     ["disk-0-32.zst", "disk-32-64.zst", "disk-64-96.zst"]
       .reduce((sum, n) => sum + statSync(join(f.outDir, n)).size, 0));

  check("the sha the identity checks read is untouched", meta.sha256 === "0".repeat(64));
  eq("and the packer reports the same numbers", result.compressedBytes, meta.parts.compressedBytes);
}

console.log("\na rerun skips what it just wrote, and owns its namespace");
{
  const f = fixture({ size: 96, chunkSize: 32 });
  const first = packImage({ source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32 });
  const second = packImage({ source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32 });
  eq("the first run writes everything", first.written, 3);
  eq("the second skips everything", [second.written, second.skipped], [0, 3]);

  // A chunk left by an earlier run at another chunk size, and a file that
  // was never ours: the first is stale, the second is none of our business.
  writeFileSync(join(f.outDir, "disk-999-1000.zst"), "stale");
  writeFileSync(join(f.outDir, "elsewhere-0-32.zst"), "not ours");
  packImage({ source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32 });
  check("a stale chunk the run does not name is removed",
        !existsSync(join(f.outDir, "disk-999-1000.zst")));
  check("a neighbouring file is left alone",
        existsSync(join(f.outDir, "elsewhere-0-32.zst")));

  // An image rebuilt under the parts turns every chunk stale: mtimes say so.
  const future = new Date(Date.now() + 60000);
  utimesSync(f.source, future, future);
  const third = packImage({ source: f.source, outDir: f.outDir, metaPath: f.metaPath, chunkSize: 32 });
  eq("a newer image is repacked whole", [third.written, third.skipped], [3, 0]);
}

console.log("\na record that does not describe the disk is refused");
{
  const missing = fixture({ size: 64, chunkSize: 32 });
  rmSync(missing.metaPath);
  let threw = null;
  try {
    packImage({ source: missing.source, outDir: missing.outDir, metaPath: missing.metaPath, chunkSize: 32 });
  } catch (err) { threw = err; }
  check("with no record the parts are refused",
        threw !== null && /build-image/.test(String(threw && threw.message)));

  const mismatched = fixture({ size: 64, chunkSize: 32, meta: { bytes: 128 } });
  threw = null;
  try {
    packImage({ source: mismatched.source, outDir: mismatched.outDir, metaPath: mismatched.metaPath, chunkSize: 32 });
  } catch (err) { threw = err; }
  check("a record for another build is refused",
        threw !== null && /same build|128-byte/.test(String(threw && threw.message)));
  check("and neither refusal wrote a chunk", !existsSync(join(mismatched.outDir, "disk-0-32.zst")));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) console.log("failures: " + failures.join(", "));
process.exit(failed ? 1 : 0);
