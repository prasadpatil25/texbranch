// Tests for the workspace operations that a shell, not a script, decides.
//
// test-tex-files.mjs checks the shape of the commands files.js sends. For
// these the semantics are the point: whether `test ! -e` keeps a rename from
// moving a file *into* an existing folder, whether a scan sees a file
// rewritten within the same second, whether a name with spaces survives a
// `find -exec stat` line. So the commands run in a real POSIX shell against a
// temporary directory standing in for /disk, with a second one standing in
// for the 9p share. The guest's busybox 1.35.0 prints the same `stat -c '%s
// %y %n'` shape as GNU stat (checked by hand against the vendored binary;
// its output is a fixture below). Without a shell the suite says so and
// skips, like test-fake-github.mjs.
//
// Run with: node src/test-tex-workspace.mjs

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scan, parseScan, create, rename, removeDir, remove, PROJECT_DIR } from "./tex/files.js";
import { guestChanges } from "./tex/editing.js";
import { findShell } from "../tools/fake-github.mjs";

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
async function refuses(name, promise, pattern) {
  try { await promise; check(name, false, "it did not refuse"); }
  catch (err) { check(name, pattern.test(err.message), err.message); }
}

// ------------------------------------------------------- the busybox fixture

console.log("\nreading a scan the way busybox writes it");
{
  // Captured from the guest's own busybox (vendor/busybox/busybox-1.35.0-i686):
  //   find <root> -type f -exec stat -c '%s %y %n' {} +
  const root = "/disk/project";
  const text =
    "3 2026-10-18 16:12:30.839087259 +0000 /disk/project/a.tex\n" +
    "2 2026-10-18 16:12:30.839087259 +0000 /disk/project/sub dir/b c.tex\n" +
    "find: /disk/project/x: Permission denied\n";
  const files = parseScan(text, root);
  eq("paths come back project-relative, spaces intact", [...files.keys()], ["a.tex", "sub dir/b c.tex"]);
  eq("the signature is the size and the nanosecond time",
     files.get("a.tex"), "3 2026-10-18 16:12:30.839087259 +0000");
  check("a stray error line is not a file", ![...files.keys()].some((k) => k.includes("denied")));
}

/**
 * A shell whose exit statuses can be believed. The refusals under test are
 * exit statuses, and Windows' System32 bash.exe -- the WSL launcher, which is
 * what a PowerShell node finds as "bash" -- answers `false; echo rc=$?` with
 * rc=0: the `$?` is expanded before the command runs. Git Bash's sh is tried
 * by its install path for the same PowerShell, which has no `sh` on PATH.
 */
function honestShell() {
  const candidates = [process.env.RRD_SH, "sh", "C:/Program Files/Git/bin/sh.exe", findShell()];
  for (const shell of candidates.filter(Boolean)) {
    const probe = spawnSync(shell, ["-c", "false; echo rc=$?"], { encoding: "utf8" });
    if (!probe.error && probe.stdout.trim() === "rc=1") return shell;
  }
  return null;
}

const shell = honestShell();
if (!shell) {
  console.log("\nSKIPPED the shell-backed blocks: no POSIX shell on this host reports exit statuses faithfully.");
  finish();
} else {
  await shellBacked();
  finish();
}

