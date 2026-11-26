// Compile one texs/ document TWICE in one boot: the first compile pays the
// installs (tlmgr + mktexlsr on the emulated machine, 60-100 s for a font
// package); the second is the document's steady state -- what a user pays on
// every later click, which the ranking harness (one compile) cannot show.
//
//   node spikes/tex/tex-twice.mjs cv main
//   node spikes/tex/tex-twice.mjs inria inria-poster xelatex
//
// Needs spikes/tex/image/tex-disk.img and, for documents that install
// anything, spikes/tex/tlnet/archive/. The image file is not modified.

import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync } from "node:fs";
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
const VM_MEMORY = 512 * 1024 * 1024; // the build in Node refuses 1 GiB; see compile-cost.mjs
const PASS_TIMEOUT_MS = 1800000;

const [dirName, job, compiler = "pdflatex"] = process.argv.slice(2);
if (!dirName || !job) {
  console.error("usage: node spikes/tex/tex-twice.mjs <dir> <job> [compiler]");
  process.exit(2);
}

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

const map = parseOwnerMap(readFileSync(join(HERE, "image", "owner.map"), "utf8"));
const repo = new Map(Object.entries(JSON.parse(readFileSync(join(HERE, "image", "repo.json"), "utf8"))));

function logStep(tag) {
  return (e) => {
    if (e.type === "pass") console.log(`    [${tag}] pass ${e.pass}${e.attempts > 1 ? ` attempt ${e.attempts}` : ""}: ${e.code} ${(e.ms / 1000).toFixed(1)}s`);
    if (e.type === "installed") console.log(`    [${tag}] installed ${(e.added || e.packages || []).join(", ")}`);
    if (e.type === "missing") console.log(`    [${tag}] missing ${e.files.join(", ")}`);
    if (e.type === "tool-missing") console.log(`    [${tag}] tool missing ${e.names?.join(", ") || ""}`);
  };
}

let run;
let emulator;
try {
  const booted = await boot();
  emulator = booted.emulator;
  run = booted.run;
  console.log("booted");

  await guestFs.open(run, { allowFormat: false });
  await alpine.bootstrap(run, { name: "unused", installed: undefined, verify: false });
  if (existsSync(join(HERE, "image", "owner.map"))) await alpine.ensureTexmfFontconfig(run);

  // Installs persist on the disk across compiles, so one shared set.
  const onDisk = new Set();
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
        console.log(`      staged ${entry.file}`);
      }
      const tl = names.filter((n) => repo.get(n)?.tl);
      const added = [];
      if (tl.length) {
        const result = await alpine.installFromTl(run, { names: tl, repo });
        added.push(...result.added);
      }
      return { added, output: "" };
    }
  };

  const stale = await texFiles.list(run, emulator).catch(() => []);
  if (stale.length) await texFiles.apply(run, emulator, { removes: stale });
  const files = walk(join(ROOT, "texs", dirName));
  await texFiles.apply(run, emulator, { writes: files.map((f) => ({ path: f.path, bytes: f.bytes })), removes: [] });
  console.log(`${dirName}/${job}.tex: ${files.length} files staged, compiler ${compiler}`);

  for (const round of [1, 2]) {
    const started = Date.now();
    const result = await compile(run, emulator, {
      job, compiler, autoInstall, timeoutMs: PASS_TIMEOUT_MS,
      digestAfterMs: null,
      onStep: logStep(`c${round}`)
    });
    const errors = result.log.errors.length;
    const pages = /Output written on \S+ \((\d+) pages/.exec(result.logText || "");
    console.log(`  compile ${round}: ${result.passes.length} pass(es), ${errors} error(s), ${pages ? pages[1] + " pages" : "no Output written"}, total ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }
} finally {
  emulator?.destroy();
}
