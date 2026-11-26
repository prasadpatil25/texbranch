// Compile one or more project directories inside the built TeX image.
//
// This is the template corpus gate: boot the image headless in Node, stage a
// project through the same 9p-and-tar path the page uses, and run the machine
// chain exactly as the page does -- planning imports, installing what the
// machine lacks from the baked TeX Live mirror, and reporting the log. It is a
// development harness, not a product path.
//
//   node spikes/tex/compile-sample.mjs texs/overleaf/formal-letter-official-addressee
//   node spikes/tex/compile-sample.mjs --compiler=xelatex --keep texs/overleaf/inria
//   node spikes/tex/compile-sample.mjs --compiler=auto --all texs/overleaf
//
// Needs spikes/tex/image/tex-disk.img, owner.map, repo.json, and
// spikes/tex/tlnet/archive/ for packages the image does not carry.

import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import * as texFiles from "../../src/tex/files.js";
import { compile } from "../../src/tex/compile.js";
import { parse as parseLog } from "../../src/tex/log.js";
import { parseOwnerMap } from "../../src/tex/packages.js";
import { chooseMain } from "../../src/tex/maindoc.js";
import { CMDLINE } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const IMAGE = join(HERE, "image", "tex-disk.img");
const META = JSON.parse(readFileSync(join(HERE, "image", "image.json"), "utf8"));
const ARCHIVE = join(HERE, "tlnet", "archive");
const VM_MEMORY = 512 * 1024 * 1024;
const PASS_TIMEOUT_MS = 1800000;

const args = process.argv.slice(2);
const flag = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const ALL = args.includes("--all");
const KEEP = args.includes("--keep");
const COMPILER = flag("compiler");
const dirs = args.filter((a) => !a.startsWith("--")).map((p) => join(ROOT, p));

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

function projectFiles(dir) {
  return walk(dir).filter((f) => !/(^|\/)(?:\.git|__MACOSX)(\/|$)/.test(f.path));
}

function isTex(path) { return /\.(?:tex|ltx)$/i.test(path); }
function text(files, path) {
  const file = files.find((f) => f.path === path);
  return file ? new TextDecoder().decode(file.bytes) : "";
}

function chooseProjectMain(files, requested = null) {
  if (requested) return requested.replace(/\.tex$/i, "");
  const main = files.find((f) => /^main\.tex$/i.test(f.path));
  if (main) return "main";
  const roots = files.filter((f) => isTex(f.path) && !f.path.includes("/") && /\\documentclass/.test(text(files, f.path)));
  const picked = chooseMain({ files: roots.map((f) => f.path) });
  if (picked) return picked.replace(/\.tex$/i, "");
  const any = files.filter((f) => isTex(f.path) && /\\documentclass/.test(text(files, f.path)));
  return any.length ? any[0].path.replace(/\.tex$/i, "") : "main";
}

// Which engine a project asks for. The gallery's sources name XeTeX-only
// features in the main file or in a class/theme they ship; a pdflatex pass
// stops on the first of them, so --all needs one answer per project rather
// than one compiler for the folder. The tests are the features that cannot
// run under pdfTeX, not the packages that merely prefer XeTeX.
const XETEX_ONLY = /\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{[^}]*(?:fontspec|unicode-math|polyglossia|xeCJK)[^}]*\}|\\set(?:main|sans|mono|math)font\b|\\newfontfamily\b|\\newfontface\b/;
const LUATEX_ONLY = /\\(?:directlua|latelua)\b|\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{luacode\}/;

function withoutComments(source) {
  return source.replace(/(^|[^\\])%.*$/gm, "$1");
}

function detectCompiler(files) {
  for (const file of files) {
    if (!/\.(?:tex|sty|cls)$/i.test(file.path)) continue;
    const source = withoutComments(new TextDecoder().decode(file.bytes));
    if (LUATEX_ONLY.test(source)) return "lualatex";
    if (XETEX_ONLY.test(source)) return "xelatex";
  }
  return "pdflatex";
}

// A folder compiled with --all shares one /project across projects. Removing
// only the source files left the previous job's .aux, .toc and .log behind,
// and the next project read them: an exam's aux followed by a report made the
// report fail with an undefined control sequence, while the same report alone
// compiled cleanly.
async function clearProject(run, emulator) {
  const stale = await texFiles.list(run, emulator).catch(() => []);
  if (stale.length) await texFiles.apply(run, emulator, { removes: stale });
}

function readIndex() {
  if (!existsSync(join(HERE, "image", "owner.map"))) return null;
  const map = parseOwnerMap(readFileSync(join(HERE, "image", "owner.map"), "utf8"));
  const repo = new Map(Object.entries(JSON.parse(readFileSync(join(HERE, "image", "repo.json"), "utf8"))));
  return { map, repo };
}

