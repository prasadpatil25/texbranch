// Build the prebuilt TeX disk image: Alpine, the prepared package set, and the
// rest of the distribution as a local apk repository, on one ext2 disk.
//
// This is the page's provisioning done once, headless, and made permanent. It
// boots the same emulator through the same guest helpers (format, unpack, apk
// install, all through the 9p share), so what it produces is the disk a user
// would have built by pressing Install TeX -- plus the repository and owner map
// that let a later compile install what a document imports without a network.
// The dump is what the page streams as the machine's base image; branches built
// on it hold only their own writes.
//
// The repository is every texmf-dist-* package a compile can need: the family
// minus -doc and -examples (source and prose for reading, gigabytes of it),
// minus -dbg, and minus binextra (a symlink farm for tools no compile in this
// app runs: latexmk, texdoc and friends). The engines are the prepared set's
// job now -- it installs texlive-xetex, texlive-luatex and texlive-dvi, since
// the editor's compiler menu offers all four Overleaf names -- so their trees
// are installed content, not repository members. The one exclusion that is
// about size rather than need is fontsextra: 897 MB compressed and 2070 MB
// installed, which cannot fit a disk a browser will hand back. What a document
// actually names instead arrives as a synthetic package: fontawesome5 and lato
// are packed from their CTAN archives by make-apk.mjs, checked into extras/,
// and join the repository as ordinary members. The owner map is built from the
// archives' own file lists, so what it says a package provides is what the
// package actually contains. There is no APKINDEX: apk index drops any package
// whose dependencies it cannot see, and this repository is partial by design
// (its members lean on the installed database), so instead repo.json names
// every package's file and the packages here it depends on, and installs hand
// apk the files by path.
//
// Run from anywhere:  node spikes/tex/build-image.mjs
// Needs manifest.json, packages/ and index/ from prepare.mjs. Takes one to
// two hours; most of it is the same apk install the spike measured at 2243 s,
// plus the format triggers and, at the end, a smoke compile per engine -- the
// four compilers and dvipdfmx -- so the image is not shipped on "installed"
// alone.
//
// The output is spikes/tex/image/tex-disk.img and image.json beside it, both
// gitignored: 2.5 GB of build product, regenerable by rerunning this.

