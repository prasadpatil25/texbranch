// Build the prebuilt TeX disk image: Alpine 3.24, the prepared package set,
// and the index of the TeX Live mirror tlmgr installs from, on one ext2 disk
// (the mirror's containers are served beside the app and fetched on use).
//
// This is the page's provisioning done once, headless, and made permanent. It
// boots the same emulator through the same guest helpers (format, unpack, apk
// install, all through the 9p share), so what it produces is the disk a user
// would have built by pressing Install TeX -- plus the tlmgr repository, its
// local database, and the owner map that let a later compile install what a
// document imports without a network. The dump is what the page streams as the
// machine's base image; branches built on it hold only their own writes.
//
// The prepared set is Alpine's: 91 packages, the texmf collections the paper
// opens and the engines the compiler menu offers, with their apk dependency
// closure. Everything else a compile can ask for comes from tlnet.mjs's
// mirror: every TeX Live package that ships a resource file the prepared set
// does not, plus its dependency closure, 1548 packages as of the 2026
// snapshot. Those are official tlpkg containers, not Alpine apks, and tlmgr
// installs them; the local tlpdb tlnet.mjs generates is what makes Alpine's
// texlive package look like an installation to tlmgr. There is deliberately no
// install-tl run here: it rewrites Alpine's texmf.cnf, updmap.cfg and
// fmtutil.cnf, and the machine needs those as the packages wrote them.
//
// Run from anywhere:  node spikes/tex/build-image.mjs
// Needs manifest.json and packages/ from prepare.mjs, and tlnet/ from
// tlnet.mjs (local.tlpdb, repo.json, owner.map, tlpkg/texlive.tlpdb and its
// checksum, and every archive). Takes one to two hours; most of it is the apk
// install, the format triggers, and the smoke compile per engine -- the four
// compilers and dvipdfmx -- so the image is not shipped on "installed" alone.
//
// The output is spikes/tex/image/tex-disk.img and image.json beside it, both
// gitignored: 2.5 GB of build product, regenerable by rerunning this.

