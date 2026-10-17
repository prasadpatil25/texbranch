// Phase 0: how long does pdflatex take inside the v86 guest?
//
// The gate for the whole editor project. The machine boots headless in Node on
// a blank 2 GiB disk, Alpine plus the TeX Live closure from prepare.mjs goes on
// it through the same 9p-then-apk path the browser app uses, and then two
// workloads are timed: a one-page document, and this repository's own paper
// through the full pdflatex/bibtex chain. The same workloads run natively for
// the ratio. The verdict applies the gate the plan agreed on:
//
//   warm paper pass <= 15 s   auto-recompile while typing is viable
//   warm paper pass <= 60 s   an explicit Compile button, comfortably
//   warm paper pass <= 240 s  an explicit Compile button, and patience
//   beyond that               the WASM-TeX fallback has to be discussed
//
// Everything expensive is a one-time cost and is measured separately from the
// compile times, because the editor pays the one-time cost once per machine
// and the compile cost on every save.
//
// Run from anywhere:  node spikes/tex/run.mjs
// Needs spikes/tex/manifest.json and spikes/tex/packages/ from prepare.mjs.

import { createRequire } from "node:module";
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import { CMDLINE } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PACKAGE_DIR = join(HERE, "packages");

const ROOTFS_NAME = "alpine-minirootfs-3.20.10-x86.tar.gz";
const ROOTFS = join(ROOT, "vendor", "alpine", ROOTFS_NAME);
const DISK_SIZE = 2 * 1024 * 1024 * 1024;
const VM_MEMORY = 1024 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 7200000;    // unpacking ~990 MB of texmf is slow work
const FORMAT_TIMEOUT_MS = 900000;      // mke2fs writes ~80 MB of metadata on 2 GiB
const COMPILE_TIMEOUT_MS = 1800000;

const HELLO_TEX = [
  "\\documentclass{article}",
  "\\begin{document}",
  "Hello from v86.",
  "\\end{document}",
  ""
].join("\n");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A DOM just large enough for Terminal; the same trick the terminal tests use. */
function fakeDom() {
  const node = {
    className: "", innerHTML: "", children: [],
    scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    get firstChild() { return this.children[0] || null; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; }
  };
  node.ownerDocument = { createElement: () => fakeDom() };
  return node;
}

