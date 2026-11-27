// Tests for the page's xz decoder (src/tex/xz.js) and the container unpacking
// on it (containerFilesInPage() in src/tex/archive.js).
//
// The tab's engine takes a file its packs lack from TeX Live's own container
// for the package, and without the machine the page unpacks it itself. A
// decoder that gets one byte wrong hands TeX a broken font or a .sty with a
// hole in it, far from where the fault is, so the answers are compared with
// the reference: data compressed by the system's `xz` in every shape that
// matters here -- each check type, blocks of many chunks and many blocks,
// concatenated streams, data LZMA cannot shrink (stored chunks), long
// repeats (matches across chunk ends) -- decoded and compared byte for byte,
// and a sample of the mirror's real containers against `xz -d`. Damage is
// refused, not decoded into something: a flipped byte trips the CRC, a cut
// stream says so, and a filter the decoder does not run (BCJ) is refused by
// name. Without `xz` on the PATH those parts are skipped with the reason;
// one stream made by xz is kept inline so the decoder is always exercised.
// tools/xz-corpus.mjs runs every container of the mirror.
//
// Run with: node src/test-tex-xz.mjs

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { unxz, XzError, crc32, crc64 } from "./tex/xz.js";
import { containerFilesInPage, untar } from "./tex/archive.js";

let passed = 0, failed = 0, skipped = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function same(name, got, want) {
  const ok = got.length === want.length && Buffer.from(got).equals(Buffer.from(want));
  let at = 0;
  if (!ok) while (at < Math.min(got.length, want.length) && got[at] === want[at]) at++;
  check(name, ok, ok ? "" : `${got.length} bytes against ${want.length}, first difference at ${at}`);
}
function refused(name, fn, pattern) {
  try { fn(); check(name, false, "decoded"); }
  catch (err) { check(name, err instanceof XzError && pattern.test(err.message), err.message); }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const hasXz = (() => { try { execFileSync("xz", ["--version"], { stdio: "pipe" }); return true; } catch { return false; } })();
const xz = (data, args = []) => new Uint8Array(execFileSync("xz", ["-c", ...args], { input: data, maxBuffer: 1 << 28 }));

// Data of the kinds a container holds, deterministic.
function seeded(n, seed = 7) {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 24; }
  return out;
}
const TEXT = new TextEncoder().encode(Array.from({ length: 4000 }, (_, i) =>
  `\\newcommand{\\macro${i % 97}}{line ${i} of a style file, with some repetition ${i % 13}}\n`).join(""));
const RANDOM = seeded(300000);
const ZEROS = new Uint8Array(3 << 20);

