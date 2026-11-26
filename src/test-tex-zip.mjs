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
import { zip, crc32, unzip as readZip, projectEntries } from "./tex/zip.js";
import { deflateRawSync } from "node:zlib";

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

// ------------------------------------------------------------- the way in
//
// The page's own reader (zip.js unzip()), for a .zip uploaded into the
// project: Overleaf's "Download > Source", a journal's template. Archives
// here are written by zip.js and by hand, the hand-made ones shaped like
// what other tools write: sizes only in the directory (a streaming writer's
// data descriptor), a name not flagged UTF-8, a wrapping folder.

/** One entry, written as a streaming writer does: local sizes zero, flag bit 3. */
function handZip(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { path, bytes, method = 8, utf8 = true, flags = 0 } of entries) {
    const name = typeof path === "string" ? enc.encode(path) : path;
    const packed = method === 8 ? new Uint8Array(deflateRawSync(bytes)) : bytes;
    const local = new Uint8Array(30 + name.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(6, (utf8 ? 0x0800 : 0) | 0x0008 | flags, true);
    l.setUint16(8, method, true);
    l.setUint16(26, name.length, true);
    local.set(name, 30);
    const descriptor = new Uint8Array(16);
    const d = new DataView(descriptor.buffer);
    d.setUint32(0, 0x08074b50, true);
    d.setUint32(4, crc32(bytes), true);
    d.setUint32(8, packed.length, true);
    d.setUint32(12, bytes.length, true);
    const central = new Uint8Array(46 + name.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(8, (utf8 ? 0x0800 : 0) | 0x0008 | flags, true);
    c.setUint16(10, method, true);
    c.setUint32(16, crc32(bytes), true);
    c.setUint32(20, packed.length, true);
    c.setUint32(24, bytes.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local, packed, descriptor);
    centrals.push(central);
    offset += local.length + packed.length + descriptor.length;
  }
  const size = centrals.reduce((n, e) => n + e.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, entries.length, true);
  e.setUint16(10, entries.length, true);
  e.setUint32(12, size, true);
  e.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) { out.set(part, at); at += part.length; }
  return out;
}

const refusal = async (bytes) => { try { await readZip(bytes); return ""; } catch (err) { return err.message; } };

console.log("\nreading a zip back into a project");
{
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const files = [
    { path: "main.tex", bytes: enc.encode("\\documentclass{article}\n".repeat(50)) },
    { path: "figures/plot.png", bytes: Uint8Array.from({ length: 300 }, (_, i) => (i * 7919) & 255) },
    { path: "résumé.tex", bytes: enc.encode("é") },
    { path: "empty.bib", bytes: new Uint8Array(0) }
  ];
  const back = await readZip(await zip(files));
  eq("this page's own archive reads back whole", back.map((f) => f.path), files.map((f) => f.path));
  check("byte for byte", back.every((f, i) => Buffer.compare(Buffer.from(f.bytes), Buffer.from(files[i].bytes)) === 0));

  const streamed = await readZip(handZip([
    { path: "paper/main.tex", bytes: enc.encode("hello ".repeat(100)) },
    { path: "paper/refs.bib", bytes: enc.encode("@x{a,}"), method: 0 }
  ]));
  eq("sizes after the data are read from the directory", streamed.map((f) => [f.path, f.bytes.length]),
     [["paper/main.tex", 600], ["paper/refs.bib", 6]]);

  const latin = await readZip(handZip([{ path: Uint8Array.from([0x72, 0xe9, 0x2e, 0x74, 0x65, 0x78]), bytes: enc.encode("x"), utf8: false }]));
  eq("a name not flagged UTF-8 and not valid UTF-8 reads as Latin-1", latin[0].path, "ré.tex");
  const unflagged = await readZip(handZip([{ path: "é.tex", bytes: enc.encode("x"), utf8: false }]));
  eq("one that is valid UTF-8 reads as UTF-8", unflagged[0].path, "é.tex");

  const withDir = await readZip(handZip([
    { path: "chapters/", bytes: new Uint8Array(0), method: 0 },
    { path: "chapters/one.tex", bytes: enc.encode("1"), method: 0 }
  ]));
  eq("directory entries are left out", withDir.map((f) => f.path), ["chapters/one.tex"]);
  eq("and the bytes survive", dec.decode(withDir[0].bytes), "1");

  check("an encrypted entry is refused by name",
    /secret\.tex is encrypted/.test(await refusal(handZip([{ path: "secret.tex", bytes: enc.encode("x"), flags: 1 }]))));
  const damaged = handZip([{ path: "a.tex", bytes: enc.encode("abc"), method: 0 }]);
  damaged[30 + 5] ^= 0xff;
  check("a damaged entry fails its checksum", /checksum/.test(await refusal(damaged)));
  check("something that is not a zip says so", /not a zip/.test(await refusal(enc.encode("%PDF-1.5 not a zip at all"))));
  check("nor is an empty file", /not a zip/.test(await refusal(new Uint8Array(0))));
}

console.log("\nwhat of an archive the project takes");
{
  const b = new Uint8Array(1);
  const paths = (files) => projectEntries(files.map((path) => ({ path, bytes: b }))).map((f) => f.path);
  eq("a single folder around everything is taken off",
     paths(["template-main/main.tex", "template-main/fig/a.png"]), ["main.tex", "fig/a.png"]);
  eq("files at the root stay where they are", paths(["main.tex", "fig/a.png"]), ["main.tex", "fig/a.png"]);
  eq("a folder beside a root file is kept", paths(["sub/x.tex", "main.tex"]), ["sub/x.tex", "main.tex"]);
  eq("macOS's resource forks and Finder files are left out",
     paths(["p/main.tex", "__MACOSX/p/._main.tex", "p/.DS_Store", "p/._x"]), ["main.tex"]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
