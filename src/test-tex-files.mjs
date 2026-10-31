// Tests for moving a project's files between the browser and the disk.
//
// The shape under test is the 9p detour: bytes never travel over the serial
// console, which has a 400-character tail window, but through the share the
// guest copies to and from with short commands. The scripted guest records
// every command, so what is asserted is not only the bytes arriving but the
// console never being asked to carry them.
//
// Run with: node src/test-tex-files.mjs

import { write, read, maybeRead, readDiskFile, list, remove, apply, safePath, treeFiles, containerFiles, shellPrograms, PROJECT_DIR } from "./tex/files.js";
import { MountError, MISSING, UNKNOWN } from "./guest/fs.js";
import { PROFILE, checkJob } from "./tex/profile.js";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, chmodSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { tar, untar } from "./tex/archive.js";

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

/** The 9p side: a flat namespace in memory, like the emulator's share. */
function fakeEmulator() {
  const files = new Map();
  return {
    files,
    create_file: async (name, bytes) => { files.set(name, bytes); },
    read_file: async (name) => {
      if (!files.has(name)) throw new Error(`not in the share: ${name}`);
      const bytes = files.get(name);
      // What v86 does to a file that was created but never written: the inode
      // is there, but with no data behind it, and the emulator's wrapper cannot
      // tell that apart from absence -- it answers "File not found" either way.
      if (bytes.length === 0) throw new Error("File not found");
      return bytes;
    }
  };
}

/**
 * A guest that answers from a table of patterns. The same shape as the one in
 * test-fs.mjs, plus the ability for a reply to hand bytes to the emulator's
 * share -- which is what the guest's own `cp` does when it copies a file out
 * to /mnt for the browser to read.
 */
function scriptedGuest(replies, emulator) {
  const seen = [];
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);

    let reply = "";
    let code = 0;
    for (const [pattern, value] of replies) {
      if (!pattern.test(bare)) continue;
      const resolved = typeof value === "function" ? value(bare, seen) : value;
      if (Array.isArray(resolved)) [reply, code] = resolved;
      else reply = resolved;
      break;
    }

    const echoed = bare.match(/.{1,80}/g).join("\n");
    const body = [echoed, reply].filter(Boolean).join("\n");
    return `${body}\nrc=${code}`;
  };
  run.seen = seen;
  return run;
}

/**
 * The share name out of a command that copied through /mnt.
 *
 * Commands quote every path now, so the name arrives wrapped in single quotes;
 * the shell would have stripped them by the time the real guest copies.
 */
function shareNameOf(command) {
  return command.split("/mnt/")[1].trim().split(/\s+/)[0].replace(/^'|'$/g, "");
}

// ------------------------------------------------------------ writing a file

console.log("\nputting a file on the disk");
{
  const emulator = fakeEmulator();
  const guest = scriptedGuest([[/^mkdir .* && cp /, ""]], emulator);
  const bytes = new TextEncoder().encode("\\documentclass{article}\n");

  const result = await write(guest, emulator, { path: "main.tex", bytes });
  eq("reports what landed", result, { path: "main.tex", bytes: bytes.length });

  // The share held the bytes while the guest copied them...
  check("bytes went through the share first",
        [...emulator.files.values()].some((v) => v === bytes));
  // ...and the console only ever saw a short command.
  const cp = guest.seen.find((c) => c.includes("cp '/mnt/"));
  check("the copy command is short", cp && cp.length < 200, cp);
  check("the copy lands in the project", cp && cp.includes(`'/disk/${PROJECT_DIR}/main.tex'`), cp);
  check("mkdir -p makes room for the project", guest.seen.some((c) => c.startsWith("mkdir -p")));

  // The share copy is cleaned up once the guest has it.
  const rm = guest.seen.find((c) => c.startsWith("rm -f '/mnt/"));
  check("the share file is deleted after the copy", !!rm);
}

console.log("\nthe share cleaned up by the emulator itself");
{
  // v86's share is its own in-memory filesystem, and fs9p.DeleteNode unlinks
  // a file there without a guest round trip -- one less per read and write.
  const emulator = fakeEmulator();
  const deleted = [];
  emulator.fs9p = { DeleteNode: (name) => { deleted.push(name); emulator.files.delete(name); } };
  const guest = scriptedGuest([
    [/^mkdir .* && cp /, ""],
    [/^test -f /, ["", 0]],
    [/^cp '\/disk\/project\/main\.tex' '\/mnt\//, (cmd) => {
      emulator.files.set(shareNameOf(cmd), new TextEncoder().encode("text"));
      return ["", 0];
    }]
  ], emulator);
  await write(guest, emulator, { path: "main.tex", bytes: new Uint8Array([1]) });
  const bytes = await read(guest, emulator, { path: "main.tex" });
  eq("the read still returns the bytes", new TextDecoder().decode(bytes), "text");
  check("no rm crossed the console", !guest.seen.some((c) => c.startsWith("rm -f")), JSON.stringify(guest.seen));
  eq("the emulator deleted both share files, by their share names", deleted.length, 2);
  check("and the share is empty again", emulator.files.size === 0, [...emulator.files.keys()].join(", "));
}
{
  // A share mounted somewhere other than the emulator's root is the guest's.
  const emulator = fakeEmulator();
  emulator.fs9p = { DeleteNode: () => { throw new Error("must not be used"); } };
  const guest = scriptedGuest([[/^mkdir .* && cp /, ""]], emulator);
  await write(guest, emulator, { path: "main.tex", bytes: new Uint8Array([1]), transfer: "/elsewhere" });
  check("a share mounted elsewhere is cleaned up by the guest",
        guest.seen.some((c) => c.startsWith("rm -f '/elsewhere/")));
}
{
  const emulator = fakeEmulator();
  emulator.fs9p = { DeleteNode: () => { throw new Error("gone"); } };
  const guest = scriptedGuest([[/^mkdir .* && cp /, ""]], emulator);
  await write(guest, emulator, { path: "main.tex", bytes: new Uint8Array([1]) });
  check("an emulator that fails to delete hands the job back to the guest",
        guest.seen.some((c) => c.startsWith("rm -f '/mnt/")));
}