console.log("checks");
{
  eq32("CRC32 of 123456789", crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const [lo, hi] = crc64(new TextEncoder().encode("123456789"));
  check("CRC64 of 123456789 (CRC-64/XZ: 995dc9bbdf1939fa)", lo === 0xdf1939fa && hi === 0x995dc9bb,
    `${hi.toString(16)}${lo.toString(16).padStart(8, "0")}`);
}
function eq32(name, a, b) { check(name, a === b, `${a.toString(16)} against ${b.toString(16)}`); }

console.log("a stream made by xz, kept inline");
{
  // printf 'hello, xz\n' | xz -c | base64
  const inline = Buffer.from("/Td6WFoAAATm1rRGBMAOCiEBFgAAAAAAAAAAAEoGmCUBAAloZWxsbywgeHoKAAAA6xK2i/xx3ygAASoKHZA4rx+2830BAAAAAARZWg==", "base64");
  same("decodes to its text", unxz(inline), new TextEncoder().encode("hello, xz\n"));
  refused("not an xz file", () => unxz(new TextEncoder().encode("plain text")), /not an xz file/);
  refused("cut short", () => unxz(inline.subarray(0, inline.length - 20)), /./);
}

if (!hasXz) {
  skipped++;
  console.log("  SKIP  the xz-made cases and the mirror's containers: no xz on the PATH");
} else {
  console.log("what xz writes");
  for (const [name, data, args] of [
    ["text, default preset", TEXT, []],
    ["text, -9e", TEXT, ["-9e"]],
    ["text, CRC32 check", TEXT, ["--check=crc32"]],
    ["text, no check", TEXT, ["--check=none"]],
    ["text, SHA-256 check (not verified)", TEXT, ["--check=sha256"]],
    ["random bytes: stored chunks", RANDOM, []],
    ["3 MB of zeros: matches across chunk ends", ZEROS, ["-9"]],
    ["many blocks", TEXT, ["--block-size=10000"]],
    ["empty input", new Uint8Array(0), []],
    ["one byte", new Uint8Array([42]), []],
    ["lc=0 lp=2 pb=0", TEXT, ["--lzma2=preset=6,lc=0,lp=2,pb=0"]],
    ["lc=4", TEXT, ["--lzma2=preset=6,lc=4,lp=0"]]
  ]) {
    same(name, unxz(xz(data, args)), data);
  }
  const twoStreams = new Uint8Array([...xz(TEXT), ...xz(RANDOM.subarray(0, 5000))]);
  same("two streams, one after the other", unxz(twoStreams), new Uint8Array([...TEXT, ...RANDOM.subarray(0, 5000)]));
  const padded = new Uint8Array([...xz(TEXT), 0, 0, 0, 0, ...xz(TEXT)]);
  same("with stream padding between", unxz(padded), new Uint8Array([...TEXT, ...TEXT]));

  console.log("damage and what the decoder does not run");
  const good = xz(TEXT);
  const flipped = good.slice();
  flipped[Math.floor(flipped.length / 2)] ^= 0x10;
  refused("a flipped byte inside the data", () => unxz(flipped), /./);
  const flippedCheck = good.slice();
  flippedCheck[flippedCheck.length - 40] ^= 0x01;
  refused("a damaged check or index", () => unxz(flippedCheck), /CRC|does not match|data|index/i);
  refused("cut in the middle", () => unxz(good.subarray(0, good.length >> 1)), /./);
  refused("a BCJ filter, by name", () => unxz(xz(TEXT, ["--x86", "--lzma2"])), /filter this decoder does not run/);

  const ARCHIVE = join(ROOT, "spikes/tex/tlnet/archive");
  if (!existsSync(ARCHIVE)) {
    skipped++;
    console.log("  SKIP  the mirror's containers: no spikes/tex/tlnet/archive (node spikes/tex/tlnet.mjs)");
  } else {
    console.log("the mirror's containers");
    // The smallest few and two of some size; tools/xz-corpus.mjs runs them all.
    const all = readdirSync(ARCHIVE).filter((f) => f.endsWith(".tar.xz"))
      .map((f) => ({ f, size: statSync(join(ARCHIVE, f)).size })).sort((a, b) => a.size - b.size);
    const sample = [...all.slice(0, 4), ...all.filter((x) => x.size > 400000 && x.size < 1500000).slice(0, 2)];
    for (const { f } of sample) {
      const want = new Uint8Array(execFileSync("xz", ["-dc", join(ARCHIVE, f)], { maxBuffer: 1 << 28 }));
      same(`${f} as xz -d gives it`, unxz(readFileSync(join(ARCHIVE, f))), want);
    }
    const { f } = sample[sample.length - 1];
    const files = containerFilesInPage(readFileSync(join(ARCHIVE, f)));
    const listed = [...untar(new Uint8Array(execFileSync("xz", ["-dc", join(ARCHIVE, f)], { maxBuffer: 1 << 28 })))]
      .filter(([path]) => !path.startsWith("tlpkg/"));
    check(`${f}: a container's files by name, its tlpkg/ left out`,
      files.size > 0 && listed.every(([path]) => files.has(path.split("/").pop())) &&
      ![...files.keys()].some((name) => name.endsWith(".tlpobj")), `${files.size} files`);
  }
}

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
if (failed) { console.log("failed: " + failures.join("; ")); process.exit(1); }
