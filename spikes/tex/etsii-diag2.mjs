// Where does the edited Plantilla main.tex hang, if it hangs?
//
//   node spikes/tex/etsii-diag2.mjs
//
// Stages the whole folder (with the includegraphics edit), installs the four
// packages the image lacks, then runs ONE pdflatex pass with the console
// visible (compile() redirects it to /dev/null, which is why a hang there is
// blind). Prints the console tail either way.

import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import * as texFiles from "../../src/tex/files.js";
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

const started = Date.now();
const { emulator, run, term } = await boot();
console.log(`prompt in ${((Date.now() - started) / 1000).toFixed(1)} s`);
try {
  await guestFs.open(run, { allowFormat: false });
  await alpine.bootstrap(run, { name: "unused", installed: undefined, verify: false });
  if (existsSync(join(HERE, "image", "owner.map"))) await alpine.ensureTexmfFontconfig(run);

  const stale = await texFiles.list(run, emulator).catch(() => []);
  if (stale.length) await texFiles.apply(run, emulator, { removes: stale });
  await texFiles.apply(run, emulator, { writes: walk(SAMPLE), removes: [] });
  console.log(`staged ${walk(SAMPLE).length} files`);

  // The four packages this document needs that the image lacks -- the state
  // right after the app's install steps, which is where the hang happened.
  await autoInstall.install(["fontawesome5", "babel-spanish", "logreq", "etoolbox"]);

  console.log("one pass, console visible:");
  const t0 = Date.now();
  const res = await alpine.inside(run,
    "cd /project && pdflatex -interaction=nonstopmode main.tex",
    { timeoutMs: 900000 });
  console.log(`pass: ${res.ok ? "ok" : "FAILED"} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log("--- console tail ---");
  console.log(term.tail.split("\n").slice(-30).join("\n"));
} finally {
  await emulator.destroy();
}