console.log("\na subdirectory the disk has not seen");
{
  const emulator = fakeEmulator();
  const guest = scriptedGuest([[/^mkdir .* && cp /, ""]], emulator);
  await write(guest, emulator, { path: "chapters/intro.tex", bytes: new Uint8Array([1]) });
  check("mkdir creates the subdirectory",
        guest.seen.some((c) => c.includes(`/${PROJECT_DIR}/chapters`)));
  check("the file lands inside it",
        guest.seen.some((c) => c.includes(`/${PROJECT_DIR}/chapters/intro.tex`)));
}

// ------------------------------------------------------------- path refusal

console.log("\nrefusing a name that would leave the project");
{
  const emulator = fakeEmulator();
  const guest = scriptedGuest([], emulator);
  for (const bad of ["/etc/passwd", "../../etc/passwd", "a/../../b", "C:/windows/system32", ""]) {
    let threw = null;
    try {
      await write(guest, emulator, { path: bad, bytes: new Uint8Array([1]) });
    } catch (err) { threw = err; }
    check(`refused ${JSON.stringify(bad) || "(empty)"}`, threw instanceof Error);
  }
  eq("and no command was sent for any of them", guest.seen, []);
  eq("and nothing entered the share", emulator.files.size, 0);
}

// -------------------------------------------------------------- reading back

console.log("\nreading a file back");
{
  const payload = new TextEncoder().encode("Output written on main.pdf (12 pages, 270123 bytes).\n");
  const emulator = fakeEmulator();
  const guest = scriptedGuest([
    [/^test -f /, ""],
    [/^cp '\/disk\/project\/main\.log'/, (cmd) => {
      // The guest's cp lands the bytes in the share under the name it used,
      // which stops before the 2>&1 the shell eats.
      emulator.files.set(shareNameOf(cmd), payload);
      return "";
    }]
  ], emulator);

  const bytes = await read(guest, emulator, { path: "main.log" });
  eq("bytes round-trip", new TextDecoder().decode(bytes), new TextDecoder().decode(payload));
  check("the console only saw short commands", guest.seen.every((c) => c.length < 200));
  check("the share copy is cleaned up after reading",
        guest.seen.some((c) => c.startsWith("rm -f '/mnt/")));
}

console.log("\na file that is not there");
{
  const emulator = fakeEmulator();
  const guest = scriptedGuest([[/^test -f /, ["", 1]]], emulator);
  let threw = null;
  try { await read(guest, emulator, { path: "missing.tex" }); }
  catch (err) { threw = err; }
  check("read says so plainly", threw instanceof MountError && threw.reason === MISSING, threw && threw.message);
  eq("and never reached for the share", guest.seen.filter((c) => c.startsWith("cp ")), []);

  const absent = await maybeRead(guest, emulator, { path: "missing.tex" });
  eq("maybeRead reports absence as null", absent, null);
}

console.log("\nreading a file the machine owns outside the project");
{
  // The owner map names a disk path, not a project one: it is where the image
  // builder put it, beside the package repository apk already reads.
  const payload = new TextEncoder().encode("babel.sty texmf-dist-latex-base texmf-dist-langgerman\n");
  const emulator = fakeEmulator();
  const guest = scriptedGuest([
    [/^test -f /, ""],
    [/^cp '\/disk\/var\/cache\/packages\/owner\.map'/, (cmd) => {
      emulator.files.set(shareNameOf(cmd), payload);
      return "";
    }]
  ], emulator);

  const bytes = await readDiskFile(guest, emulator, { path: "var/cache/packages/owner.map" });
  eq("the owner map round-trips", new TextDecoder().decode(bytes), new TextDecoder().decode(payload));
  check("it is read from the disk, not from the project",
        guest.seen.some((c) => c.startsWith("cp '/disk/var/cache/packages/owner.map'")),
        JSON.stringify(guest.seen));
  check("the share copy is cleaned up after reading",
        guest.seen.some((c) => c.startsWith("rm -f '/mnt/")));
}

console.log("\na disk path cannot leave the disk");
{
  const guest = scriptedGuest([], fakeEmulator());
  for (const bad of ["/etc/passwd", "../outside", "a/../../b", ""]) {
    let threw = null;
    try { await readDiskFile(guest, fakeEmulator(), { path: bad }); } catch (err) { threw = err; }
    check(`refused ${JSON.stringify(bad) || "(empty)"}`, threw instanceof Error);
  }
  eq("and no command was sent for any of them", guest.seen, []);
}

console.log("\nand a disk file that is absent is still absent");
{
  const guest = scriptedGuest([[/^test -f /, ["", 1]]], fakeEmulator());
  let threw = null;
  try { await readDiskFile(guest, fakeEmulator(), { path: "var/cache/packages/owner.map" }); }
  catch (err) { threw = err; }
  check("reported as MISSING, like any other absent file",
        threw instanceof MountError && threw.reason === MISSING, threw && threw.message);
}

