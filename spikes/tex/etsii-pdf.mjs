// Build SquareWave.pdf from the committed SquareWave.pgf, on the machine.
//
// The template's own snippet (main.tex ~line 1400) saves both formats:
//   plt.savefig("SquareWave.pgf", format="pgf")
//   plt.savefig("SquareWave.pdf", dpi=400)
// Only the .pgf is committed. This makes the missing one the same way the
// document would: a one-page wrapper that inputs the pgf, compiled to a PDF
// whose media box is the pgf's own bounding box (6in x 4in, read from the
// file's \pgfpathrectangle). main.tex's \scalebox{1.1}{\input{...}} becomes
// \scalebox{1.1}{\includegraphics{SquareWave.pdf}}; the natural size of the
// included PDF is the same 6in x 4in, so the placement is identical.
//
// Run AFTER the user approves the edit, on the pristine image (the repo's
// texs/ copy is the input; the PDF lands beside it):
//
//   node spikes/tex/etsii-pdf.mjs
//
// Needs spikes/tex/image/tex-disk.img. The image file is not modified.

import { createRequire } from "node:module";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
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
const SAMPLE = join(ROOT, "texs", "Plantilla_LaTeX_TFT_ETSII");
const VM_MEMORY = 512 * 1024 * 1024; // the build in Node refuses 1 GiB; see compile-cost.mjs
const PASS_TIMEOUT_MS = 1800000;
const ARCHIVE = join(HERE, "tlnet", "archive");
const map = parseOwnerMap(readFileSync(join(HERE, "image", "owner.map"), "utf8"));
const repo = new Map(Object.entries(JSON.parse(readFileSync(join(HERE, "image", "repo.json"), "utf8"))));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Same shape as etsii-cost.mjs's install path: the four packages the image
// does not carry, from the baked TeX Live mirror. Built inside main(), where
// the booted emulator and its runner live.
function makeAutoInstall(run, emulator) {
  const onDisk = new Set();
  return {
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
        console.log(`    staged ${entry.file}`);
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
}

function logStep(tag) {
  return (e) => {
    if (e.type === "pass") console.log(`    [${tag}] pass ${e.pass}${e.attempts > 1 ? ` attempt ${e.attempts}` : ""}: ${e.code} ${(e.ms / 1000).toFixed(1)}s`);
    if (e.type === "installed") console.log(`    [${tag}] installed ${(e.added || e.packages || []).join(", ")}`);
    if (e.type === "missing") console.log(`    [${tag}] missing ${e.files.join(", ")}`);
  };
}

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "__MACOSX" || entry.name === "squarewave-wrapper.tex") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, base));
    else if (entry.isFile()) out.push({ path: relative(base, path).split("\\").join("/"), bytes: new Uint8Array(readFileSync(path)) });
  }
  return out;
}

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
    cmdline: (await import("../../app/guest-image.js")).CMDLINE,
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

async function main() {
  console.log(`booting ${IMAGE}`);
  const started = Date.now();
  const { emulator, run } = await boot();
  console.log(`  prompt in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  // The bounding box is the pgf's own: the wrapper's page is exactly that.
  const pgf = readFileSync(join(SAMPLE, "SquareWave.pgf"), "utf8");
  const box = /\\pgfpathrectangle\{\\pgfpointorigin\}\{\\pgfqpoint\{([\d.]+)in\}\{([\d.]+)in\}\}/.exec(pgf);
  if (!box) throw new Error("no bounding box found in SquareWave.pgf");
  const [w, h] = [box[1], box[2]];
  const wrapper = `\\documentclass{article}
\\usepackage{pgf}
\\usepackage[paperwidth=${w}in,paperheight=${h}in,margin=0pt,noheadfoot]{geometry}
\\pdfobjcompresslevel=0
\\pagestyle{empty}
\\begin{document}
\\thispagestyle{empty}
\\noindent\\input{SquareWave.pgf}%
\\end{document}
`;

  try {
    await guestFs.open(run, { allowFormat: false });
    await alpine.bootstrap(run, { name: "unused", installed: undefined, verify: false });

    await texFiles.apply(run, emulator, {
      writes: [
        { path: "SquareWave.pgf", bytes: new Uint8Array(readFileSync(join(SAMPLE, "SquareWave.pgf"))) },
        { path: "squarewave-wrapper.tex", bytes: new TextEncoder().encode(wrapper) }
      ],
      removes: []
    });

    const started2 = Date.now();
    const pass = await alpine.inside(run,
      "cd /project && pdflatex -interaction=nonstopmode squarewave-wrapper.tex",
      { timeoutMs: 600000 });
    console.log(`wrapper: ${pass.ok ? "ok" : "FAILED: " + pass.output} in ${((Date.now() - started2) / 1000).toFixed(1)} s`);
    if (!pass.ok) throw new Error("the wrapper compile failed");

    const pdf = await texFiles.readDiskFile(run, emulator, { path: "project/squarewave-wrapper.pdf" });
    const text = new TextDecoder().decode(pdf);
    const media = /\/MediaBox\s*\[([^\]]+)\]/.exec(text);
    if (!media) throw new Error("the wrapper's PDF has no MediaBox: " + text.slice(0, 400));
    console.log(`  MediaBox raw: [${media[1].trim()}]`);
    const [x0, y0, x1, y1] = media[1].trim().split(/\s+/).map(Number);
    const pts = (inches) => Math.round(inches * 72);
    if (x0 !== 0 || y0 !== 0 || Math.abs(x1 - pts(w)) > 1 || Math.abs(y1 - pts(h)) > 1) {
      throw new Error(`the PDF's box ${x0} ${y0} ${x1} ${y1} is not the pgf's ${w}in x ${h}in`);
    }
    const target = join(SAMPLE, "SquareWave.pdf");
    writeFileSync(target, pdf);
    console.log(`wrote ${target} (${(pdf.length / 1024).toFixed(1)} KB) from SquareWave.pgf (${w}in x ${h}in)`);

    // Phase 2: the edited document, whole folder, one compile with the app's
    // install path -- the same first compile the user would get after this
    // edit. Proves the includegraphics line finds SquareWave.pdf and the
    // document still reaches its PDF with no errors. The preamble format is
    // not used here: the user's session builds it after this compile, like
    // any other clean one.
    const stale = await texFiles.list(run, emulator).catch(() => []);
    if (stale.length) await texFiles.apply(run, emulator, { removes: stale });
    await texFiles.apply(run, emulator, { writes: walk(SAMPLE), removes: [] });

    const tVerify = Date.now();
    const result = await compile(run, emulator, {
      job: "main", compiler: "pdflatex", autoInstall: makeAutoInstall(run, emulator),
      digestAfterMs: null, timeoutMs: 1800000,
      onStep: logStep("verify")
    });
    const errors = result.log.errors.length;
    const m = /Output written on (\S+) \((\d+) pages/.exec(result.logText || "");
    console.log(`verify: ${result.passes.length} pass(es), ${errors} error(s), pages: ${m ? m[2] : "?"}, total ${((Date.now() - tVerify) / 1000).toFixed(1)} s`);
    if (errors) throw new Error("the edited document compiled with errors");
    if (!m) throw new Error("the edited document did not report Output written");
  } finally {
    await emulator.destroy();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
