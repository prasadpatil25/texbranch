// Minimal check: can pdflatex include the generated SquareWave.pdf?
//
//   node spikes/tex/etsii-diag.mjs
//
// Stages SquareWave.pdf and a one-line document on the pristine image, runs
// pdflatex with the console visible, and prints the tail. If the include
// hangs or loops, the tail shows where.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import * as texFiles from "../../src/tex/files.js";
import { CMDLINE } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const IMAGE = join(HERE, "image", "tex-disk.img");
const META = JSON.parse(readFileSync(join(HERE, "image", "image.json"), "utf8"));
const SAMPLE = join(ROOT, "texs", "Plantilla_LaTeX_TFT_ETSII");
const VM_MEMORY = 512 * 1024 * 1024;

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
  return { emulator, run, term };
}

const testDoc = `\\documentclass{article}
\\usepackage{graphicx}
\\begin{document}
\\includegraphics[width=6in]{SquareWave.pdf}
\\end{document}
`;

const started = Date.now();
const { emulator, run, term } = await boot();
console.log(`prompt in ${((Date.now() - started) / 1000).toFixed(1)} s`);
try {
  await guestFs.open(run, { allowFormat: false });
  await alpine.bootstrap(run, { name: "unused", installed: undefined, verify: false });
  await texFiles.apply(run, emulator, {
    writes: [
      { path: "SquareWave.pdf", bytes: new Uint8Array(readFileSync(join(SAMPLE, "SquareWave.pdf"))) },
      { path: "test.tex", bytes: new TextEncoder().encode(testDoc) }
    ],
    removes: []
  });
  console.log("staged; compiling (console visible)...");
  const t0 = Date.now();
  const inside = alpine.inside(run,
    "cd /project && pdflatex -interaction=nonstopmode test.tex",
    { timeoutMs: 600000 });
  const res = await inside;
  console.log(`exit ${res.ok ? 0 : "nonzero"} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log("--- console tail ---");
  console.log(term.tail.split("\n").slice(-25).join("\n"));
} finally {
  await emulator.destroy();
}