console.log("\na file the guest created but never wrote");
{
  // A shell redirect of an empty listing and the copy of a zero-byte project
  // file both reach read_file with the guest having confirmed the write and no
  // bytes behind it. v86 answers "File not found"; only the guest's own status
  // can tell that apart from genuine absence, which is settled earlier.
  const emulator = fakeEmulator();
  const guest = scriptedGuest([
    [/^find /, (cmd) => {
      emulator.files.set(shareNameOf(cmd), new Uint8Array(0));
      return "";
    }]
  ], emulator);
  eq("an empty listing is an empty project, not an error", await list(guest, emulator), []);

  const guest2 = scriptedGuest([
    [/^test -f /, ""],
    [/^cp /, (cmd) => {
      emulator.files.set(shareNameOf(cmd), new Uint8Array(0));
      return "";
    }]
  ], emulator);
  const empty = await read(guest2, emulator, { path: "empty.txt" });
  eq("an empty project file reads back as zero bytes", empty.length, 0);

  const guest3 = scriptedGuest([[/^test -f /, ""], [/^cp /, ["", 1]]], emulator);
  let threw = null;
  try { await read(guest3, emulator, { path: "main.tex" }); }
  catch (err) { threw = err; }
  check("a copy that fails fails loudly, not silently empty",
        threw instanceof MountError && threw.reason === UNKNOWN, threw && threw.message);

  const guest4 = scriptedGuest([[/^test -f /, ""], [/^cp /, ""]], emulator);
  threw = null;
  try { await read(guest4, emulator, { path: "main.tex" }); }
  catch (err) { threw = err; }
  check("a share read failing for any other reason still surfaces",
        threw && /not in the share/.test(threw.message), threw && threw.message);
}

// ----------------------------------------------------------------- listing

console.log("\nlisting the project");
{
  const listing = new TextEncoder().encode(
    "/disk/project/main.tex\n/disk/project/refs.bib\n/disk/project/chapters/intro.tex\n"
  );
  const emulator = fakeEmulator();
  const guest = scriptedGuest([
    [/^find /, (cmd) => {
      emulator.files.set(shareNameOf(cmd), listing);
      return "";
    }]
  ], emulator);

  const files = await list(guest, emulator);
  eq("paths come back relative and sorted",
    files, ["chapters/intro.tex", "main.tex", "refs.bib"]);
  check("the listing travelled through the share, not the console",
        guest.seen.some((c) => c.includes("> '/mnt/")));
}

console.log("\ndeleting");
{
  const emulator = fakeEmulator();
  const guest = scriptedGuest([], emulator);
  await remove(guest, { path: "old.tex" });
  check("rm -f the project file",
        guest.seen.some((c) => c.startsWith(`rm -f '/disk/${PROJECT_DIR}/old.tex'`)));
  let threw = null;
  try { await remove(guest, { path: "../escape" }); } catch (err) { threw = err; }
  check("and the same path rules apply", threw instanceof Error);
}

// ------------------------------------------------- names the shell would eat

console.log("\na file name with a space");
{
  // "Resume v0.11.tex" is a real project file, uploaded from a real disk, and
  // unquoted interpolation split it at the space: cp saw three words where two
  // paths were meant, the copy failed, and the upload surfaced it as a bare
  // "writing Resume v0.11.tex onto the disk failed". The name has to reach the
  // shell as one word.
  const bytes = new TextEncoder().encode("% rescued\n");
  const emulator = fakeEmulator();
  const guest = scriptedGuest([[/^mkdir .* && cp /, ""], [/^rm -f /, ""]], emulator);

  await write(guest, emulator, { path: "Resume v0.11.tex", bytes });
  const cp = guest.seen.find((c) => c.includes("cp "));
  check("the name reaches the shell as one quoted word",
        cp && cp.includes(`'/disk/${PROJECT_DIR}/Resume v0.11.tex'`), cp);

  const reader = scriptedGuest([
    [/^test -f /, ""],
    [/^cp /, (cmd) => { emulator.files.set(shareNameOf(cmd), bytes); return ""; }],
    [/^rm -f /, ""]
  ], emulator);
  eq("and reads back",
     new TextDecoder().decode(await read(reader, emulator, { path: "Resume v0.11.tex" })),
     "% rescued\n");

  await remove(guest, { path: "Resume v0.11.tex" });
  check("and deletes by the same rule",
        guest.seen.some((c) => c.startsWith(`rm -f '/disk/${PROJECT_DIR}/Resume v0.11.tex'`)),
        JSON.stringify(guest.seen));

  const quoter = scriptedGuest([[/^rm -f /, ""]], emulator);
  await remove(quoter, { path: "a'b.tex" });
  check("a quote in a name leaves and re-enters the shell's quoting",
        quoter.seen.some((c) => c.includes(`'/disk/${PROJECT_DIR}/a'\\''b.tex'`)),
        JSON.stringify(quoter.seen));

  for (const bad of ["a\nb.tex", "a\rb.tex", "a\tb.tex"]) {
    let threw = null;
    try { await write(guest, emulator, { path: bad, bytes }); } catch (err) { threw = err; }
    check(`refused a name with a control character: ${JSON.stringify(bad)}`, threw instanceof Error);
  }
}

// --------------------------------------------------------------- the profile

console.log("\nthe editor writes files as UTF-8 bytes");
{
  // textToBytes() is the terminal's encoder: it answers with a number[] and it
  // turns newlines into carriage returns, which is what pressing Enter sends
  // and poison in a .tex file. File bytes must come from TextEncoder instead.
  const source = readFileSync(new URL("../app/tex.js", import.meta.url), "utf8");
  check("app/tex.js does not route file contents through the terminal encoder",
        !/textToBytes/.test(source));
}

console.log("\nuploads reach the branch on their own");
{
  // An upload writes the files to the disk, but only a sync puts them on the
  // branch. Nothing else in the upload path schedules one, so the handler
  // must; a session that only added files and closed the tab would otherwise
  // lose them at the next boot, which rewrites the disk from the branch.
  // The folder picker, the file picker and a drop all hand their files to
  // one function, uploadEntries(), which is where the sync must be.
  const source = readFileSync(new URL("../app/tex.js", import.meta.url), "utf8");
  const upload = /\nasync function uploadEntries\(entries\) \{([\s\S]*?)\n\}\r?\n/.exec(source);
  check("the upload path schedules the sync that saves the files",
        !!upload && upload[1].includes("scheduleSync();"));
  const pickers = [...source.matchAll(/\$\("(addFilesInput|uploadFilesInput)"\)\.addEventListener\("change", \(event\) => \{([\s\S]*?)\n\}\);/g)];
  check("and both pickers go through it", pickers.length === 2 && pickers.every((m) => m[2].includes("uploadEntries(")),
        pickers.map((m) => m[1]).join(", "));
  check("as does a drop on the file list", /droppedEntries\([^)]*\);\s*\r?\n\s*uploadEntries\(/.test(source));
}