import { createRequire } from "node:module";
import { readFileSync, writeFileSync, openSync, writeSync, closeSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import * as alpine from "../../src/guest/alpine.js";
import { CMDLINE } from "../../app/guest-image.js";
import { recordWarm } from "./warm-image.mjs";
import { packImage } from "./pack-image.mjs";
import { writeBootState } from "./boot-state.mjs";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PACKAGE_DIR = join(HERE, "packages");
const TL_DIR = join(HERE, "tlnet");
const TL_ARCHIVE_DIR = join(TL_DIR, "archive");
const TL_REPO_PATH = join(TL_DIR, "repo.json");
const TL_OWNER_PATH = join(TL_DIR, "owner.map");
const TL_TLPDB_PATH = join(TL_DIR, "tlpkg", "texlive.tlpdb");
const TL_TLPDB_SHA_PATH = join(TL_DIR, "tlpkg", "texlive.tlpdb.sha512");
const TL_LOCAL_PATH = join(TL_DIR, "local.tlpdb");
const TL_META_PATH = join(TL_DIR, "tlnet.json");
const IMAGE_DIR = join(HERE, "image");
const IMAGE_PATH = join(IMAGE_DIR, "tex-disk.img");
const META_PATH = join(IMAGE_DIR, "image.json");
const OWNER_MAP_PATH = join(IMAGE_DIR, "owner.map");
const REPO_JSON_PATH = join(IMAGE_DIR, "repo.json");

const ROOTFS_NAME = "alpine-minirootfs-3.24.0-x86.tar.gz";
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

/** The 91 prepared packages, from the manifest prepare.mjs wrote. */
function preparedSet() {
  const path = join(HERE, "manifest.json");
  if (!existsSync(path)) {
    throw new Error("no spikes/tex/manifest.json; run node spikes/tex/prepare.mjs first");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The TeX Live repository tlnet.mjs built.
 *
 * Everything the image needs comes from there: repo.json names the 1548
 * containers and the in-repository dependencies, owner.map maps resource
 * files to them, tlpkg/texlive.tlpdb and its checksum are what tlmgr reads,
 * and local.tlpdb is the generated installation database. A missing piece is
 * a build error, not a silent fallback to an image with no repository.
 */
function tlnetSet() {
  const required = [
    ["repo.json", TL_REPO_PATH], ["owner.map", TL_OWNER_PATH],
    ["tlpkg/texlive.tlpdb", TL_TLPDB_PATH], ["tlpkg/texlive.tlpdb.sha512", TL_TLPDB_SHA_PATH],
    ["local.tlpdb", TL_LOCAL_PATH], ["tlnet.json", TL_META_PATH]
  ];
  for (const [name, path] of required) {
    if (!existsSync(path)) {
      throw new Error(`no spikes/tex/tlnet/${name}; run node spikes/tex/tlnet.mjs first`);
    }
  }
  const meta = JSON.parse(readFileSync(TL_META_PATH, "utf8"));
  const repo = JSON.parse(readFileSync(TL_REPO_PATH, "utf8"));
  const names = Object.keys(repo).sort();
  const files = names.map((name) => repo[name].file);
  const missing = files.filter((file) => !existsSync(join(TL_ARCHIVE_DIR, file)));
  if (missing.length) {
    throw new Error(`${missing.length} TeX Live containers are missing from ` +
      `spikes/tex/tlnet/archive (first: ${missing[0]}); run node spikes/tex/tlnet.mjs`);
  }
  if (meta.packages !== names.length) {
    throw new Error(`tlnet.json says ${meta.packages} packages but repo.json names ${names.length}; ` +
      "rerun node spikes/tex/tlnet.mjs");
  }

  const tlpdb = readFileSync(TL_TLPDB_PATH);
  const sha = createHash("sha512").update(tlpdb).digest("hex");
  if (meta.tlpdb && meta.tlpdb.sha512 && sha !== meta.tlpdb.sha512) {
    throw new Error("spikes/tex/tlnet/tlpkg/texlive.tlpdb does not match tlnet.json; rerun tlnet.mjs");
  }
  return {
    meta, repo, names, files,
    archiveBytes: files.reduce((sum, file) => sum + statSync(join(TL_ARCHIVE_DIR, file)).size, 0),
    tlpdb, tlpdbSha: readFileSync(TL_TLPDB_SHA_PATH),
    local: readFileSync(TL_LOCAL_PATH),
    owner: readFileSync(TL_OWNER_PATH),
    repoBytes: readFileSync(TL_REPO_PATH)
  };
}

// ------------------------------------------------------------------- main

async function main() {
  console.log(`building a ${DISK_MB} MiB TeX image`);

  const manifest = preparedSet();
  const tlnet = tlnetSet();
  const repoEdges = tlnet.names.reduce((n, name) => n + (tlnet.repo[name].deps || []).length, 0);
  console.log(`prepared set: ${manifest.packages.length} packages (${mb(manifest.compressedBytes)} MB compressed)`);
  console.log(`TeX Live:     ${tlnet.names.length} packages (${mb(tlnet.archiveBytes)} MB compressed, ` +
    `${repoEdges} in-repository dependencies)`);
  console.log(`  tlpdb ${mb(tlnet.tlpdb.length)} MB, local ${tlnet.local.length} B, ` +
    `owner map ${mb(tlnet.owner.length)} MB`);

  // ------------------------------------------------------------- the guest
  if (!existsSync(IMAGE_DIR)) mkdirSync(IMAGE_DIR, { recursive: true });
  writeFileSync(OWNER_MAP_PATH, tlnet.owner);
  writeFileSync(REPO_JSON_PATH, tlnet.repoBytes);

  console.log(`\nbooting the guest`);
  const { emulator, run, term, diskBuffer } = await boot();

  const t0 = Date.now();
  const step = (label) => process.stdout.write(`  ${label} ...`);

  step("format");
  await guestFs.format(run, { timeoutMs: FORMAT_TIMEOUT_MS });
  await guestFs.open(run, { allowFormat: false });
  console.log(" ok");

  // The mirror's containers are not baked any more: they were 1.1 GB of a
  // 2.5 GB disk and left about 300 MB free for everything a user installs,
  // and they are already-compressed .tar.xz, so carrying them saved nothing
  // a fetch costs. The page fetches a container from the app's own origin
  // (spikes/tex/tlnet/archive/) the first time a package needs it, and it
  // stays on that machine's disk. What is baked is the index -- tlpdb, local
  // tlpdb, owner map, repo.json -- and the containers the validation below
  // installs, so tlmgr is proven against the mirror before the image ships.
  const VALIDATION_PACKAGE = "cabin";
  const validation = (() => {
    const seen = new Set();
    const queue = [VALIDATION_PACKAGE];
    while (queue.length) {
      const name = queue.shift();
      if (seen.has(name) || !tlnet.repo[name]) continue;
      seen.add(name);
      queue.push(...(tlnet.repo[name].deps || []));
    }
    return [...seen].map((name) => tlnet.repo[name].file);
  })();

  step(`stage rootfs, ${manifest.packages.length} prepared, ${validation.length} TeX Live containers, indexes`);
  await emulator.create_file(ROOTFS_NAME, new Uint8Array(readFileSync(ROOTFS)));
  for (const pkg of manifest.packages) {
    await emulator.create_file(pkg.file, new Uint8Array(readFileSync(join(PACKAGE_DIR, pkg.file))));
  }
  for (const file of validation) {
    await emulator.create_file(file, new Uint8Array(readFileSync(join(TL_ARCHIVE_DIR, file))));
  }
  await emulator.create_file("texlive.tlpdb", new Uint8Array(tlnet.tlpdb));
  await emulator.create_file("texlive.tlpdb.sha512", new Uint8Array(tlnet.tlpdbSha));
  await emulator.create_file("local.tlpdb", new Uint8Array(tlnet.local));
  await emulator.create_file("owner.map", new Uint8Array(tlnet.owner));
  await emulator.create_file("repo.json", new Uint8Array(tlnet.repoBytes));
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
  // XeTeX and LuaTeX find a font a document names through fontconfig, which
  // does not look inside a TeX tree unless told to. The page writes this file
  // before a session's first OpenType compile; baked here, the smoke compiles
  // below run as a user's would, and fc-cache at the end can cache the tree.
  step("register the TeX font tree with fontconfig");
  await alpine.ensureTexmfFontconfig(run);
  console.log(" ok");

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

  step(`stage the TeX Live index and ${validation.length} validation container(s) into ${alpine.TL_CACHE}`);
  await alpine.inside(run, `mkdir -p ${alpine.TL_ARCHIVE}`);
  for (const file of validation) {
    await alpine.stage(run, { name: file, dir: alpine.TL_ARCHIVE });
  }
  await alpine.stage(run, { name: "texlive.tlpdb", dir: `${alpine.TL_CACHE}/tlpkg` });
  await alpine.stage(run, { name: "texlive.tlpdb.sha512", dir: `${alpine.TL_CACHE}/tlpkg` });
  await alpine.stage(run, { name: "owner.map" });
  await alpine.stage(run, { name: "repo.json" });
  await alpine.stage(run, { name: "local.tlpdb" });
  console.log(" ok");

  step("install tlmgr's symlink farm and local database");
  // Alpine's texlive package carries tlmgr but not the installer's
  // config.guess, which tlmgr runs to name the platform before an action. On
  // a normal TL install that file comes from install-tl; here it is one line,
  // because this machine has exactly one platform and the local tlpdb already
  // names it. Without it tlmgr refuses every install with "config.guess
  // script does not exist".
  await alpine.inside(run,
    "mkdir -p /usr/share/bin/i386-linux /usr/share/tlpkg/installer && " +
    "printf '#!/bin/sh\\necho i386-pc-linux-gnu\\n' > /usr/share/tlpkg/installer/config.guess && " +
    "chmod +x /usr/share/tlpkg/installer/config.guess && " +
    "ln -sf ../../texmf-dist/scripts/texlive/tlmgr.pl /usr/share/bin/i386-linux/tlmgr && " +
    "ln -sf /usr/bin/kpsewhich /usr/share/bin/i386-linux/kpsewhich && " +
    "ln -sf /usr/bin/mktexlsr /usr/share/bin/i386-linux/mktexlsr && " +
    "ln -sf /usr/bin/updmap-sys /usr/share/bin/i386-linux/updmap-sys && " +
    "ln -sf /usr/bin/fmtutil-sys /usr/share/bin/i386-linux/fmtutil-sys && " +
    "cp /var/cache/packages/local.tlpdb /usr/share/tlpkg/texlive.tlpdb");
  console.log(" ok");

  step("validate tlmgr and the mirror");
  const version = await alpine.inside(
    run, "export PATH=/usr/share/bin/i386-linux:/usr/bin:/bin; tlmgr --version");
  if (!version.ok || !/tlmgr revision \d+/.test(version.output) ||
      !/using installation: \/usr\/share/.test(version.output)) {
    throw new Error(`tlmgr did not start against the generated local database: ` +
      version.output.trim().slice(-400));
  }
  // cabin is deliberately not in the prepared set: installing it exercises
  // the container, tlmgr's unpack, the mktexlsr the installFromTl path runs,
  // and the map registration a font package needs. A package only listed as
  // installed would not test any of that. (paracol is in texmf-dist-latexextra
  // on 3.24, so it is not a valid probe: the mirror deliberately omits what
  // the prepared set already carries.)
  const installed = await alpine.installFromTl(run, {
    names: [VALIDATION_PACKAGE], repo: new Map(Object.entries(tlnet.repo)), timeoutMs: 900000
  });
  const found = await alpine.inside(
    run, "export PATH=/usr/share/bin/i386-linux:/usr/bin:/bin; kpsewhich cabin.sty");
  if (!found.ok || !/cabin\.sty/.test(found.output)) {
    throw new Error(`tlmgr installed cabin but kpsewhich cannot find it: ` +
      `${installed.output.trim().slice(-200)} / ${found.output.trim().slice(-200)}`);
  }
  console.log(" ok (tlmgr installs from the local mirror)");

  // fontconfig scans a directory it has no cache for on the first lookup that
  // needs it, and writes the cache it built. Left to the page, that was the
  // TeX tree's ~20 MB of OpenType fonts scanned inside a user's first XeLaTeX
  // or LuaLaTeX compile, and the caches written onto their disk, a sync's
  // worth of chunks. Built here, after the last font package landed, the
  // first lookup finds them.
  step("cache the font tree for fontconfig");
  const cached = await alpine.inside(run, "fc-cache -s 2>&1", { timeoutMs: 1800000 });
  if (!cached.ok) throw new Error(`fc-cache failed: ${cached.output.trim().slice(-400)}`);
  console.log(" ok");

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
    alpine: { release: "3.24.0", rootfs: ROOTFS_NAME },
    installedPackages: manifest.packages.length,
    tlnet: {
      packages: tlnet.names.length,
      compressedBytes: tlnet.archiveBytes,
      // Served beside the app (spikes/tex/tlnet/archive/) and fetched on
      // first use; only the validation install's containers are on the disk.
      archives: { baked: validation.length, served: tlnet.names.length },
      repoIndex: { bytes: tlnet.repoBytes.length, dependencies: repoEdges },
      tlpdb: { bytes: tlnet.tlpdb.length, sha512: tlnet.meta.tlpdb?.sha512 || "" }
    },
    ownerMap: { files: tlnet.meta.ownerMap?.files || 0, bytes: tlnet.owner.length },
    // The install index baked onto the disk is also written beside the image
    // (owner.map, repo.json); with these digests a page takes those copies
    // instead of reading the disk's through the share (diskIndex, app/tex.js).
    index: {
      ownerMap: createHash("sha256").update(tlnet.owner).digest("hex"),
      repo: createHash("sha256").update(tlnet.repoBytes).digest("hex")
    }
  }, null, 2) + "\n");
  console.log(`wrote spikes/tex/image/tex-disk.img (sha256 ${sha256.slice(0, 16)}...)`);
  console.log(`wrote spikes/tex/image/image.json`);

  // What a boot and a first compile read, for the page to fetch ahead of need
  // (warm-image.mjs). From the dumped file, as the page streams it.
  step("record what a boot and a first compile read");
  console.log("");
  const warm = await recordWarm({ bytes: bytes.length, log: (line) => console.log(line) });
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  meta.warm = warm;
  writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + "\n");
  console.log(`  ${warm.chunks.length} chunks (${mb(warm.bytes)} MB) in ${warm.requests} requests, in image.json`);

  // The machine at its prompt, saved and proven to restore, for the page to
  // restore in place of the kernel's boot (boot-state.mjs).
  step("save a machine at its prompt");
  console.log("");
  const saved = await writeBootState({ log: (line) => console.log(line) });
  console.log(`  ${mb(saved.bytes)} MB, for ${saved.v86}`);

  // The same disk as zstd parts, which the page boots from when image.json
  // says they were cut from this build (pack-image.mjs).
  step("pack the image into zstd parts");
  const packed = packImage({ source: IMAGE_PATH, outDir: join(IMAGE_DIR, "parts"), metaPath: META_PATH });
  console.log(` ok (${packed.files} parts, ${mb(packed.bytes)} MB -> ${mb(packed.compressedBytes)} MB)`);
}

await main();
