// What a compile pass actually costs inside the guest, and where the time goes.
//
// The single emulated CPU is the floor: v86 runs one core, TeX is one thread,
// and no arrangement of `&`, `make -j` or extra processes changes what one
// pdflatex pass costs. What CAN change is the work around the pass: every byte
// the engine prints crosses the serial console (the terminal the host polls),
// and every pass writes a synctex file and a PDF that only the last pass's
// files are ever used. This spike times the paper sample in the built TeX
// image, one pass per variant, so the difference is measured and not argued:
//
//   console   as the app runs it today (stdout to the tty)
//   redirect  stdout to /dev/null (the .log on disk is what the app reads)
//   nosynctex redirect, and -synctex=0
//   draft     redirect, and -draftmode (no PDF written)
//
// plus a synthetic 1 MB print with and without redirection, which prices the
// console itself in bytes per second, and `nproc`, which is the claim about
// parallelism the answer rests on.
//
// Run from anywhere:  node spikes/tex/compile-cost.mjs
// Needs spikes/tex/image/tex-disk.img from build-image.mjs.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
const IMAGE = join(HERE, "image", "tex-disk.img");
const META = JSON.parse(readFileSync(join(HERE, "image", "image.json"), "utf8"));
// v86 in Node refuses 1 GiB (its wasm memory view fails to grow: "Invalid
// typed array length" during load_bios); 512 MiB constructs and runs the same
// image, and every number this spike collects is a delta between passes, which
// memory size does not change.
const VM_MEMORY = 512 * 1024 * 1024;
const PASS_TIMEOUT_MS = 1800000;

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
  return { emulator, run };
}

async function main() {
  const { emulator, run } = await boot();
  const steps = [];
  const timed = async (label, fn) => {
    const started = Date.now();
    const value = await fn();
    const ms = Date.now() - started;
    steps.push({ label, ms });
    console.log(`  ${label}: ${(ms / 1000).toFixed(1)} s`);
    return value;
  };

  try {
    const mounted = await guestFs.rc(run, "mkdir -p /disk && mount /dev/sda /disk 2>&1", 120000);
    if (!mounted.ok) throw new Error(`mounting the image failed: ${mounted.output}`);
    const cores = await guestFs.rc(run, "nproc 2>/dev/null || grep -c processor /proc/cpuinfo");
    console.log(`  nproc says ${cores.output.trim().split(/\r?\n/).pop()}`);

    // The image carries a TeX distribution, not a project; the sample is the
    // repository's own paper, the one the image was built and measured with
    // (run.mjs): ~microseconds of hello.tex proves nothing about a pass.
    const dir = "/project";
    const job = "repo-as-root-disk";
    const sources = [
      ["repo-as-root-disk.tex", join(ROOT, "paper", "repo-as-root-disk.tex")],
      ["refs.bib", join(ROOT, "paper", "refs.bib")]
    ];
    for (const [name, path] of sources) {
      await emulator.create_file(name, new Uint8Array(readFileSync(path)));
    }
    // The 9p share is outside the chroot; copy with rc, compile with inside.
    await guestFs.rc(run, `mkdir -p /disk/project && cp /mnt/repo-as-root-disk.tex /mnt/refs.bib /disk/project/`, 300000);

    const pass = (cmd) => alpine.inside(run, `cd ${dir} && ${cmd}`, { timeoutMs: PASS_TIMEOUT_MS });
    const pdflatex = (extra = "") => `pdflatex -interaction=nonstopmode -synctex=1 ${extra} ${job}.tex`.replace(/\s+/g, " ");
    const sizes = async () => {
      const out = await alpine.inside(
        run, `cd ${dir} && wc -c ${job}.log ${job}.synctex.gz 2>/dev/null | head -2`
      );
      return out.output.trim().split(/\r?\n/).map((l) => l.trim());
    };

    // Settle the document first (pass, bibtex, pass), so the timed variants
    // below are all warm recompiles of the same settled state.
    const w1 = await timed("warm pass 1 (console)", () => pass(pdflatex()));
    await timed("warm bibtex", () => pass(`bibtex ${job}`));
    const w2 = await timed("warm pass 2 (console)", () => pass(pdflatex()));
    const logSize = await sizes();
    console.log(`  artifacts: ${logSize.join(" | ")}`);
    console.log(`  pass ok: ${w1.ok} then ${w2.ok}`);
    const diag = await alpine.inside(
      run,
      `cd ${dir} && ls -l ${job}.pdf ${job}.synctex.gz 2>&1 | head -3; ` +
      `grep -c '^!' ${job}.log; grep -a -A3 '^!' ${job}.log | head -16; ` +
      `grep -a 'Output written' ${job}.log | tail -1; tail -4 ${job}.log`
    );
    console.log(diag.output.trim().split(/\r?\n/).map((l) => `    ${l}`).join("\n"));
    if (!sources.length || /No such file or directory/.test(diag.output) ||
        !/Output written/.test(diag.output)) {
      throw new Error("the sample did not compile; fix that before timing variants");
    }

    // console twice and redirect twice: the delta is ~1 s on a ~30 s pass, so
    // a single pair would not separate it from the run-to-run spread.
    await timed("pass 3 (console)", () => pass(pdflatex()));
    const r4 = await timed("pass 4 (redirect)", () => pass(pdflatex() + " > /dev/null"));
    await timed("pass 5 (console again)", () => pass(pdflatex()));
    const r6 = await timed("pass 6 (redirect again)", () => pass(pdflatex() + " > /dev/null"));
    const r7 = await timed("pass 7 (redirect, nosynctex)", () => pass(pdflatex("-synctex=0") + " > /dev/null"));
    const r8 = await timed("pass 8 (redirect, draftmode)", () => pass(pdflatex("-draftmode") + " > /dev/null"));
    console.log(`  variant ok: ${r4.ok} ${r6.ok} ${r7.ok} ${r8.ok}`);

    // The console itself, priced: 1 MB printed with and without redirection.
    const gen = `awk 'BEGIN{for(i=0;i<60000;i++) print "0123456789abcdef"}'`;
    await timed("1 MB to console", () => guestFs.rc(run, gen, 300000));
    await timed("1 MB to /dev/null", () => guestFs.rc(run, `${gen} > /dev/null`, 300000));

    console.log(JSON.stringify({ nproc: cores.output.trim(), sample: `${dir}/${job}.tex`, steps }, null, 2));
  } finally {
    emulator.destroy();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
