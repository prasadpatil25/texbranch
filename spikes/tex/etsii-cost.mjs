// Where a warm pdflatex pass of the ETSII template goes on this image.
//
// One boot, settle the project once (the app installs fontawesome5,
// babel-spanish, logreq and etoolbox from the baked TeX Live mirror), then
// time:
//
//   V0  a warm pass, nothing changed
//   V1  the same with the 236 KB SquareWave.pgf input dropped (the template's
//       own python snippet exports SquareWave.pdf beside it)
//   restore the original main.tex, dump the preamble as a format (the same
//       dump the page does after a clean compile), then
//   V6  V0 with the preamble format loaded instead of read
//   V2  V1 with the preamble format loaded
//
//   node spikes/tex/etsii-cost.mjs
//
// Needs spikes/tex/image/tex-disk.img, owner.map, repo.json and
// spikes/tex/tlnet/archive/ for the four packages the image does not carry.
// The image file itself is not modified: v86 keeps the booted disk in memory.

import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import * as texFiles from "../../src/tex/files.js";
import { compile } from "../../src/tex/compile.js";
import { parseOwnerMap } from "../../src/tex/packages.js";
import { CMDLINE } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const IMAGE = join(HERE, "image", "tex-disk.img");
const META = JSON.parse(readFileSync(join(HERE, "image", "image.json"), "utf8"));
const ARCHIVE = join(HERE, "tlnet", "archive");
const SAMPLE = join(ROOT, "texs", "Plantilla_LaTeX_TFT_ETSII");
const VM_MEMORY = 512 * 1024 * 1024; // the build in Node refuses 1 GiB; see compile-cost.mjs
const PASS_TIMEOUT_MS = 1800000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    hda: { url: IMAGE, size: META.bytes, async: true, fixed_chunk_size: 1048576 },
    filesystem: {},
    autostart: true, disable_keyboard: true, disable_mouse: true
  });
  const watchers = new Set();
  emulator.add_listener("serial0-output-byte", (byte) => {
    term.writeByte(byte);
    for (const wake of watchers) wake();
  });
  const run = makeRunner({
    send: (text) => emulator.serial0_send(text),
    tail: () => term.tail,
    reset: () => term.resetTail(),
    onOutput: (wake) => { watchers.add(wake); return () => watchers.delete(wake); }
  });

  const deadline = Date.now() + 240000;
  for (;;) {
    if (guestFs.atPrompt(term.tail)) break;
    if (Date.now() > deadline) throw new Error("no shell prompt within 240 s");
    await sleep(150);
  }
  return { emulator, run };
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "__MACOSX") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, base));
    else if (entry.isFile()) out.push({ path: relative(base, path).split("\\").join("/"), bytes: new Uint8Array(readFileSync(path)) });
  }
  return out;
}

const files = walk(SAMPLE);
const mainOrig = new TextDecoder().decode(files.find((f) => f.path === "main.tex").bytes);
const mainNoSquare = mainOrig.replace("\\scalebox{1.1}{\\input{SquareWave.pgf}}", "\\scalebox{1.1}{}");
if (mainNoSquare === mainOrig) throw new Error("the SquareWave.pgf \\input line was not found in main.tex");
const encode = (text) => new TextEncoder().encode(text);

function logStep(tag) {
  return (e) => {
    if (e.type === "pass") console.log(`    [${tag}] pass ${e.pass}${e.attempts > 1 ? ` attempt ${e.attempts}` : ""}: ${e.code} ${(e.ms / 1000).toFixed(1)}s`);
    if (e.type === "installed") console.log(`    [${tag}] installed ${(e.added || e.packages || []).join(", ")}`);
    if (e.type === "missing") console.log(`    [${tag}] missing ${e.files.join(", ")}`);
  };
}