/** Wall-clock a step and report it, so one-time costs and compile times stay separate. */
async function timed(steps, label, fn) {
  const started = Date.now();
  process.stdout.write(`  ${label} ...`);
  try {
    const value = await fn();
    const ms = Date.now() - started;
    steps[label] = ms;
    process.stdout.write(` ${(ms / 1000).toFixed(1)} s\n`);
    return value;
  } catch (err) {
    steps[label] = Date.now() - started;
    process.stdout.write(` failed after ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
    throw err;
  }
}

/** Keep long silent steps observable: the last line the guest has printed. */
function heartbeat(term, label) {
  const started = Date.now();
  const timer = setInterval(() => {
    const lines = term.tail.split(/\r?\n/).filter((l) => l.trim());
    const last = (lines[lines.length - 1] || "").slice(0, 72);
    process.stdout.write(`    ${label}: ${((Date.now() - started) / 1000).toFixed(0)} s  ${last}\n`);
  }, 20000);
  return () => clearInterval(timer);
}

async function boot() {
  const term = new Terminal(fakeDom());
  const emulator = new V86({
    wasm_path: join(ROOT, "vendor", "v86", "v86.wasm"),
    memory_size: VM_MEMORY,
    vga_memory_size: 2 * 1024 * 1024,
    bios: { url: join(ROOT, "spike-c", "bios", "seabios.bin") },
    vga_bios: { url: join(ROOT, "spike-c", "bios", "vgabios.bin") },
    bzimage: { url: join(ROOT, "guest", "bzimage-linux4.bin") },
    initrd: { url: join(ROOT, "guest", "initramfs.cpio.gz") },
    cmdline: CMDLINE,
    hda: { buffer: new ArrayBuffer(DISK_SIZE) },
    // The transfer share: host-memory files the guest reads at /mnt.
    filesystem: {},
    autostart: true, disable_keyboard: true, disable_mouse: true
  });
  emulator.add_listener("serial0-output-byte", (byte) => term.writeByte(byte));

  const run = makeRunner({
    send: (text) => emulator.serial0_send(text),
    tail: () => term.tail,
    reset: () => term.resetTail()
  });

  const deadline = Date.now() + 240000;
  for (;;) {
    if (guestFs.atPrompt(term.tail)) break;
    if (Date.now() > deadline) throw new Error("no shell prompt within 240 s");
    await sleep(150);
  }
  return { emulator, run, term };
}

/** The paper chain, as one list, so guest and native run the identical sequence. */
const PAPER_CHAIN = [
  { label: "pdflatex pass 1", program: "pdflatex", args: ["-interaction=nonstopmode", "repo-as-root-disk.tex"] },
  { label: "bibtex", program: "bibtex", args: ["repo-as-root-disk"] },
  { label: "pdflatex pass 2", program: "pdflatex", args: ["-interaction=nonstopmode", "repo-as-root-disk.tex"] },
  { label: "pdflatex pass 3", program: "pdflatex", args: ["-interaction=nonstopmode", "repo-as-root-disk.tex"] }
];

/** Pages, error count and undefined-citation count, from a build log. */
function parseLog(log) {
  const flat = (log || "").replace(/\r?\n/g, "");
  const pages = Number(((log || "").match(/\((\d+) pages/) || [])[1] || 0);
  const errors = ((log || "").match(/^! /gm) || []).length;
  const undefinedCitations = (flat.match(/Citation.{0,80}undefined/g) || []).length;
  const missingFiles = ((log || "").match(/! LaTeX Error: File `[^']+' not found/g) || []).length;
  return { pages, errors, undefinedCitations, missingFiles };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

// ------------------------------------------------------------------- in guest

async function guestMain({ paperPresent }) {
  const steps = {};
  const result = { guest: {}, steps };

  console.log(`booting: ${(DISK_SIZE / 1048576).toFixed(0)} MiB disk, ` +
    `${(VM_MEMORY / 1048576).toFixed(0)} MiB RAM, headless`);
  const booted = await timed(steps, "boot to shell", boot);
  const { emulator, run, term } = booted;

  // A blank buffer has no filesystem; format it once, then bring it up. The
  // explicit format gets the longer timeout -- mke2fs on 2 GiB writes tens of
  // megabytes of metadata through the emulated IDE.
  await timed(steps, "format 2 GiB disk", () => guestFs.format(run, { timeoutMs: FORMAT_TIMEOUT_MS }));
  await timed(steps, "mount disk", () => guestFs.open(run, { allowFormat: false }));

  console.log("staging the rootfs, packages and sources through the 9p share");
  await timed(steps, "stage files into 9p", async () => {
    await emulator.create_file(ROOTFS_NAME, new Uint8Array(readFileSync(ROOTFS)));
    for (const file of readdirSync(PACKAGE_DIR)) {
      if (!file.endsWith(".apk")) continue;
      await emulator.create_file(file, new Uint8Array(readFileSync(join(PACKAGE_DIR, file))));
    }
    await emulator.create_file("hello.tex", new TextEncoder().encode(HELLO_TEX));
    if (paperPresent) {
      await emulator.create_file("repo-as-root-disk.tex",
        new Uint8Array(readFileSync(join(ROOT, "paper", "repo-as-root-disk.tex"))));
      await emulator.create_file("refs.bib",
        new Uint8Array(readFileSync(join(ROOT, "paper", "refs.bib"))));
    }
  });

  const bootResult = await timed(steps, "unpack Alpine", () => alpine.bootstrap(run, {
    name: ROOTFS_NAME,
    onStep: (s) => process.stdout.write(`    ${s.type}${s.release ? " " + s.release : ""}\n`)
  }));
  result.alpine = { release: bootResult.release, apk: bootResult.apk };

  const manifest = JSON.parse(readFileSync(join(HERE, "manifest.json"), "utf8"));
  const names = manifest.packages.map((p) => p.file);
  result.packages = {
    count: names.length,
    compressedBytes: manifest.compressedBytes,
    installedBytes: manifest.installedBytes
  };

  console.log(`installing ${names.length} packages (${(manifest.installedBytes / 1048576).toFixed(0)} MB on disk)`);
  const stop = heartbeat(term, "apk");
  let triggerNote = null;
  try {
    await timed(steps, "apk install", () => alpine.installPackages(run, {
      names, timeoutMs: INSTALL_TIMEOUT_MS,
      onStep: (s) => {
        if (s.type === "installing") process.stdout.write(`    installing ${s.count} packages\n`);
        if (s.type === "installed") process.stdout.write(`    ${s.added.length} packages on disk\n`);
      }
    }));
  } catch (err) {
    // apk exits non-zero when a post-install trigger fails even though every
    // package is unpacked. The tools are what matter; check before dying.
    const probe = await alpine.inside(run, "command -v pdflatex; apk info | wc -l");
    if (!/pdflatex/.test(probe.output)) throw err;
    triggerNote = String(err.message || err).slice(0, 400);
    process.stdout.write(`    apk reported: ${triggerNote}\n    but pdflatex is present; continuing\n`);
  } finally {
    stop();
  }
  result.triggerNote = triggerNote;

  await timed(steps, "sync before compile", () => guestFs.rc(run, "sync", 300000));

  const versions = await alpine.inside(run,
    "pdflatex --version | head -1; bibtex --version | head -1; kpsewhich IEEEtran.cls IEEEtran.bst cmap.sty");
  result.guest.versions = versions.output.trim().split(/\r?\n/).slice(0, 6);

  // Put the sources where the chroot can see them: the share is outside it.
  await guestFs.rc(run, "mkdir -p /disk/tex/work && cp /mnt/hello.tex /disk/tex/work/", 300000);
  if (paperPresent) {
    await guestFs.rc(run, "cp /mnt/repo-as-root-disk.tex /mnt/refs.bib /disk/tex/work/", 300000);
  }

  // A format that is missing is a trigger that did not finish, not a dead end:
  // generating one format costs a minute and is still far cheaper than failing.
  const helloCommand = "cd /tex/work && pdflatex -interaction=nonstopmode hello.tex";
  let hello = await timed(steps, "hello.tex (guest, cold)", () =>
    alpine.inside(run, helloCommand, { timeoutMs: COMPILE_TIMEOUT_MS }));
  if (!hello.ok && /I can't find the format file|\.fmt/.test(hello.output)) {
    console.log("pdflatex.fmt is missing; generating it");
    await timed(steps, "fmtutil-sys --byfmt pdflatex", () =>
      alpine.inside(run, "fmtutil-sys --byfmt pdflatex", { timeoutMs: COMPILE_TIMEOUT_MS }));
    hello = await timed(steps, "hello.tex (guest, cold retry)", () =>
      alpine.inside(run, helloCommand, { timeoutMs: COMPILE_TIMEOUT_MS }));
  }
  result.guest.helloCold = {
    ok: hello.ok, ms: steps["hello.tex (guest, cold retry)"] ?? steps["hello.tex (guest, cold)"],
    ...parseLog(hello.output)
  };

  const helloWarm = await timed(steps, "hello.tex (guest, warm)", () =>
    alpine.inside(run, helloCommand, { timeoutMs: COMPILE_TIMEOUT_MS }));
  result.guest.helloWarm = {
    ok: helloWarm.ok, ms: steps["hello.tex (guest, warm)"], ...parseLog(helloWarm.output)
  };

  if (paperPresent) {
    result.guest.paper = [];
    for (const pass of PAPER_CHAIN) {
      const key = `${pass.label} (guest)`;
      const outcome = await timed(steps, key, () =>
        alpine.inside(run, `cd /tex/work && ${pass.program} ${pass.args.join(" ")}`,
          { timeoutMs: COMPILE_TIMEOUT_MS }));
      // bibtex exits 1 on some warnings; the .bbl is what decides.
      const bbl = pass.label === "bibtex"
        ? await alpine.inside(run, "test -s /tex/work/repo-as-root-disk.bbl")
        : null;
      const ok = outcome.ok || !!(bbl && bbl.ok);
      result.guest.paper.push({ label: pass.label, ok, ms: steps[key], ...parseLog(outcome.output) });
      if (!ok) {
        process.stdout.write(`    ${pass.label} failed:\n` +
          `${outcome.output.split(/\r?\n/).slice(-12).join("\n")}\n`);
      }
    }

    // The compiled PDF, out through the share, for a byte-level receipt.
    await guestFs.rc(run, "cp /disk/tex/work/repo-as-root-disk.pdf /mnt/ 2>/dev/null", 600000);
    try {
      const pdf = await emulator.read_file("repo-as-root-disk.pdf");
      result.guest.paperPdfBytes = pdf.length;
    } catch {
      result.guest.paperPdfBytes = 0;
    }
  }

  await timed(steps, "release chroot mounts", () => alpine.release_(run));
  await timed(steps, "destroy emulator", async () => { await emulator.destroy(); });
  return result;
}

// ------------------------------------------------------------------ natively

function nativeMain({ paperPresent }) {
  const result = { native: {} };
  const dir = mkdtempSync(join(tmpdir(), "tex-spike-"));
  writeFileSync(join(dir, "hello.tex"), HELLO_TEX);
  if (paperPresent) {
    writeFileSync(join(dir, "repo-as-root-disk.tex"), readFileSync(join(ROOT, "paper", "repo-as-root-disk.tex")));
    writeFileSync(join(dir, "refs.bib"), readFileSync(join(ROOT, "paper", "refs.bib")));
  }

  const which = spawnSync("pdflatex", ["--version"], { encoding: "utf8" });
  if (which.error) {
    result.native.skipped = "pdflatex is not on the host PATH";
    return result;
  }
  result.native.version = which.stdout.split(/\r?\n/)[0];

  const run = (program, args) => {
    const started = Date.now();
    const proc = spawnSync(program, args, { cwd: dir, encoding: "utf8" });
    const ms = Date.now() - started;
    const output = `${proc.stdout || ""}${proc.stderr || ""}`;
    // A missing package can make MiKTeX exit non-zero with output written
    // anyway, so the log decides alongside the status.
    return { ms, ok: proc.status === 0 || /Output written/.test(output), ...parseLog(output) };
  };

  const helloArgs = ["-interaction=nonstopmode", "hello.tex"];
  result.native.helloCold = run("pdflatex", helloArgs);
  result.native.helloWarm = run("pdflatex", helloArgs);

  if (paperPresent) {
    result.native.paper = PAPER_CHAIN.map((pass) => ({
      label: pass.label, ...run(pass.program, pass.args)
    }));
    const pdfPath = join(dir, "repo-as-root-disk.pdf");
    result.native.paperPdfBytes = existsSync(pdfPath) ? readFileSync(pdfPath).length : 0;
  }
  return result;
}

// ---------------------------------------------------------------------- main

function verdictFor(warmPaperMs) {
  if (warmPaperMs == null) return { rule: "no paper timing", verdict: "unknown" };
  if (warmPaperMs <= 15000) return { rule: "<= 15 s", verdict: "auto-recompile" };
  if (warmPaperMs <= 60000) return { rule: "<= 60 s", verdict: "explicit-compile" };
  if (warmPaperMs <= 240000) return { rule: "<= 240 s", verdict: "slow-explicit-compile" };
  return { rule: "> 240 s", verdict: "fallback-discussion" };
}

async function main() {
  if (!existsSync(join(HERE, "manifest.json"))) {
    console.error("no manifest; run node spikes/tex/prepare.mjs first");
    process.exit(1);
  }
  const paperPresent = existsSync(join(ROOT, "paper", "repo-as-root-disk.tex"));

  const guest = await guestMain({ paperPresent });
  console.log("\nnative baseline");
  const native = nativeMain({ paperPresent });

  const warmPasses = (guest.guest.paper || []).filter((p) => p.ok && p.label.startsWith("pdflatex"));
  const warmPaperMs = warmPasses.length ? median(warmPasses.slice(-2).map((p) => p.ms)) : null;
  const { verdict, rule } = verdictFor(warmPaperMs);

  const result = {
    when: new Date().toISOString(),
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    diskMiB: DISK_SIZE / 1048576,
    memoryMiB: VM_MEMORY / 1048576,
    paperPresent,
    ...guest,
    native: native.native,
    gate: { warmPaperMs, rule, verdict }
  };
  const path = join(HERE, `result-${Date.now()}.json`);
  writeFileSync(path, JSON.stringify(result, null, 2) + "\n");

  console.log("\none-time costs");
  for (const [label, ms] of Object.entries(guest.steps)) {
    if (label.includes(" (guest)")) continue;
    console.log(`  ${label.padEnd(30)} ${(ms / 1000).toFixed(1)} s`);
  }

  console.log("\ncompile times");
  console.log(`  ${"".padEnd(24)} ${"v86 guest".padStart(10)}   ${"native".padStart(10)}`);
  const row = (label, guestMs, nativeMs) => {
    const g = guestMs == null ? "-" : `${(guestMs / 1000).toFixed(2)} s`;
    const n = nativeMs == null ? "-" : `${(nativeMs / 1000).toFixed(2)} s`;
    const ratio = guestMs && nativeMs ? `  (${(guestMs / nativeMs).toFixed(1)}x)` : "";
    console.log(`  ${label.padEnd(24)} ${g.padStart(10)}   ${n.padStart(10)}${ratio}`);
  };
  row("hello cold", guest.guest.helloCold?.ok ? guest.guest.helloCold.ms : null, native.native.helloCold?.ms);
  row("hello warm", guest.guest.helloWarm?.ok ? guest.guest.helloWarm.ms : null, native.native.helloWarm?.ms);
  for (const pass of PAPER_CHAIN) {
    const g = guest.guest.paper?.find((p) => p.label === pass.label);
    const n = native.native.paper?.find((p) => p.label === pass.label);
    row(pass.label, g?.ok ? g.ms : null, n?.ms);
  }

  const final = guest.guest.paper?.find((p) => p.label === "pdflatex pass 3");
  if (final) {
    console.log(`\nguest paper: ${final.pages} pages, ${final.errors} errors, ` +
      `${final.undefinedCitations} undefined citations, ` +
      `pdf ${(guest.guest.paperPdfBytes / 1024).toFixed(0)} KiB`);
    const nativeFinal = native.native.paper?.find((p) => p.label === "pdflatex pass 3");
    if (nativeFinal) {
      console.log(`native paper: ${nativeFinal.pages} pages, ${nativeFinal.errors} errors, ` +
        `pdf ${(native.native.paperPdfBytes / 1024).toFixed(0)} KiB`);
    }
  }

  console.log(`\ngate: warm paper pass = ${warmPaperMs == null ? "n/a" : (warmPaperMs / 1000).toFixed(1) + " s"} ` +
    `(${rule}) -> ${verdict}`);
  console.log(`wrote ${basename(path)}`);

  const failed = (guest.guest.paper || []).some((p) => !p.ok) ||
                 (paperPresent && !guest.guest.paperPdfBytes);
  process.exit(failed ? 2 : 0);
}

await main();
