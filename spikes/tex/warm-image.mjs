// Which parts of the TeX image a boot and a first compile read, recorded once
// so the page can fetch them ahead of need.
//
// The page streams the 2.5 GB image by range: v86 asks for a 256 KB chunk the
// moment the guest reads a block it does not have, and waits for it before the
// guest can go on. One request at a time, on the guest's critical path. A boot
// and a first pdflatex compile of the starter document read 142 distinct
// chunks (35.5 MB) in 134 such requests, measured with this script; at 40 ms
// of latency per request that was 5.4 s of waiting, all of it spent before the
// first PDF. Knowing the set in advance, the page fetches it in parallel while
// the kernel boots -- which reads nothing from the disk -- and hands each range
// to the buffer's own handle_read, the call v86 makes when its fetch returns.
// That call keeps any block already cached, so a prefetched range can never
// overwrite a block hydration or the guest has written.
//
// The set is recorded by doing what the page does: boot the image as the page
// streams it (async, from the file, so every write stays in v86's block cache
// and the image is never modified), then the boot's guest steps, the starter
// document, a scan and a compile through src/tex/compile.js, and the engine
// warm-up the page runs after boot. Every read that misses the cache names its
// chunks. The result is written into image.json as `warm`; a page that finds
// no `warm` there fetches on demand, as before. It is a hint, never a
// correctness input: the bytes come from the served image itself.
//
// Run by build-image.mjs after the dump, or alone after a rebuild:
//   node spikes/tex/warm-image.mjs
// Needs spikes/tex/image/tex-disk.img and image.json.

import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import * as texFiles from "../../src/tex/files.js";
import { compile } from "../../src/tex/compile.js";
import { PROFILE } from "../../src/tex/profile.js";
import { CMDLINE } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const IMAGE_PATH = join(HERE, "image", "tex-disk.img");
const META_PATH = join(HERE, "image", "image.json");
// The same refusal compile-cost.mjs met: v86 in Node cannot grow its memory
// view to 1 GiB. What is read does not depend on the memory size.
const VM_MEMORY = 512 * 1024 * 1024;

/** The starter document the page writes for an empty project (app/tex.js). */
const STARTER = "\\documentclass{article}\n\\begin{document}\nHello, paper.\n\\end{document}\n";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/**
 * Boot the image and record the chunks the page's first minutes read.
 *
 * @param {{image?: string, bytes: number, chunkSize?: number, log?: (line: string) => void}} options
 * @returns {Promise<{chunkSize: number, chunks: number[], bytes: number, requests: number}>}
 */
export async function recordWarm({
  image = IMAGE_PATH, bytes, chunkSize = PROFILE.chunkSize, log = () => {}
}) {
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
    hda: { url: image, size: bytes, async: true, fixed_chunk_size: chunkSize },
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

  // The buffer appears once the emulator has started; every read that the
  // cache cannot answer is a request the page would have waited on.
  let buffer = null;
  for (let i = 0; i < 3000 && !buffer; i++) {
    const candidate = emulator.v86?.cpu?.devices?.ide?.primary?.master?.buffer;
    if (candidate && candidate.block_cache) buffer = candidate;
    else await sleep(10);
  }
  if (!buffer) throw new Error("the emulator never built its streamed disk");
  const chunks = new Set();
  let requests = 0;
  const get = buffer.get.bind(buffer);
  buffer.get = (offset, length, callback, options) => {
    if (!buffer.get_from_cache(offset, length)) {
      requests++;
      for (let c = Math.floor(offset / chunkSize); c * chunkSize < offset + length; c++) chunks.add(c);
    }
    return get(offset, length, callback, options);
  };

  try {
    const deadline = Date.now() + 240000;
    while (!guestFs.atPrompt(term.tail)) {
      if (Date.now() > deadline) throw new Error("no shell prompt within 240 s");
      await sleep(20);
    }
    const step = async (label, fn) => {
      const before = requests;
      const started = Date.now();
      const value = await fn();
      log(`    ${label}: ${requests - before} requests, ${((Date.now() - started) / 1000).toFixed(1)} s`);
      return value;
    };

    // Boot, in the page's order (app/tex.js): mount, the chroot, the TeX and
    // engine probes, the starter document, the first scan.
    await step("mount", () => guestFs.open(run, { allowFormat: false }));
    await step("chroot", () => alpine.bootstrap(run, { name: "unused" }));
    await step("pdflatex --version", () => alpine.inside(run, "pdflatex --version"));
    await step("engine probe", () => alpine.inside(
      run, "for e in pdflatex latex xelatex lualatex; do command -v $e >/dev/null 2>&1 && echo $e; done"));
    await step("starter document", () => texFiles.write(run, emulator, {
      path: "main.tex", bytes: new TextEncoder().encode(STARTER)
    }));
    await step("scan", () => texFiles.scan(run, emulator));
    // The engine warm-up the page runs once the machine is up.
    await step("engine warm-up", () => alpine.warmEngine(run));
    // And the first compile, the way the Compile button runs it.
    const result = await step("first compile", () => compile(run, emulator, { job: "main" }));
    if (!result.pdf || result.log.errors.length) {
      throw new Error(`the starter document did not compile: ${result.log.errors.map((e) => e.message).join("; ")}`);
    }
    await step("scan", () => texFiles.scan(run, emulator));
  } finally {
    await emulator.destroy();
  }

  const sorted = [...chunks].sort((a, b) => a - b);
  return { chunkSize, chunks: sorted, bytes: sorted.length * chunkSize, requests };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  console.log(`recording what a boot and a first compile read from ${meta.name} (${meta.sha256.slice(0, 16)}...)`);
  const warm = await recordWarm({ bytes: meta.bytes, log: (line) => console.log(line) });
  meta.warm = warm;
  writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + "\n");
  console.log(`${warm.chunks.length} chunks (${(warm.bytes / 1048576).toFixed(1)} MB) in ${warm.requests} requests; ` +
    `written to image.json as warm`);
  process.exit(0);
}