async function main() {
  console.log(`booting ${IMAGE}`);
  const bootStart = Date.now();
  const { emulator, run } = await boot();
  console.log(`  prompt in ${((Date.now() - bootStart) / 1000).toFixed(1)} s`);

  const map = parseOwnerMap(readFileSync(join(HERE, "image", "owner.map"), "utf8"));
  const repo = new Map(Object.entries(JSON.parse(readFileSync(join(HERE, "image", "repo.json"), "utf8"))));
  const onDisk = new Set();
  const installed = [];
  const autoInstall = {
    map,
    maxRounds: 3,
    installable: new Set(repo.keys()),
    fontPackage: (pkg) => { const e = repo.get(pkg); return !!(e && e.tl && e.maps); },
    entry: (pkg) => repo.get(pkg) || null,
    install: async (names) => {
      const wanted = [...new Set(names)].filter((name) => repo.get(name)?.tl && !onDisk.has(name));
      for (const name of wanted) {
        const entry = repo.get(name);
        const path = join(ARCHIVE, entry.file);
        if (!existsSync(path)) throw new Error(`${name}'s container ${entry.file} is not in ${ARCHIVE}`);
        if (await alpine.archivesPresent(run, [entry.file]).then((s) => s.has(entry.file))) { onDisk.add(name); continue; }
        await emulator.create_file(entry.file, new Uint8Array(readFileSync(path)));
        await alpine.stage(run, { name: entry.file, dir: alpine.TL_ARCHIVE });
        onDisk.add(name);
        console.log(`    staged ${entry.file} (${(statSync(path).size / 1048576).toFixed(1)} MB)`);
      }
      const tl = names.filter((n) => repo.get(n)?.tl);
      const added = [];
      if (tl.length) {
        const result = await alpine.installFromTl(run, { names: tl, repo });
        added.push(...result.added);
        installed.push(...result.added);
      }
      return { added, output: "" };
    }
  };

  try {
    await guestFs.open(run, { allowFormat: false });
    await alpine.bootstrap(run, { name: "unused", installed: undefined, verify: false });
    if (existsSync(join(HERE, "image", "owner.map"))) await alpine.ensureTexmfFontconfig(run);

    // The image bakes the same texs/ samples; clear whatever is there and lay
    // this folder down whole.
    const stale = await texFiles.list(run, emulator).catch(() => []);
    if (stale.length) await texFiles.apply(run, emulator, { removes: stale });
    await texFiles.apply(run, emulator, {
      writes: files.map((f) => ({ path: f.path, bytes: f.bytes })),
      removes: []
    });
    console.log(`staged ${files.length} files`);

    console.log("settle (the app's path: installs, passes until quiet)");
    const settle = await compile(run, emulator, {
      job: "main", compiler: "pdflatex", autoInstall, timeoutMs: PASS_TIMEOUT_MS,
      onStep: logStep("settle")
    });
    console.log(`settle: ${settle.passes.length} passes, log converged: ${settle.converged}`);

    console.log("V0 warm pass, nothing changed");
    const t0 = Date.now();
    const v0 = await compile(run, emulator, { job: "main", compiler: "pdflatex", timeoutMs: PASS_TIMEOUT_MS, onStep: logStep("V0") });
    console.log(`V0: ${((Date.now() - t0) / 1000).toFixed(1)} s total, ${v0.passes.length} pass(es)`);

    console.log("V1 warm pass, SquareWave.pgf input dropped");
    await texFiles.apply(run, emulator, {
      writes: [{ path: "main.tex", bytes: encode(mainNoSquare) }],
      removes: []
    });
    const t1 = Date.now();
    const v1 = await compile(run, emulator, { job: "main", compiler: "pdflatex", timeoutMs: PASS_TIMEOUT_MS, onStep: logStep("V1") });
    console.log(`V1: ${((Date.now() - t1) / 1000).toFixed(1)} s total, ${v1.passes.length} pass(es)`);

    // Back to the original document before dumping the format.
    await texFiles.apply(run, emulator, {
      writes: [{ path: "main.tex", bytes: files.find((f) => f.path === "main.tex").bytes }],
      removes: []
    });

    console.log("dump the preamble as a format");
    await guestFs.rc(run, "test -d /disk/run || mkdir -p /disk/run; mount -t tmpfs -o size=256m tmpfs /disk/run; mkdir -p /disk/run/rrd-fmt", 120000);
    const tDump = Date.now();
    const dump = await alpine.inside(run,
      `cd /project && pdflatex -ini -interaction=nonstopmode -jobname=pre-etsii -output-directory=/run/rrd-fmt '&pdflatex' mylatexformat.ltx main.tex > /dev/null && ` +
      `test -s /run/rrd-fmt/pre-etsii.fmt && gunzip -c /run/rrd-fmt/pre-etsii.fmt > /run/rrd-fmt/pre-etsii.load && mv /run/rrd-fmt/pre-etsii.load /run/rrd-fmt/pre-etsii && echo dumped`,
      { timeoutMs: PASS_TIMEOUT_MS });
    console.log(`  dump: ${dump.ok ? "ok" : "FAILED: " + dump.output} in ${((Date.now() - tDump) / 1000).toFixed(1)} s`);

    if (dump.ok) {
      console.log("V6 warm pass, preamble format loaded");
      const t6 = Date.now();
      const v6 = await compile(run, emulator, { job: "main", compiler: "pdflatex", format: "/run/rrd-fmt/pre-etsii", timeoutMs: PASS_TIMEOUT_MS, onStep: logStep("V6") });
      console.log(`V6: ${((Date.now() - t6) / 1000).toFixed(1)} s total, ${v6.passes.length} pass(es)`);

      console.log("V2 warm pass, SquareWave.pgf dropped, preamble format loaded");
      await texFiles.apply(run, emulator, {
        writes: [{ path: "main.tex", bytes: encode(mainNoSquare) }],
        removes: []
      });
      const t2 = Date.now();
      const v2 = await compile(run, emulator, { job: "main", compiler: "pdflatex", format: "/run/rrd-fmt/pre-etsii", timeoutMs: PASS_TIMEOUT_MS, onStep: logStep("V2") });
      console.log(`V2: ${((Date.now() - t2) / 1000).toFixed(1)} s total, ${v2.passes.length} pass(es)`);
    }

    console.log(`\ninstalled in this session: ${installed.join(", ") || "none"}`);
  } finally {
    emulator.destroy();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