console.log("\nthe machine profile");
{
  eq("disk fits the measured install with room", PROFILE.diskMb >= 1024, true);
  eq("disk keeps margin under Chrome's ArrayBuffer ceiling (measured: 2046 ok, 2047 fails)",
        PROFILE.diskMb <= 1920, true);
  eq("chunk size is a power of two",
        (PROFILE.chunkSize & (PROFILE.chunkSize - 1)) === 0, true);
  eq("memory holds a warm pdflatex pass", PROFILE.ramMb >= 1024, true);
  eq("job names take the ordinary ones", checkJob("main"), "main");
  eq("job names take dashes", checkJob("paper-1"), "paper-1");
  // The names users actually pick: a space and a dot were both refused until
  // the command quoting existed, and a measured guest run compiles them.
  eq("job names take spaces and dots", checkJob("Resume v0.2"), "Resume v0.2");
  for (const bad of ["a/b", "a;rm -rf /", "main.tex", "-option", "a\nb", ""]) {
    let threw = null;
    try { checkJob(bad); } catch (err) { threw = err; }
    check(`job name refused: ${JSON.stringify(bad) || "(empty)"}`, threw instanceof Error);
  }
}

console.log("\nmany writes and removals in one command");
// A guest that runs apply()'s script against an in-memory disk: it reads
// the script out of the share and carries out the line shapes the script is
// made of -- the unpack through untar(), the archive's reader -- so what is
// checked is the disk afterwards, not text. The real guest's busybox ran the
// same scripts (long and UTF-8 names, overwrites, -m's nanosecond mtime).
const words = (line) => [...line.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replace(/'\\''/g, "'"));
const applyGuest = (disk, emulator, { failOn = null } = {}) => scriptedGuest([
  [/^sh '\/mnt\/apply-/, (cmd) => {
    const script = new TextDecoder().decode(emulator.files.get(shareNameOf(cmd)));
    for (const line of script.split("\n").filter(Boolean)) {
      if (line === "set -e" || line.startsWith("mkdir -p ")) continue;
      const tarred = line.match(/^tar -x -m -o -f '\/mnt\/([^']+)' -C ('.*')$/);
      if (tarred) {
        const [root] = words(tarred[2]);
        for (const [path, bytes] of untar(emulator.files.get(tarred[1]))) {
          if (failOn && path.includes(failOn)) return [`tar: can't open '${path}': Read-only file system`, 1];
          disk.set(`${root}/${path}`, bytes);
        }
      } else if (line.startsWith("rm -f ")) disk.delete(words(line)[0]);
      else return [`sh: unknown line ${line}`, 2];
    }
    return "";
  }],
  [/^rm -f '\/mnt\//, (cmd) => { emulator.files.delete(shareNameOf(cmd)); return ""; }]
], emulator);
const enc = (s) => new TextEncoder().encode(s);

{
  const disk = new Map([
    ["/disk/project/main.tex", enc("old")],
    ["/disk/project/gone.tex", enc("x")],
    ["/disk/project/ch/old.tex", enc("y")]
  ]);
  const emulator = fakeEmulator();
  const guest = applyGuest(disk, emulator);
  const result = await apply(guest, emulator, {
    writes: [
      { path: "main.tex", bytes: enc("restored") },
      { path: "ch/intro.tex", bytes: enc("chapter") },
      { path: "it's a file.tex", bytes: enc("quoted") },
      { path: "empty.tex", bytes: new Uint8Array(0) }
    ],
    removes: ["gone.tex", "ch/old.tex"]
  });
  eq("it reports what it did", result, { written: 4, removed: 2 });
  const work = guest.seen.filter((c) => !c.startsWith("rm -f '/mnt/"));
  eq("one guest command for six changes", work.length, 1);
  eq("the files have the version's bytes",
     ["main.tex", "ch/intro.tex", "it's a file.tex"].map((p) => new TextDecoder().decode(disk.get(`/disk/project/${p}`))),
     ["restored", "chapter", "quoted"]);
  check("an empty file arrives through the archive",
        disk.get("/disk/project/empty.tex")?.length === 0);
  check("the removed files are gone", !disk.has("/disk/project/gone.tex") && !disk.has("/disk/project/ch/old.tex"));
  eq("and the share holds nothing afterwards", [...emulator.files.keys()], []);
  check("the console only saw short commands", guest.seen.every((c) => c.length < 200));
}
{
  const emulator = fakeEmulator();
  const guest = applyGuest(new Map(), emulator, { failOn: "b.tex" });
  let error = null;
  try {
    await apply(guest, emulator, { writes: [
      { path: "a.tex", bytes: new TextEncoder().encode("a") },
      { path: "b.tex", bytes: new TextEncoder().encode("b") }
    ] });
  } catch (err) { error = err; }
  check("a failing script is a MountError", error instanceof MountError && error.reason === UNKNOWN, error && error.message);
  check("that carries the guest's words", error && /Read-only file system/.test(error.output || error.message), error && error.output);
  eq("and its shares are dropped all the same", [...emulator.files.keys()], []);
}
{
  const emulator = fakeEmulator();
  const guest = applyGuest(new Map(), emulator);
  let error = null;
  try {
    await apply(guest, emulator, { writes: [{ path: "ok.tex", bytes: new Uint8Array([1]) }], removes: ["../escape"] });
  } catch (err) { error = err; }
  check("a path leaving the project is refused", error instanceof Error, error && error.message);
  eq("before the guest or the share is touched", [guest.seen.length, emulator.files.size], [0, 0]);
  eq("and nothing to do is no command at all", [await apply(guest, emulator, {}), guest.seen.length], [{ written: 0, removed: 0 }, 0]);
}

console.log("\nthe archive apply() unpacks");
{
  const long = "deep/" + "x".repeat(120) + "/" + "y".repeat(120) + "/long.tex";
  const files = [
    { path: "main.tex", bytes: enc("hello") },
    { path: "ch/intro.tex", bytes: enc("a".repeat(513)) },
    { path: long, bytes: enc("long") },
    { path: "résumé ü.tex", bytes: enc("utf8") },
    { path: "empty.tex", bytes: new Uint8Array(0) }
  ];
  const archive = tar(files, { mtime: 1700000000 });
  eq("it is whole 512-byte blocks", archive.length % 512, 0);
  const back = untar(archive);
  eq("every file reads back under its path", [...back.keys()], files.map((f) => f.path));
  check("with its bytes", files.every((f) => new TextDecoder().decode(back.get(f.path)) === new TextDecoder().decode(f.bytes)));
  // A header's checksum is the sum of its bytes with the checksum field as
  // spaces; busybox refuses an entry whose sum is wrong.
  const header = archive.subarray(0, 512);
  let sum = 0;
  header.forEach((b, i) => { sum += i >= 148 && i < 156 ? 32 : b; });
  eq("the header checksum is right", parseInt(new TextDecoder().decode(header.subarray(148, 154)), 8), sum);
  eq("and the mode is 0644", new TextDecoder().decode(header.subarray(100, 107)), "0000644");
  eq("the given mtime is in the header", parseInt(new TextDecoder().decode(header.subarray(136, 147)), 8), 1700000000);
  check("a path over 100 bytes rides a GNU long-name entry",
        new TextDecoder().decode(archive).includes("././@LongLink") && long.length > 100);
}

// ------------------------------------------------------ the machine's TeX tree

console.log("\nfiles from the machine's own TeX tree, by name");
{
  // The guest plays the script: kpsewhich finds what its tree has, and the
  // archive carries those files under their paths on the disk.
  const tree = {
    "usr/share/texmf-dist/tex/latex/algorithms/algorithm.sty": "\\ProvidesPackage{algorithm}\n",
    "usr/share/texmf-dist/bibtex/bst/ieeetran/IEEEtran.bst": "ENTRY {} {} {}\n"
  };
  const emulator = fakeEmulator();
  // Without v86's fs9p the share files are dropped by a guest rm, played here.
  const rm = [/^rm -f '\/mnt\//, (bare) => { emulator.files.delete(shareNameOf(bare)); return ["", 0]; }];
  const guest = scriptedGuest([[/^sh '\/mnt\/tree-/, (bare) => {
    const [, names, , out] = [...bare.matchAll(/'([^']*)'/g)].map((m) => m[1]).slice(1);
    const asked = new TextDecoder().decode(emulator.files.get(names.slice("/mnt/".length))).split("\n").filter(Boolean);
    const found = Object.entries(tree).filter(([path]) => asked.includes(path.split("/").pop()));
    emulator.files.set(out.slice("/mnt/".length), tar(found.map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))));
    return ["", 0];
  }], rm], emulator);
  const found = await treeFiles(guest, emulator, ["algorithm.sty", "IEEEtran.bst", "missing.sty", "algorithm.sty", "../escape.sty", "-option"]);
  eq("each name the tree has comes back by its name", [...found.keys()].sort(), ["IEEEtran.bst", "algorithm.sty"]);
  eq("with its bytes", new TextDecoder().decode(found.get("algorithm.sty")), "\\ProvidesPackage{algorithm}\n");
  eq("in one guest command", guest.seen.filter((c) => /^sh '\/mnt\/tree-/.test(c)).length, 1);
  check("the share holds nothing afterwards", [...emulator.files.keys()].every((name) => !/^(names|paths|out|tree)-/.test(name)),
        JSON.stringify([...emulator.files.keys()]));
  const sent = guest.seen.length;
  eq("no file names, no command", (await treeFiles(guest, emulator, ["../x.sty"])).size, 0);
  eq("and none was sent", guest.seen.length, sent);
}
{
  // The names list itself, caught before the share is cleared.
  const emulator = fakeEmulator();
  let list = null;
  const guest = scriptedGuest([[/^sh '\/mnt\/tree-/, (bare) => {
    const quoted = [...bare.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    list = new TextDecoder().decode(emulator.files.get(quoted[2].slice("/mnt/".length)));
    emulator.files.set(quoted[4].slice("/mnt/".length), tar([]));
    return ["", 0];
  }]], emulator);
  await treeFiles(guest, emulator, ["algorithm.sty", "../escape.sty", "-option", "a b.sty", "algorithm.sty", "IEEEtran.bst"]);
  eq("only file names reach kpsewhich, each once", list, "algorithm.sty\nIEEEtran.bst\n");
  check("looked up as pdflatex would by default, file by file",
        / pdflatex 0 2>\/dev\/null; true$/.test(guest.seen.filter((c) => /^sh '\/mnt\/tree-/.test(c)).at(-1)), guest.seen.at(-1));
  await treeFiles(guest, emulator, ["fontspec.cfg"], { progname: "xelatex", packages: true });
  check("and as xelatex for the XeLaTeX lane, whose search path differs, packages whole",
        / xelatex 1 2>\/dev\/null; true$/.test(guest.seen.filter((c) => /^sh '\/mnt\/tree-/.test(c)).at(-1)), guest.seen.at(-1));
  const sent = guest.seen.length;
  let refused = null;
  try { await treeFiles(guest, emulator, ["x.sty"], { progname: "x; rm -rf /" }); } catch (err) { refused = err; }
  check("an engine name that is not one is refused before any command", refused && guest.seen.length === sent,
        refused && refused.message);
}
{
  // The script itself, through a real shell: chroot and kpsewhich are stub
  // programs (chroot runs the command in the root it is given; kpsewhich
  // prints, for each name, the absolute path of the first file of that name
  // under the root's texmf-dist), the share and the disk scratch directories.
  // On stdin, as in the other suites: an MSYS shell halves -c's backslashes.
  const shell = [process.env.RRD_SH, "sh", "bash", "dash"].filter(Boolean).find((sh) => {
    const probe = spawnSync(sh, ["-c", "command -v tar >/dev/null && command -v find >/dev/null && echo ok"], { encoding: "utf8" });
    return !probe.error && /ok\s*$/.test(String(probe.stdout));
  });
  if (!shell) {
    console.log("  SKIP  no POSIX shell with tar and find here to run the tree script on");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rrd-tree-"));
    try {
      const put = (path, text, mode) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
        if (mode) chmodSync(join(dir, path), mode);
      };
      put("bin/chroot", '#!/bin/sh\ncd "$1" || exit 1\nshift\nexec "$@"\n', 0o755);
      // The program name picks the tree: tex/xelatex is searched only as xelatex.
      put("bin/kpsewhich", '#!/bin/sh\nskip=tex/xelatex\nfor f in "$@"; do\n  case "$f" in -progname=xelatex) skip=; continue;; -*) continue;; esac\n' +
        '  p=$(find usr/share/texmf-dist -type f -name "$f" 2>/dev/null | grep -v "${skip:-^$}" | head -n 1)\n  [ -n "$p" ] && echo "/$p"\ndone\ntrue\n', 0o755);
      put("disk/usr/share/texmf-dist/tex/xelatex/xltxtra/xltxtra.sty", "\\ProvidesPackage{xltxtra}\n");
      put("disk/usr/share/texmf-dist/tex/latex/tcolorbox/tcolorbox.sty", "\\ProvidesPackage{tcolorbox}\n");
      put("disk/usr/share/texmf-dist/tex/latex/tcolorbox/tcbraster.code.tex", "% raster\n");
      put("disk/usr/share/texmf-dist/tex/latex/tcolorbox/art/blueshade.png", "PNG");
      put("disk/usr/share/texmf-dist/tex/latex/xcolor/xcolor.sty", "\\ProvidesPackage{xcolor}\n");
      put("disk/usr/share/texmf-dist/tex/latex/xcolor/svgnam.def", "% svg names\n");
      put("disk/usr/share/texmf-dist/tex/latex/algorithms/algorithm.sty", "\\ProvidesPackage{algorithm}\n");
      put("disk/usr/share/texmf-dist/bibtex/bst/ieeetran/IEEEtran.bst", "ENTRY {} {} {}\n");
      mkdirSync(join(dir, "mnt"), { recursive: true });
      const emulator = {
        create_file: async (name, bytes) => writeFileSync(join(dir, "mnt", name), bytes),
        read_file: async (name) => {
          if (!existsSync(join(dir, "mnt", name))) throw new Error("File not found");
          return new Uint8Array(readFileSync(join(dir, "mnt", name)));
        }
      };
      const run = async (command) => spawnSync(shell, [], {
        cwd: dir, encoding: "utf8",
        input: `PATH="$(pwd)/bin:$PATH"; export PATH\n` +
          command.replaceAll("'/mnt/", "'./mnt/").replaceAll("'/disk'", "'./disk'") + "\n"
      }).stdout;
      const found = await treeFiles(run, emulator, ["algorithm.sty", "IEEEtran.bst", "missing.sty"]);
      eq("a real shell finds what the tree has", [...found.keys()].sort(), ["IEEEtran.bst", "algorithm.sty"]);
      eq("and reads it whole", new TextDecoder().decode(found.get("IEEEtran.bst")), "ENTRY {} {} {}\n");
      eq("and the share is empty again", readdirSync(join(dir, "mnt")), []);
      eq("a tree with none of them gives nothing, and no error", (await treeFiles(run, emulator, ["missing.sty"])).size, 0);
      eq("a XeTeX-only file is not found as pdflatex", (await treeFiles(run, emulator, ["xltxtra.sty"])).size, 0);
      eq("and is as xelatex", [...(await treeFiles(run, emulator, ["xltxtra.sty"], { progname: "xelatex" })).keys()], ["xltxtra.sty"]);
      eq("a package's main file brings its directory, subdirectories and all",
         [...(await treeFiles(run, emulator, ["tcolorbox.sty"], { packages: true })).keys()].sort(),
         ["blueshade.png", "tcbraster.code.tex", "tcolorbox.sty"]);
      eq("and so does any file of a package: the package comes whole, in one version",
         [...(await treeFiles(run, emulator, ["svgnam.def"], { packages: true })).keys()].sort(), ["svgnam.def", "xcolor.sty"]);
      eq("and nothing comes with a file unless asked to",
         [...(await treeFiles(run, emulator, ["tcolorbox.sty"])).keys()], ["tcolorbox.sty"]);
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }
  }
}

// ------------------------------------------- a container, unpacked in memory

console.log("\na TeX Live container unpacked in memory, never installed");
{
  // The guest plays the script: the archive it leaves holds the package's
  // files under their container paths.
  const emulator = fakeEmulator();
  const rm = [/^rm -f '\/mnt\//, (bare) => { emulator.files.delete(shareNameOf(bare)); return ["", 0]; }];
  let args = null;
  const guest = scriptedGuest([[/^sh '\/mnt\/unpack-/, (bare) => {
    args = [...bare.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    emulator.files.set(args[4].slice("/mnt/".length), tar([
      { path: "./tex/latex/lato/lato.sty", bytes: new TextEncoder().encode("\\ProvidesPackage{lato}\n") },
      { path: "./fonts/type1/typoland/lato/Lato-Light.pfb", bytes: new Uint8Array([0x80, 1]) },
      { path: "./fonts/map/dvips/lato/lato.map", bytes: new TextEncoder().encode("Lato-Light ...\n") }
    ]));
    return ["", 0];
  }], rm], emulator);
  const container = new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
  const files = await containerFiles(guest, emulator, { file: "lato.tar.xz", bytes: container });
  eq("every file comes back by its name", [...files.keys()].sort(), ["Lato-Light.pfb", "lato.map", "lato.sty"]);
  eq("the guest is told the disk, the container, its copy in the share and where to write",
     [args[1], args[2], args[3].startsWith("/mnt/in-"), args[4].startsWith("/mnt/out-")], ["/disk", "lato.tar.xz", true, true]);
  eq("in one guest command", guest.seen.filter((c) => /^sh '\/mnt\/unpack-/.test(c)).length, 1);
  check("and the share is clear afterwards", [...emulator.files.keys()].every((name) => !/^(in|out|unpack)-/.test(name)),
        JSON.stringify([...emulator.files.keys()]));

  await containerFiles(guest, emulator, { file: "lato.tar.xz", bytes: null });
  eq("with no bytes, the disk's own cached copy is used", args[3], "");

  let refused = null;
  try { await containerFiles(guest, emulator, { file: "../escape.tar.xz", bytes: container }); } catch (err) { refused = err; }
  check("a name that is not a container is refused before any command", refused instanceof Error && !(refused instanceof MountError));
  const failing = scriptedGuest([[/^sh '\/mnt\/unpack-/, ["no tmpfs over /disk/run", 3]], rm], emulator);
  let failure = null;
  try { await containerFiles(failing, emulator, { file: "lato.tar.xz", bytes: container }); } catch (err) { failure = err; }
  check("a guest that cannot unpack it is a MountError with its words",
        failure instanceof MountError && /no tmpfs/.test(failure.output || ""), failure && failure.message);
}
{
  // The script itself, through a real shell: mount and chroot are stub
  // programs -- mount reports a tmpfs over the disk's /run when told to;
  // chroot runs the command in the root it is given, its absolute /run made
  // the root's own -- and xz and tar are the host's, on a real .tar.xz.
  const shell = [process.env.RRD_SH, "sh", "bash", "dash"].filter(Boolean).find((sh) => {
    const probe = spawnSync(sh, ["-c", "command -v xz >/dev/null && command -v tar >/dev/null && echo ok"], { encoding: "utf8" });
    return !probe.error && /ok\s*$/.test(String(probe.stdout));
  });
  if (!shell) {
    console.log("  SKIP  no POSIX shell with xz and tar here to run the unpack script on");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rrd-unpack-"));
    try {
      const put = (path, text, mode) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
        if (mode) chmodSync(join(dir, path), mode);
      };
      put("bin/mount", '#!/bin/sh\n[ -n "$TMPFS" ] && echo "tmpfs on $TMPFS/run type tmpfs (rw)"\ntrue\n', 0o755);
      put("bin/chroot", '#!/bin/sh\nroot=$(cd "$1" && pwd) || exit 1\nshift; shift; shift\n' +
        'exec /bin/sh -c "$(printf "%s" "$1" | sed "s|/run/|$root/run/|g")"\n', 0o755);
      put("pkg/tex/latex/lato/lato.sty", "\\ProvidesPackage{lato}\n");
      put("pkg/fonts/map/dvips/lato/lato.map", "Lato-Light ...\n");
      put("pkg/tlpkg/tlpobj/lato.tlpobj", "name lato\n");
      mkdirSync(join(dir, "disk", "run"), { recursive: true });
      mkdirSync(join(dir, "mnt"), { recursive: true });
      const made = spawnSync(shell, [], { cwd: dir, encoding: "utf8", input: "cd pkg && tar -cf - tex fonts tlpkg | xz -c > ../lato.tar.xz\n" });
      check("the fixture container is built", made.status === 0 && existsSync(join(dir, "lato.tar.xz")), made.stderr);
      const container = new Uint8Array(readFileSync(join(dir, "lato.tar.xz")));
      const emulator = {
        create_file: async (name, bytes) => writeFileSync(join(dir, "mnt", name), bytes),
        read_file: async (name) => {
          if (!existsSync(join(dir, "mnt", name))) throw new Error("File not found");
          return new Uint8Array(readFileSync(join(dir, "mnt", name)));
        }
      };
      // Absolute, as on the guest: the script changes directory before it
      // writes its archive. '/mnt/x' becomes ''"$R"'/mnt/x', the scratch
      // directory's own path, in the shell's form.
      const run = (tmpfs) => async (command) => spawnSync(shell, [], {
        cwd: dir, encoding: "utf8",
        input: `R=$(pwd); PATH="$R/bin:$PATH"; export PATH; ${tmpfs ? "TMPFS=$R/disk; export TMPFS" : "unset TMPFS"}\n` +
          command.replaceAll("'/mnt/", `''"$R"'/mnt/`).replaceAll("'/disk'", `''"$R"'/disk'`) + "\n"
      }).stdout;
      const files = await containerFiles(run(true), emulator, { file: "lato.tar.xz", bytes: container });
      eq("a real shell unpacks the package, its metadata left out", [...files.keys()].sort(), ["lato.map", "lato.sty"]);
      eq("whole", new TextDecoder().decode(files.get("lato.sty")), "\\ProvidesPackage{lato}\n");
      eq("and the tmpfs is empty again", readdirSync(join(dir, "disk", "run")), []);
      let refused = null;
      try { await containerFiles(run(false), emulator, { file: "lato.tar.xz", bytes: container }); } catch (err) { refused = err; }
      check("without a tmpfs over /run it unpacks nothing", refused instanceof MountError && /no tmpfs/.test(refused.output || ""),
            refused && refused.output);
      eq("and leaves nothing on the disk", readdirSync(join(dir, "disk", "run")), []);
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }
  }
}

// ------------------------------------- the programs a compile ran, on the machine

console.log("\nwhat the machine has of the programs a document runs");
{
  // The guest plays the script: its answer, one tab-separated line a name.
  const emulator = fakeEmulator();
  let args = null;
  let inner = null;
  const answer = [
    "latexminted\t\t/usr/share/texmf-dist/scripts/minted/latexminted.py\tpython3\t0",
    "kpsewhich\t/usr/bin/kpsewhich\t\t\t",
    "unasked\t/usr/bin/unasked\t\t\t",
    "garbled line"
  ].join("\n") + "\n";
  const guest = scriptedGuest([[/^sh '\/mnt\/script-/, (bare) => {
    args = [...bare.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    inner = new TextDecoder().decode(emulator.files.get(args.find((a) => a.startsWith("/mnt/in-")).slice("/mnt/".length)));
    emulator.files.set(args.find((a) => a.startsWith("/mnt/out-")).slice("/mnt/".length), new TextEncoder().encode(answer));
    return ["", 0];
  }]], emulator);
  const found = await shellPrograms(guest, emulator, ["latexminted", "kpsewhich", "latexminted", "-rf", "a b", "../x"]);
  eq("each name the machine answered for, once, and nothing it was not asked",
     found.map((f) => [f.program, f.path, f.script, f.interpreter, f.interpreterFound]),
     [["latexminted", null, "/usr/share/texmf-dist/scripts/minted/latexminted.py", "python3", false],
      ["kpsewhich", "/usr/bin/kpsewhich", null, null, null]]);
  eq("only program names are asked, after the disk", args.slice(1, 4), ["/disk", "latexminted", "kpsewhich"]);
  check("the script inside the chroot arrives on stdin", /for p in "\$@"; do/.test(inner || ""), inner);
  eq("in one guest command", guest.seen.filter((c) => /^sh '\/mnt\/script-/.test(c)).length, 1);
  const sent = guest.seen.length;
  eq("no program names, no command", await shellPrograms(guest, emulator, ["-x", ""]), []);
  eq("and none was sent", guest.seen.length, sent);
  const silent = scriptedGuest([[/^sh '\/mnt\/script-/, ["", 0]]], fakeEmulator());
  eq("a machine that could not be asked answers nothing", await shellPrograms(silent, fakeEmulator(), ["latexminted"]), []);
}
{
  // The script through a real shell: chroot runs the shell it is given in
  // place, kpsewhich names a tree beside it. Each kind of answer once -- a
  // command with its interpreter, one without, a command found only as a
  // TeX Live script, a builtin, and a name with nothing.
  const shell = [process.env.RRD_SH, "sh", "bash", "dash"].filter(Boolean).find((sh) => {
    const probe = spawnSync(sh, ["-c", "command -v find >/dev/null && command -v head >/dev/null && echo ok"], { encoding: "utf8" });
    return !probe.error && /ok\s*$/.test(String(probe.stdout));
  });
  if (!shell) {
    console.log("  SKIP  no POSIX shell with find and head here to run the programs script on");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "rrd-programs-"));
    try {
      const put = (path, text, mode) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
        if (mode) chmodSync(join(dir, path), mode);
      };
      put("bin/chroot", '#!/bin/sh\nshift\nexec "$@"\n', 0o755);
      put("bin/kpsewhich", '#!/bin/sh\n[ "$1" = -var-value ] && [ "$2" = TEXMFDIST ] && echo "$R/tree"\ntrue\n', 0o755);
      put("progs/shprog", "#!/bin/sh\necho hi\n", 0o755);
      put("progs/pyprog", "#!/usr/bin/env rrd-no-such-python\nprint(1)\n", 0o755);
      put("progs/optprog", "#!/usr/bin/env -S rrd-no-such-lua -x\n", 0o755);
      put("tree/scripts/minted/latexminted.py", "#!/usr/bin/env rrd-no-such-python\n");
      put("tree/scripts/foo/foo.lua", "#!/usr/bin/env sh\n");
      mkdirSync(join(dir, "mnt"), { recursive: true });
      const emulator = {
        create_file: async (name, bytes) => writeFileSync(join(dir, "mnt", name), bytes),
        read_file: async (name) => {
          if (!existsSync(join(dir, "mnt", name))) throw new Error("File not found");
          return new Uint8Array(readFileSync(join(dir, "mnt", name)));
        }
      };
      const run = async (command) => spawnSync(shell, [], {
        cwd: dir, encoding: "utf8",
        input: `R=$(pwd); export R; PATH="$R/progs:$R/bin:$PATH"; export PATH\n` +
          command.replaceAll("'/mnt/", `''"$R"'/mnt/`) + "\n"
      }).stdout;
      const found = new Map((await shellPrograms(run, emulator,
        ["shprog", "pyprog", "optprog", "latexminted", "foo", "cd", "rrd-nothing-here"])).map((f) => [f.program, f]));
      const shape = (name) => {
        const f = found.get(name);
        return f && [Boolean(f.path), f.script ? f.script.replace(/^.*\/tree\//, "tree/") : null, f.interpreter, f.interpreterFound];
      };
      eq("a command whose interpreter is there", shape("shprog"), [true, null, "/bin/sh", true]);
      eq("a command whose interpreter is not, by env", shape("pyprog"), [true, null, "rrd-no-such-python", false]);
      eq("env's own options are skipped", shape("optprog"), [true, null, "rrd-no-such-lua", false]);
      eq("no command, but TeX Live's script, and its interpreter missing",
         shape("latexminted"), [false, "tree/scripts/minted/latexminted.py", "rrd-no-such-python", false]);
      eq("a script found by its stem, its interpreter there", shape("foo"), [false, "tree/scripts/foo/foo.lua", "sh", true]);
      eq("a builtin is there, with no #! line to read", [found.get("cd")?.path, found.get("cd")?.interpreter], ["cd", null]);
      eq("and a name with nothing is nothing", shape("rrd-nothing-here"), [false, null, null, null]);
      eq("the share is empty again", readdirSync(join(dir, "mnt")), []);
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