import { createRequire } from "node:module";
import { readFileSync, writeFileSync, readdirSync, openSync, writeSync, closeSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import { CMDLINE } from "../../app/guest-image.js";
import { parseIndex, resolve, tarFileText, fetchAll } from "./prepare.mjs";
import { ownerMap, repoIndexFrom } from "./repo-index.mjs";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PACKAGE_DIR = join(HERE, "packages");
const EXTRA_DIR = join(HERE, "extras");
const IMAGE_DIR = join(HERE, "image");
const IMAGE_PATH = join(IMAGE_DIR, "tex-disk.img");
const META_PATH = join(IMAGE_DIR, "image.json");
const OWNER_MAP_PATH = join(IMAGE_DIR, "owner.map");
const REPO_JSON_PATH = join(IMAGE_DIR, "repo.json");

const ROOTFS_NAME = "alpine-minirootfs-3.20.10-x86.tar.gz";
const ROOTFS = join(ROOT, "vendor", "alpine", ROOTFS_NAME);

// 2560 MiB, not the page's 1792: an image-backed machine reaches its disk
// through v86's streamed buffer rather than one ArrayBuffer, so the browser
// ceiling that bounds PROFILE.diskMb does not apply -- and the room is what
// lets a document pull language and font collections out of the repository
// without filling the disk the compile is using.
const DISK_MB = 2560;
const DISK_SIZE = DISK_MB * 1024 * 1024;
const VM_MEMORY = 1024 * 1024 * 1024;
const FORMAT_TIMEOUT_MS = 1200000;     // mke2fs on 2.5 GiB writes ~100 MB of metadata
// The install is one apk invocation: unpack ~700 MB of texmf, then apk's own
// post-install triggers -- mktexlsr and updmap-sys walk the whole tree, and on
// this emulator that is an hour of guest time by itself. The timeout is a
// safety net, not a schedule: a run whose updmap was still generating at the
// hour mark died with the disk in memory, so it is set well past anything
// observed.
const INSTALL_TIMEOUT_MS = 9000000;    // 2.5 h

// Family members the repository does not carry: the documentation and example
// packages, the meta-packages -- the repository names its members explicitly,
// so a meta that only pulls others would be one line of indirection for
// nothing -- and binextra, whose symlink farm exposes tools the compile chain
// does not run. The engine packages are not here because the prepared set
// installs them; a machine whose seeds change would see them reappear in the
// repository through this list alone.
const EXCLUDE = new Set([
  "texlive", "texlive-binextra", "texlive-context", "texlive-dbg", "texlive-dev",
  "texlive-doc", "texlive-full", "texlive-langextra",
  "texlive-most",
  "texmf-dist", "texmf-dist-binextra", "texmf-dist-binextra-doc", "texmf-dist-binextra-examples",
  "texmf-dist-context", "texmf-dist-context-doc", "texmf-dist-context-examples",
  "texmf-dist-doc", "texmf-dist-examples", "texmf-dist-full", "texmf-dist-full-examples",
  "texmf-dist-fontsextra", "texmf-dist-fontsextra-doc", "texmf-dist-fontsextra-examples",
  "texmf-dist-lang", "texmf-dist-luatex-doc", "texmf-dist-luatex-examples",
  "texmf-dist-most", "texmf-dist-most-examples",
  "texmf-dist-xetex-doc", "texmf-dist-xetex-examples"
]);
const EXCLUDE_SUFFIX = /-(doc|examples|dbg)$/;

const sleep = (ms) => new Promise((resolve_) => setTimeout(resolve_, ms));
const mb = (bytes) => (bytes / 1048576).toFixed(1);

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

/** Boot the same headless machine run.mjs boots, with our disk buffer kept for the dump. */
async function boot() {
  const diskBuffer = new ArrayBuffer(DISK_SIZE);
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
    hda: { buffer: diskBuffer },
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
  return { emulator, run, term, diskBuffer };
}

// ------------------------------------------------------------ what goes in

/** The 62 prepared packages, from the manifest prepare.mjs wrote. */
function preparedSet() {
  const path = join(HERE, "manifest.json");
  if (!existsSync(path)) {
    throw new Error("no spikes/tex/manifest.json; run node spikes/tex/prepare.mjs first");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The extra packages: the texmf-dist family minus what is installed, what a
 * compile cannot need, and what cannot fit -- resolved to a closure against
 * the same indexes prepare.mjs used, with the minirootfs and the prepared set
 * as the satisfied base.
 */
async function extraSet(index, manifest) {
  const installedNames = new Set(manifest.packages.map((p) => p.name));

  const rootfsPath = join(ROOT, "vendor", "alpine", ROOTFS_NAME);
  const provided = (pkg) => (pkg.p || "").split(/\s+/)
    .map((t) => t.replace(/=.*$/, "")).filter(Boolean);

  const base = { names: new Map(), provides: new Set() };
  const installedDb = parseIndex(await tarFileText(rootfsPath, "lib/apk/db/installed"), "base");
  for (const pkg of installedDb) {
    base.names.set(pkg.P, pkg);
    for (const token of provided(pkg)) base.provides.add(token);
  }
  const byName = new Map();
  for (const pkg of index) if (!byName.has(pkg.P)) byName.set(pkg.P, pkg);
  for (const name of installedNames) {
    const pkg = byName.get(name);
    if (!pkg) continue;
    base.names.set(pkg.P, pkg);
    for (const token of provided(pkg)) base.provides.add(token);
  }

  const family = index.filter((p) => p.P.startsWith("texmf-dist") || p.P.startsWith("texlive"));
  const seeds = family
    .filter((p) => !installedNames.has(p.P) && !EXCLUDE.has(p.P) && !EXCLUDE_SUFFIX.test(p.P))
    .map((p) => p.P);

  const { chosen, unresolved } = resolve(seeds, index, base);
  if (unresolved.length) {
    throw new Error(`unresolved dependencies in the repository set: ${unresolved.join(", ")}`);
  }
  return chosen.filter((p) => !installedNames.has(p.P));
}

// ------------------------------------------------------------------- main

async function main() {
  console.log(`building a ${DISK_MB} MiB TeX image`);

  // The indexes, exactly as prepare.mjs fetched them.
  const index = [];
  for (const repo of ["main", "community"]) {
    const gz = readFileSync(join(HERE, "index", `APKINDEX.${repo}.tar.gz`));
    index.push(...parseIndex(gunzipSync(gz).toString("utf8"), repo));
  }

  const manifest = preparedSet();
  const extras = await extraSet(index, manifest);

  // Packages built here rather than fetched, as the header says. They are
  // already in extras/ (checked in, or rebuilt with make-apk.mjs), so they
  // skip the fetch that would ask the CDN for a file it does not have. Both
  // name the fonts from texmf-dist-fontsextra the repository cannot carry.
  const SYNTHETIC = [
    { P: "texmf-dist-fontawesome5", V: "2024.0-r0", I: "1266361" },
    { P: "texmf-dist-lato", V: "2024.0-r0", I: "44433732" }
  ];
  for (const pkg of SYNTHETIC) {
    const file = `${pkg.P}-${pkg.V}.apk`;
    const path = join(EXTRA_DIR, file);
    if (!existsSync(path)) {
      throw new Error(`${file} is missing from spikes/tex/extras; ` +
        `build it with: node spikes/tex/make-apk.mjs`);
    }
    extras.push({ ...pkg, D: "", S: String(statSync(path).size), synthetic: true });
  }
  extras.sort((a, b) => a.P.localeCompare(b.P));
  const extraBytes = extras.reduce((sum, p) => sum + Number(p.S || 0), 0);
  console.log(`prepared set: ${manifest.packages.length} packages (${mb(manifest.compressedBytes)} MB compressed)`);
  console.log(`repository:   ${extras.length} packages (${mb(extraBytes)} MB compressed, ` +
    `${mb(extras.reduce((sum, p) => sum + Number(p.I || 0), 0))} MB installed)`);

  if (!existsSync(EXTRA_DIR)) mkdirSync(EXTRA_DIR, { recursive: true });
  console.log(`fetching the repository set into spikes/tex/extras`);
  const { fetched, reused } = await fetchAll(extras.filter((p) => !p.synthetic), EXTRA_DIR);
  console.log(`  ${fetched} fetched, ${reused} already present`);

  console.log(`building the owner map from the archives' file lists`);
  const { text: mapText, maps, mapFiles } = await ownerMap(manifest.packages, extras, {
    packageDir: PACKAGE_DIR,
    extraDir: EXTRA_DIR
  });
  const mapBytes = new TextEncoder().encode(mapText);
  console.log(`  ${mapText.split("\n").length - 1} files, ${mb(mapBytes.length)} MB, ` +
    `${maps.size} packages with font maps`);

  // The repository index a later compile reads, repo.json beside owner.map;
  // refresh-repo.mjs serves the same shape at runtime. The construction lives
  // in repo-index.mjs so the image's copy and the served copy cannot drift.
  const repoIndex = repoIndexFrom(extras, maps, mapFiles);
  const repoBytes = new TextEncoder().encode(JSON.stringify(repoIndex, null, 2) + "\n");
  const repoEdges = extras.reduce((n, pkg) => n + repoIndex[pkg.P].deps.length, 0);
  console.log(`  repository index: ${extras.length} packages, ${repoEdges} in-repository dependencies`);

  // ------------------------------------------------------------- the guest
  if (!existsSync(IMAGE_DIR)) mkdirSync(IMAGE_DIR, { recursive: true });
  writeFileSync(OWNER_MAP_PATH, mapBytes);
  writeFileSync(REPO_JSON_PATH, repoBytes);

  console.log(`\nbooting the guest`);
  const { emulator, run, term, diskBuffer } = await boot();

  const t0 = Date.now();
  const step = (label) => process.stdout.write(`  ${label} ...`);

  step("format");
  await guestFs.format(run, { timeoutMs: FORMAT_TIMEOUT_MS });
  await guestFs.open(run, { allowFormat: false });
  console.log(" ok");

  step(`stage rootfs, ${manifest.packages.length} prepared, ${extras.length} repository packages, owner map`);
  await emulator.create_file(ROOTFS_NAME, new Uint8Array(readFileSync(ROOTFS)));
  for (const pkg of manifest.packages) {
    await emulator.create_file(pkg.file, new Uint8Array(readFileSync(join(PACKAGE_DIR, pkg.file))));
  }
  for (const pkg of extras) {
    const file = `${pkg.P}-${pkg.V}.apk`;
    await emulator.create_file(file, new Uint8Array(readFileSync(join(EXTRA_DIR, file))));
  }
  await emulator.create_file("owner.map", mapBytes);
  await emulator.create_file("repo.json", repoBytes);
  console.log(" ok");

  step("unpack Alpine");
  await alpine.bootstrap(run, { name: ROOTFS_NAME, onStep: () => {} });
  console.log(" ok");

  step("silence apk's repository line");
  // bootstrap pointed apk at /var/cache/packages, which holds no APKINDEX, so
  // every apk command would warn about the unreadable directory. Installs here
  // name files directly, so no repository line is wanted.
  await alpine.inside(run,
    `echo '# packages install from files on this disk; no repository is configured' > /etc/apk/repositories`);
  console.log(" ok");

  console.log(`  apk install (the prepared set; this is the long part)`);
  const stop = heartbeat(term, "apk");
  try {
    await alpine.installPackages(run, {
      names: manifest.packages.map((p) => p.file),
      timeoutMs: INSTALL_TIMEOUT_MS,
      onStep: (s) => {
        if (s.type === "installed") process.stdout.write(`    ${s.added.length} packages on disk\n`);
      }
    });
  } catch (err) {
    // Same tolerance as the spike: a failed post-install trigger leaves every
    // package unpacked, and what matters is that the tools run. The probe gets
    // its own generous timeout -- the machine may still be chewing through the
    // aborted command, and answering late is fine, answering never is not.
    let probe = null;
    try {
      probe = await alpine.inside(run, "command -v pdflatex", { timeoutMs: 900000 });
    } catch { /* the machine never came back; the original error says more */ }
    if (!probe || !/pdflatex/.test(probe.output)) throw err;
    console.log(`    apk reported: ${String(err.message).slice(0, 200)} — pdflatex is present, continuing`);
  } finally {
    stop();
  }

  // The install's tolerance is not a promise that every engine works: the
  // trigger's fmtutil-sys --all builds the formats it can and shrugs at the
  // rest. So the build asks each of the menu's four engines -- and dvipdfmx,
  // the converter the LaTeX option rides on -- to compile a minimal document.
  // An engine whose format the trigger skipped gets fmtutil called for it by
  // name and one retry; a document that still will not compile fails the
  // build here -- an hour in -- rather than on a user's first compile. The
  // lualatex pass also generates LuaTeX's font cache once, at build time,
  // instead of leaving it to the first LuaLaTeX compile in someone's browser.
  step("smoke-compile one document per engine");
  // printf, not echo: the document's backslashes are not for the shell. Each
  // run wipes the directory first, so the artifact checked is the one the run
  // just wrote, and the directory goes away after -- /tmp is on the disk
  // image, and a build's own scratch has no business lasting in it.
  for (const engine of ["pdflatex", "latex", "xelatex", "lualatex", "dvipdfmx"]) {
    const which = await alpine.inside(run, `command -v ${engine}`);
    if (!which.ok) throw new Error(`${engine} is not on the disk after the install`);
  }
  await alpine.inside(run,
    "mkdir -p /tmp/smoke && printf '%s\\n' " +
    "'\\documentclass{article}' '\\begin{document}ok\\end{document}' > /tmp/smoke/t.tex");
  const smoke = async (name, command, artifact, format = null) => {
    const runOnce = async () => {
      const started = Date.now();
      const result = await alpine.inside(run,
        `cd /tmp/smoke && rm -f t.pdf t.dvi t.log t.aux && ${command}`, { timeoutMs: 1800000 });
      const made = await alpine.inside(run, `test -f /tmp/smoke/${artifact}`);
      return {
        ok: result.ok && made.ok,
        secs: ((Date.now() - started) / 1000).toFixed(1),
        output: String(result.output)
      };
    };
    let attempt = await runOnce();
    if (!attempt.ok && format) {
      console.log(`    ${name} failed; building ${format} with fmtutil and retrying`);
      await alpine.inside(run, `fmtutil-sys --byfmt ${format}`, { timeoutMs: 1800000 });
      attempt = await runOnce();
    }
    if (!attempt.ok) {
      throw new Error(`${name} did not compile the smoke document: ` +
        `${attempt.output.trim().slice(-400)}`);
    }
    console.log(`    ${name}: ${attempt.secs} s`);
  };
  await smoke("pdflatex", "pdflatex -interaction=nonstopmode t.tex", "t.pdf", "pdflatex");
  await smoke("latex", "latex -interaction=nonstopmode t.tex", "t.dvi", "latex");
  await smoke("xelatex", "xelatex -interaction=nonstopmode t.tex", "t.pdf", "xelatex");
  await smoke("lualatex", "lualatex -interaction=nonstopmode t.tex", "t.pdf", "lualatex");
  await smoke("dvipdfmx", "latex -interaction=nonstopmode t.tex >/dev/null 2>&1; dvipdfmx -q -E t.dvi", "t.pdf");
  await alpine.inside(run, "rm -rf /tmp/smoke");
  console.log(" ok");

  step(`stage the repository (${mb(extraBytes)} MB) into ${alpine.CACHE}`);
  let staged = 0;
  for (const pkg of extras) {
    await alpine.stage(run, { name: `${pkg.P}-${pkg.V}.apk` });
    staged++;
    if (staged % 10 === 0 || staged === extras.length) {
      process.stdout.write(` ${staged}/${extras.length}\r  stage the repository`);
    }
  }
  await alpine.stage(run, { name: "owner.map" });
  await alpine.stage(run, { name: "repo.json" });
  console.log(" ok");

  step("validate the repository");
  // The runtime call shape, exactly: file paths, in-repository dependencies in
  // the same invocation, everything else resolved against the installed
  // database. Every file is simulated, not just a sample, so a dependency the
  // index above missed cannot hide until a user's compile meets it.
  const due = (name) => [repoIndex[name], ...repoIndex[name].deps.map((dep) => repoIndex[dep])];
  for (let at = 0; at < extras.length; at += 10) {
    const chunk = extras.slice(at, at + 10).map((pkg) => pkg.P);
    const files = [...new Set(chunk.flatMap(due))].map((entry) => `${alpine.CACHE}/${entry.file}`).join(" ");
    const simulated = await alpine.inside(run, `apk add --allow-untrusted --no-network --simulate ${files} 2>&1`);
    if (!simulated.ok) {
      throw new Error(`the repository does not resolve ${chunk.join(", ")}: ` +
        simulated.output.trim().slice(-400));
    }
  }
  console.log(" ok (every package resolves, dependencies here and installed alike)");

  step("sync and unmount");
  await guestFs.rc(run, "sync", 300000);
  await alpine.release_(run);
  await guestFs.close(run);
  console.log(" ok");

  await emulator.destroy();
  const builtMs = Date.now() - t0;

  step("dump the image");
  // Both the write and the hash are chunked: Node's fs and OpenSSL both cap a
  // single call at 2 GiB-1 (2_147_483_647), and this image is 2.5 GiB. The
  // write goes first, so a failure in the hash would not cost the build.
  const bytes = Buffer.from(diskBuffer);
  const CHUNK = 67108864;
  const fd = openSync(IMAGE_PATH, "w");
  try {
    for (let at = 0; at < bytes.length; at += CHUNK) {
      writeSync(fd, bytes, at, Math.min(CHUNK, bytes.length - at));
    }
  } finally {
    closeSync(fd);
  }
  const hash = createHash("sha256");
  for (let at = 0; at < bytes.length; at += CHUNK) {
    hash.update(bytes.subarray(at, at + CHUNK));
  }
  const sha256 = hash.digest("hex");
  console.log(` ok (${mb(bytes.length)} MB, ${(builtMs / 60000).toFixed(1)} min in the guest)`);

  writeFileSync(META_PATH, JSON.stringify({
    name: "tex-disk.img",
    builtAt: new Date().toISOString(),
    diskMb: DISK_MB,
    bytes: bytes.length,
    sha256,
    alpine: { release: "3.20.10", rootfs: ROOTFS_NAME },
    installedPackages: manifest.packages.length,
    repository: {
      packages: extras.length,
      compressedBytes: extraBytes,
      files: extras.map((p) => `${p.P}-${p.V}.apk`).sort(),
      repoIndex: { bytes: repoBytes.length, dependencies: repoEdges }
    },
    ownerMap: { files: mapText.split("\n").length - 1, bytes: mapBytes.length }
  }, null, 2) + "\n");
  console.log(`wrote spikes/tex/image/tex-disk.img (sha256 ${sha256.slice(0, 16)}...)`);
  console.log(`wrote spikes/tex/image/image.json`);
}

await main();