async function loadContainers(run, emulator, repo, names, onDisk) {
  const wanted = [...new Set(names)].filter((name) => repo.get(name)?.tl && !onDisk.has(name));
  for (const name of wanted) {
    const entry = repo.get(name);
    const file = entry.file;
    const path = join(ARCHIVE, file);
    if (!existsSync(path)) throw new Error(`${name}'s container ${file} is not in ${ARCHIVE}`);
    if (await alpine.archivesPresent(run, [file]).then((s) => s.has(file))) { onDisk.add(name); continue; }
    await emulator.create_file(file, new Uint8Array(readFileSync(path)));
    await alpine.stage(run, { name: file, dir: alpine.TL_ARCHIVE });
    onDisk.add(name);
    console.log(`    staged ${file} (${(statSync(path).size / 1048576).toFixed(1)} MB)`);
  }
}

async function main() {
  if (!existsSync(IMAGE)) throw new Error(`no ${IMAGE}`);
  const index = readIndex();
  const dirsToRun = ALL && dirs.length
    ? dirs.flatMap((dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)))
    : dirs;
  if (!dirsToRun.length) throw new Error("name a project directory, or --all <folder>");

  console.log(`booting ${IMAGE}`);
  const started = Date.now();
  const { emulator, run } = await boot();
  console.log(`  prompt in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  const results = [];
  try {
    await guestFs.open(run, { allowFormat: false });
    await alpine.bootstrap(run, { name: "unused", installed: undefined, verify: false });
    if (index && existsSync(join(ROOT, "spikes/tex/tlnet/tlpkg/texlive.tlpdb"))) {
      // The image carries the mirror's local tlpdb already; nothing to do.
    }
    if (index) await alpine.ensureTexmfFontconfig(run);

    for (const dir of dirsToRun) {
      const name = relative(join(ROOT, "texs"), dir) || dir;
      console.log(`\n== ${name}`);
      const files = projectFiles(dir);
      if (!files.some((f) => isTex(f.path) && /\\documentclass/.test(text(files, f.path)))) {
        console.log("  skipped: no \\documentclass in any .tex");
        results.push({ project: name, skipped: "no document" });
        continue;
      }
      const job = chooseProjectMain(files, flag("job"));
      const compiler = COMPILER === "auto" ? detectCompiler(files) : COMPILER || "pdflatex";
      const onDisk = new Set();
      let installed = [];
      const autoInstall = index ? {
        map: index.map,
        maxRounds: 3,
        installable: new Set(index.repo.keys()),
        fontPackage: (pkg) => { const e = index.repo.get(pkg); return !!(e && e.tl && e.maps); },
        entry: (pkg) => index.repo.get(pkg) || null,
        install: async (names) => {
          await loadContainers(run, emulator, index.repo, names, onDisk);
          const tl = names.filter((n) => index.repo.get(n)?.tl);
          const apk = names.filter((n) => !index.repo.get(n)?.tl);
          const added = [];
          let output = "";
          if (tl.length) {
            const result = await alpine.installFromTl(run, { names: tl, repo: index.repo });
            added.push(...result.added);
            output += result.output;
            installed.push(...result.added);
          }
          if (apk.length) {
            const result = await alpine.installFromRepo(run, { names: apk, repo: index.repo });
            added.push(...result.added);
            output += result.output;
            installed.push(...result.added);
          }
          return { added, output };
        }
      } : null;

      const writes = files.map((f) => ({ path: f.path, bytes: f.bytes }));
      try {
        await clearProject(run, emulator);
        await texFiles.apply(run, emulator, { writes, removes: [] });
        const result = await compile(run, emulator, {
          job, compiler, autoInstall, timeoutMs: PASS_TIMEOUT_MS,
          onStep: (e) => {
            if (e.type === "pass") process.stdout.write(`    pass ${e.pass}${e.attempts > 1 ? ` (attempt ${e.attempts})` : ""}: ${e.code} ${(e.ms / 1000).toFixed(1)}s\n`);
            if (e.type === "installed") console.log(`    install ${e.added.join(", ") || e.packages.join(", ")}`);
            if (e.type === "missing") console.log(`    missing ${e.files.join(", ")}`);
          }
        });
        const pages = result.log?.pages ?? null;
        const errors = result.log?.errors || [];
        const missing = result.log?.missingFiles || [];
        const undefinedRefs = (result.log?.references || []).length;
        const undefinedCites = (result.log?.citations || []).length;
        const row = {
          project: name, job, compiler: result.compiler, pages,
          errors: errors.length, missing: missing.length,
          undefinedReferences: undefinedRefs, undefinedCitations: undefinedCites,
          passes: result.passes.length, installed, pdf: result.pdf ? result.pdf.length : 0,
          converged: result.converged
        };
        results.push(row);
        console.log(`  -> ${JSON.stringify(row)}`);
        if (errors.length) console.log(`    first error: ${errors[0].message || errors[0].text || JSON.stringify(errors[0])}`);
        if (missing.length) console.log(`    missing: ${missing.slice(0, 8).join(", ")}`);
      } catch (err) {
        results.push({ project: name, skipped: err.message });
        console.log(`  -> failed: ${err.message}`);
      } finally {
        if (!KEEP) await texFiles.apply(run, emulator, { writes: [], removes: files.map((f) => f.path) }).catch(() => {});
      }
    }
  } finally {
    emulator.destroy();
  }
  console.log(`\n${JSON.stringify(results, null, 2)}`);
  const failed = results.filter((r) => r.errors || !r.pdf || r.undefinedCitations || r.undefinedReferences);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => { console.error(err); process.exit(1); });