async function shellBacked() {
  const base = mkdtempSync(join(tmpdir(), "rrd-workspace-")).replace(/\\/g, "/");
  // Node writes and reads at `base`; the shell may know it by another name.
  // Git Bash takes C:/... as it is, but the shell Windows node finds first is
  // often WSL's bash, which sees the same directory as /mnt/c/....
  const reach = [base, base.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`)]
    .find((p) => spawnSync(shell, ["-c", `test -d '${p}'`]).status === 0);
  if (!reach) {
    console.log(`\nSKIPPED the shell-backed blocks: ${shell} cannot see ${base}.`);
    rmSync(base, { recursive: true, force: true });
    return;
  }
  const mountpoint = `${reach}/disk`;
  const transfer = `${reach}/mnt`;
  mkdirSync(`${base}/disk/${PROJECT_DIR}`, { recursive: true });
  mkdirSync(`${base}/mnt`, { recursive: true });
  const project = `${base}/disk/${PROJECT_DIR}`;

  // The runner contract: the command (with its rc marker) goes to a shell,
  // and what comes back is its output.
  const run = async (command) => {
    const result = spawnSync(shell, ["-c", command], { encoding: "utf8" });
    return `${result.stdout}${result.stderr}`;
  };
  // The share: what the guest wrote into /mnt is what read_file answers.
  const emulator = {
    read_file: async (name) => {
      const path = `${base}/mnt/${name}`;
      if (!existsSync(path)) throw new Error("File not found");
      const bytes = new Uint8Array(readFileSync(path));
      if (!bytes.length) throw new Error("File not found");
      return bytes;
    }
  };
  const opts = { mountpoint, transfer };
  const put = (path, text) => {
    mkdirSync(join(project, path, ".."), { recursive: true });
    writeFileSync(join(project, path), text);
  };

  try {
    console.log("\nscanning the workspace in a real shell");
    put("main.tex", "\\documentclass{article}\n");
    put("chapters/intro one.tex", "Intro\n");
    const first = await scan(run, emulator, opts);
    eq("every file, nested and spaced", [...first.keys()].sort(), ["chapters/intro one.tex", "main.tex"]);

    // Same size, same second: only the nanoseconds can tell this apart, which
    // is why the probe is stat %y and not find -newer.
    put("main.tex", "\\documentclass{articlE}\n");
    const second = await scan(run, emulator, opts);
    check("a same-size rewrite in the same second still changes the signature",
          first.get("main.tex") !== second.get("main.tex"),
          `${first.get("main.tex")} vs ${second.get("main.tex")}`);
    check("the share copy of the scan is cleaned up",
          !spawnSync(shell, ["-c", `ls '${transfer}'`], { encoding: "utf8" }).stdout.trim());

    // One command on a disk that has its project, where a mkdir -p went first
    // on every scan; a blank disk's first look makes the directory and asks again.
    const counted = [];
    // The share's cleanup is the emulator's own in the page (fs9p.DeleteNode);
    // this emulator has none, so its rm is not counted.
    const counting = async (command) => {
      if (!command.startsWith(`rm -f '${transfer}/`)) counted.push(command);
      return run(command);
    };
    await scan(counting, emulator, opts);
    eq("a scan of a disk with its project is one guest command", counted.length, 1);
    check("and that command makes nothing", !/mkdir/.test(counted[0]), counted[0]);
    const bare = { mountpoint: `${reach}/blank-disk`, transfer };
    counted.length = 0;
    const empty = await scan(counting, emulator, bare);
    eq("a disk without one is scanned empty", empty.size, 0);
    check("after the directory is made and the find asked again",
          counted.length === 2 && /^mkdir -p /.test(counted[1]) && existsSync(`${base}/blank-disk/${PROJECT_DIR}`),
          JSON.stringify(counted));

    console.log("\nwhat a compile and a terminal leave behind");
    {
      const index = new Map([["main.tex", "id1"], ["chapters/intro one.tex", "id2"]]);
      const before = await scan(run, emulator, opts);
      // A compile: build outputs, the document's own PDF, an xref file, and
      // pdfa.xmpi. A terminal: a figure generated, a chapter removed.
      for (const out of ["main.aux", "main.log", "main.synctex.gz", "main.pdf", "main.thm"]) put(out, "x");
      put("xref-S.tex", "\\def\\x{}\n");
      put("pdfa.xmpi", "<x/>\n");
      put("figures/plot.pdf", "%PDF-1.5\n");
      await remove(run, { path: "chapters/intro one.tex", mountpoint });
      const after = await scan(run, emulator, opts);
      const changes = guestChanges(before, after, { index });
      eq("the sources the guest wrote are picked up; build outputs and main.pdf are not",
         changes.changed, ["figures/plot.pdf", "pdfa.xmpi", "xref-S.tex"]);
      eq("and the removed chapter is named", changes.removed, ["chapters/intro one.tex"]);

      const tracked = guestChanges(before, after, { index: new Map([...index, ["main.pdf", "id3"]]) });
      check("a main.pdf the branch already tracks is followed like any file",
            tracked.changed.includes("main.pdf"));
    }

    console.log("\ncreating, renaming and deleting in a real shell");
    await create(run, { path: "notes/new file.tex", mountpoint });
    check("create makes the folders and an empty file",
          existsSync(join(project, "notes/new file.tex")) && readFileSync(join(project, "notes/new file.tex")).length === 0);
    await refuses("create refuses a file that exists",
                  create(run, { path: "main.tex", mountpoint }), /exists/);
    eq("and leaves it untouched", readFileSync(join(project, "main.tex"), "utf8"), "\\documentclass{articlE}\n");

    await rename(run, { from: "notes/new file.tex", to: "notes/renamed.tex", mountpoint });
    check("a file rename moves it", existsSync(join(project, "notes/renamed.tex")) &&
                                    !existsSync(join(project, "notes/new file.tex")));
    await rename(run, { from: "notes", to: "parts/notes", mountpoint });
    check("a folder rename moves the folder, making the parent",
          existsSync(join(project, "parts/notes/renamed.tex")) && !existsSync(join(project, "notes")));

    // mv onto an existing directory moves *into* it; a rename must refuse.
    put("figures/keep.txt", "keep\n");
    await refuses("a rename onto an existing folder refuses",
                  rename(run, { from: "parts", to: "figures", mountpoint }), /taken/);
    check("instead of moving the folder inside it", !existsSync(join(project, "figures/parts")));
    await refuses("a rename onto an existing file refuses",
                  rename(run, { from: "xref-S.tex", to: "main.tex", mountpoint }), /taken/);
    eq("and the file it would have replaced survives",
       readFileSync(join(project, "main.tex"), "utf8"), "\\documentclass{articlE}\n");
    await refuses("a rename of nothing refuses",
                  rename(run, { from: "ghost.tex", to: "spirit.tex", mountpoint }), /failed/);

    await removeDir(run, { path: "parts", mountpoint });
    check("a folder delete removes everything under it", !existsSync(join(project, "parts")));
    await refuses("the project itself cannot be deleted",
                  removeDir(run, { path: ".", mountpoint }), /project itself/);
    await refuses("nor climbed out of", removeDir(run, { path: "../x", mountpoint }), /climbs/);
    check("and the project is still there", existsSync(join(project, "main.tex")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
}
