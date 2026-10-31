// Tests for writing a project as a .zip (src/tex/zip.js).
//
// The archive is read back here the way an unzip does, independently of the
// writer: the end record finds the central directory, each central entry
// finds its local header, and each entry's data is inflated (Node's zlib)
// or taken as stored and checked against the CRC both headers carry. A zip
// that only round-trips through its own writer proves nothing, so the
// reader below shares no code with it, and where the host's tar reads zips
// (bsdtar, Windows' own among them) it lists the archive too.
//
// Run with: node src/test-tex-zip.mjs

import { inflateRawSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zip, crc32 } from "./tex/zip.js";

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

/** An archive read back: every entry's name, method, flags, CRC and bytes. */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  if (view.getUint32(end, true) !== 0x06054b50) throw new Error("no end record");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error(`no central entry ${i}`);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (view.getUint32(local, true) !== 0x04034b50) throw new Error(`no local header for ${name}`);
    const localCrc = view.getUint32(local + 14, true);
    const dataAt = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = bytes.subarray(dataAt, dataAt + packed);
    const content = method === 8 ? new Uint8Array(inflateRawSync(data)) : data;
    entries.push({ name, flags, method, crc, localCrc, size, content });
    at += 46 + nameLength;
  }
  return entries;
}

console.log("\nthe checksum every entry carries");
eq("CRC-32 of the standard check string", crc32(new TextEncoder().encode("123456789")).toString(16), "cbf43926");
eq("and of nothing", crc32(new Uint8Array(0)), 0);

console.log("\na project read back the way an unzip reads it");
{
  const text = new TextEncoder().encode("\\documentclass{article}\n".repeat(200));
  // A figure's bytes stand in as xorshift noise, which deflate cannot shrink.
  const noise = new Uint8Array(4096);
  let x = 2463534242;
  for (let i = 0; i < noise.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; noise[i] = x & 0xff; }
  const files = [
    { path: "main.tex", bytes: text },
    { path: "figures/plot.png", bytes: noise },
    { path: "résumé.tex", bytes: new TextEncoder().encode("é") },
    { path: "empty.bib", bytes: new Uint8Array(0) }
  ];
  const archive = await zip(files, { date: new Date(2026, 9, 30, 12, 34, 56) });
  const entries = unzip(archive);
  eq("every file is an entry, in order, nested paths kept", entries.map((e) => e.name),
     ["main.tex", "figures/plot.png", "résumé.tex", "empty.bib"]);
  check("each comes back byte for byte",
        entries.every((e, i) => Buffer.from(e.content).equals(Buffer.from(files[i].bytes))));
  check("with its CRC in both headers", entries.every((e, i) => e.crc === crc32(files[i].bytes) && e.localCrc === e.crc));
  eq("source text is deflated, and what does not shrink is stored", entries.map((e) => e.method), [8, 0, 0, 0]);
  check("the text came out smaller", archive.length < text.length, `${archive.length} bytes`);
  check("names are flagged UTF-8", entries.every((e) => e.flags & 0x0800));
  const view = new DataView(archive.buffer);
  const time = view.getUint16(10, true);
  const day = view.getUint16(12, true);
  eq("the time is zip's, in two-second steps", [time >> 11, (time >> 5) & 63, (time & 31) * 2], [12, 34, 56]);
  eq("and the day from 1980", [(day >> 9) + 1980, (day >> 5) & 15, day & 31], [2026, 10, 30]);

  const stored = unzip(await zip(files, { compress: false }));
  check("compression can be left off", stored.every((e) => e.method === 0));

  // A second opinion where the host has one: bsdtar reads zips (Windows' own
  // tar.exe is bsdtar), GNU tar does not.
  const dir = mkdtempSync(join(tmpdir(), "rrd-zip-"));
  try {
    const file = join(dir, "project.zip");
    writeFileSync(file, archive);
    const listed = ["tar", "C:/Windows/System32/tar.exe"]
      .map((tar) => spawnSync(tar, ["-tf", file], { encoding: "utf8" }))
      .find((result) => !result.error && result.status === 0 && /plot\.png/.test(result.stdout)) || {};
    if (listed.stdout) {
      // Windows' bsdtar prints names in the console's code page, so résumé
      // reads as r?sum? there; the reader above checks the name's own bytes.
      const names = listed.stdout.split(/\r?\n/).filter(Boolean).sort();
      eq("and the host's tar lists the same entries", [names.length, ...names.filter((n) => /^[\x20-\x7e]+$/.test(n))],
         [4, "empty.bib", "figures/plot.png", "main.tex"]);
    } else {
      console.log("  SKIP  no tar here that reads zips");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\nwhat a zip cannot hold");
{
  let refused = "";
  try { await zip(Array.from({ length: 65536 }, (_, i) => ({ path: `f${i}`, bytes: new Uint8Array(0) }))); }
  catch (err) { refused = err.message; }
  check("more files than a zip without ZIP64 counts are refused", /65535/.test(refused), refused);
  let unnamed = "";
  try { await zip([{ path: "/", bytes: new Uint8Array(1) }]); } catch (err) { unnamed = err.message; }
  check("and a name that is nothing", /cannot be a zip entry/.test(unnamed), unnamed);
  eq("an empty project is an empty archive", unzip(await zip([])).length, 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
