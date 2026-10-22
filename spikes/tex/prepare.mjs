// Resolve and fetch the TeX Live package set for the paper, offline-ready.
//
// The guest installs with `apk add --no-network`, so everything has to be
// handed to it: the runtime (texlive), the texmf trees the paper's packages
// live in, and the whole dependency closure down to shared libraries. This
// resolves that closure against Alpine's v3.24 indexes on the host, downloads
// the .apk files, and verifies -- by reading every archive's file list -- that
// the files the paper actually opens are all in the set. Verifying here costs
// a minute; discovering a missing .sty inside the emulated guest costs twenty.
//
// Run from the repository root:  node spikes/tex/prepare.mjs
// Idempotent: existing .apk files of the right size are not re-fetched.

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const INDEX_DIR = join(HERE, "index");
const PACKAGE_DIR = join(HERE, "packages");
export const RELEASE = "v3.24";
export const ARCH = "x86";
const CDN = `https://dl-cdn.alpinelinux.org/alpine/${RELEASE}`;

// The seeds for the paper: the runtime, then each texmf collection that holds
// a file the paper opens. cmap and hyperref and url live in latex; booktabs in
// latexrecommended; algorithm and algpseudocode in latexextra; tikz in
// pictures; IEEEtran.cls and IEEEtran.bst in publishers; the CM and URW Type1
// fonts the text actually sets in (Times via psnfss, CM math) in
// fontsrecommended; amsmath's companions in mathscience. A miss here shows up
// as a missing name in the verification report below, and the fix is adding
// one collection -- not revisiting the guest install.
//
// The three engine packages are the machine's, not the paper's: the editor's
// compiler menu offers Overleaf's four names (pdflatex, latex, xelatex,
// lualatex), so the set carries XeTeX, LuaTeX and the DVI tools -- dvipdfmx,
// which turns latex's DVI into the PDF the LaTeX option promises. texlive-dvi
// and texmf-dist-xetex arrive through texlive-xetex's dependencies anyway;
// they are named here so the set does not change silently if Alpine ever
// re-splits them. What each engine costs is measured in the install size the
// report prints, and the build's smoke step compiles one document per engine
// so "installed" is never mistaken for "works".
const SEEDS = [
  "texlive",
  "texlive-xetex",
  "texlive-luatex",
  "texlive-dvi",
  "texmf-dist",
  "texmf-dist-latex",
  "texmf-dist-latexrecommended",
  "texmf-dist-latexextra",
  "texmf-dist-pictures",
  "texmf-dist-publishers",
  "texmf-dist-fontsrecommended",
  "texmf-dist-mathscience",
  "texmf-dist-xetex",
  "texmf-dist-luatex",
  // tlmgr unpacks its .tar.xz package containers with the system xz. The
  // runtime's texlive package does not depend on it, so it is named here.
  "xz"
];

// Extensions that name a TeX resource rather than project-local output. The
// paper's .fls records every file pdflatex opened; this is the subset that has
// to come from the package set.
const RESOURCE_EXT = new Set([
  ".sty", ".cls", ".bst", ".tfm", ".pfb", ".vf", ".fd", ".def", ".cfg",
  ".cmap", ".tex", ".ltx", ".map", ".enc", ".vpl", ".tmi"
]);

// --------------------------------------------------------------- tar walking

/** Names and sizes of every file in a gzipped tar, without extracting. */
export async function tarEntries(path) {
  const gz = await gunzipSync(readFileSync(path));
  const entries = [];
  for (let off = 0; off + 512 <= gz.length;) {
    const header = gz.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8) || 0;
    const type = header.subarray(156, 157).toString("utf8");
    // Regular files, and symlinks -- /usr/bin/pdflatex is one, and a caller
    // looking for the engine should find it here.
    if (type === "0" || type === "\0" || type === "2") {
      entries.push({ name: prefix ? `${prefix}/${name}` : name, size });
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

/** The text of one named entry in a gzipped tar. */
export async function tarFileText(path, wanted) {
  const gz = await gunzipSync(readFileSync(path));
  for (let off = 0; off + 512 <= gz.length;) {
    const header = gz.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8) || 0;
    const body = gz.subarray(off + 512, off + 512 + size);
    if (name === wanted || name === `./${wanted}`) return body.toString("utf8");
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

// ------------------------------------------------------------- index parsing

/** apk's index format: blank-line-separated records, single-letter fields. */
export function parseIndex(text, repo) {
  const packages = [];
  let record = {};
  for (const line of text.split(/\r?\n/)) {
    if (line === "") {
      if (record.P) packages.push({ ...record, repo });
      record = {};
    } else if (/^[A-Za-z]:/.test(line)) {
      record[line[0]] = line.slice(2);
    }
  }
  if (record.P) packages.push({ ...record, repo });
  return packages;
}

/** Every dependency token, with conflicts and install-if noise dropped. */
export function dependencyTokens(depends) {
  return (depends || "").split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t && !t.startsWith("!"))
    .map((t) => t.replace(/[<>=~].*$/, ""))       // name part only
    .filter(Boolean);
}

/** Provides tokens carry a =version; the token is what deps match on. */
function provideTokens(provides) {
  return (provides || "").split(/\s+/)
    .map((t) => t.trim().replace(/=.*$/, ""))
    .filter(Boolean);
}

// ---------------------------------------------------------------- resolution

/**
 * The closure of `seeds` under D: dependencies.
 *
 * A dependency is satisfied by a package of that name, or by anything that
 * provides the token (so:, cmd:, pc:, or a bare virtual). The minirootfs's own
 * installed set satisfies on its own -- /bin/sh and musl are already there.
 * Among several providers, prefer one a dependency string names explicitly,
 * then main over community, then alphabetical, so the choice is deterministic
 * and the same set is fetched every run.
 */
export function resolve(seeds, index, base) {
  const byName = new Map();
  for (const pkg of index) if (!byName.has(pkg.P)) byName.set(pkg.P, pkg);

  const providers = new Map();                       // token -> [pkg]
  const offer = (token, pkg) => {
    if (!token) return;
    const list = providers.get(token) || [];
    list.push(pkg);
    providers.set(token, list);
  };
  for (const pkg of index) {
    offer(pkg.P, pkg);
    for (const token of provideTokens(pkg.p)) offer(token, pkg);
  }

  const satisfied = new Set(base.names.keys());
  for (const token of base.provides) satisfied.add(token);

  const chosen = new Map();                          // name -> pkg
  const unresolved = [];
  const queue = [...seeds];

  // Package names some dependency string asks for by name. A virtual token
  // with several providers prefers one of these: when texlive-xetex says
  // icu-data-full, the choice between icu-data-en and icu-data-full for the
  // virtual icu-data is already made -- picking en too installs two packages
  // that conflict, and apk refuses the whole set. The set is filled as
  // dependencies are enqueued, so a name is known before any subtree walk
  // reaches the virtual token it settles.
  const named = new Set();
  for (const seed of seeds) if (byName.has(seed)) named.add(seed);

  // Deterministic: main before community, then alphabetical. so: and cmd: tokens
  // often have one provider; when several exist the order decides, and it has
  // to decide the same way on every run.
  const pick = (list) => [...list].sort((a, b) =>
    (named.has(b.P) - named.has(a.P)) ||
    (a.repo === b.repo ? 0 : a.repo === "main" ? -1 : 1) ||
    a.P.localeCompare(b.P))[0];

  while (queue.length) {
    const token = queue.shift();
    if (satisfied.has(token)) continue;

    let pkg = byName.get(token) || pick(providers.get(token) || []);
    if (!pkg) { unresolved.push(token); continue; }
    if (chosen.has(pkg.P)) continue;

    chosen.set(pkg.P, pkg);
    satisfied.add(pkg.P);
    for (const token of provideTokens(pkg.p)) satisfied.add(token);
    for (const dep of dependencyTokens(pkg.D)) {
      queue.push(dep);
      if (byName.has(dep)) named.add(dep);
    }
  }

  return { chosen: [...chosen.values()], unresolved };
}

// ------------------------------------------------------------------ fetching

async function fetchPackage(pkg, dir) {
  const file = `${pkg.P}-${pkg.V}.apk`;
  const dest = join(dir, file);
  if (existsSync(dest) && statSync(dest).size === Number(pkg.S || -1)) return { file, fetched: false };

  const url = `${CDN}/${pkg.repo}/${ARCH}/${file}`;
  // A connect or read can drop once in a few hundred requests, and a 600 MB
  // batch is a few hundred requests; retrying here keeps one flaky socket from
  // ending a run whose other 25 files arrived fine.
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (Number(pkg.S) && bytes.length !== Number(pkg.S)) {
        throw new Error(`${file}: wanted ${pkg.S} bytes, got ${bytes.length}`);
      }
      writeFileSync(dest, bytes);
      return { file, fetched: true };
    } catch (err) {
      lastError = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw lastError;
}

/** Fetch with bounded concurrency; the CDN is fast but not infinitely so. */
export async function fetchAll(packages, dir, concurrency = 6) {
  const queue = [...packages];
  let fetched = 0, reused = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const pkg = queue.shift();
      if (!pkg) return;
      const { fetched: didFetch } = await fetchPackage(pkg, dir);
      if (didFetch) fetched++; else reused++;
      if ((fetched + reused) % 20 === 0 || fetched + reused === packages.length) {
        process.stdout.write(`  ${fetched + reused}/${packages.length} packages (${fetched} fetched)\r`);
      }
    }
  });
  await Promise.all(workers);
  process.stdout.write("\n");
  return { fetched, reused };
}

// ------------------------------------------------------------------ checking

// Files apk's post-install triggers generate rather than ship: updmap writes
// the font maps (pdftex.map), fmtutil writes the format dumps (pdflatex.fmt).
// They are expected to be absent from the archives and present after install,
// so the coverage check must not treat them as missing from the set.
const GENERATED_AT_INSTALL = new Set([
  "pdftex.map", "pdflatex.fmt", "pdftex.fmt", "latex.fmt", "mktexlsr",
  "xelatex.fmt", "xetex.fmt", "lualatex.fmt", "luatex.fmt"
]);

/**
 * The files the paper needs, by basename, from its .fls plus a floor of names
 * that must be present whatever the paper is.
 *
 * The .fls lists everything pdflatex opened, including the project's own .tex
 * and .aux -- those are not package files and are skipped. The rest are paths
 * under somebody's TeX tree; their basenames are what a texmf package is
 * indexed by, which is what the coverage check below matches on.
 */
function neededFiles() {
  const names = new Set([
    // The engines the compiler menu offers, plus the DVI converter the LaTeX
    // option rides on: a seed that silently stopped pulling one in would fail
    // this check rather than reach a user's compile.
    "pdflatex", "latex", "xelatex", "lualatex", "dvipdfmx", "bibtex", "kpsewhich",
    "IEEEtran.cls", "IEEEtran.bst", "cmap.sty", "hyperref.sty", "url.sty",
    "booktabs.sty", "algorithm.sty", "algpseudocode.sty", "tikz.sty",
    "amsmath.sty", "float.sty", "etoolbox.sty", "iftex.sty",
    "ptmr8r.tfm", "pcrr8r.tfm", "cmr10.pfb", "cmbx10.pfb", "cmmi10.pfb",
    "cmsy10.pfb", "cmti10.pfb", "utmr8a.pfb", "ucrr8a.pfb"
  ]);
  const fls = join(ROOT, "paper", "repo-as-root-disk.fls");
  if (existsSync(fls)) {
    for (const line of readFileSync(fls, "utf8").split(/\r?\n/)) {
      if (!line.startsWith("INPUT ")) continue;
      const file = line.slice(6).trim().replace(/\\/g, "/");
      // A TeX resource, and one that lives in an installed tree rather than
      // beside the document being compiled.
      const dot = file.lastIndexOf(".");
      if (dot < 0) continue;
      if (!RESOURCE_EXT.has(file.slice(dot).toLowerCase())) continue;
      if (!/\/tex\//i.test(file) && !/\/fonts\//i.test(file)) continue;
      names.add(file.slice(file.lastIndexOf("/") + 1));
    }
  }
  return names;
}

/** Which archive carries which file, over the whole fetched set. */
async function coverage(packages, dir) {
  const needed = neededFiles();
  const found = new Map();                           // basename -> package
  for (const pkg of packages) {
    const path = join(dir, `${pkg.P}-${pkg.V}.apk`);
    if (!existsSync(path)) continue;
    for (const entry of await tarEntries(path)) {
      const base = entry.name.slice(entry.name.lastIndexOf("/") + 1);
      if (needed.has(base) && !found.has(base)) found.set(base, pkg.P);
    }
  }
  const missing = [...needed].filter((n) => !found.has(n) && !GENERATED_AT_INSTALL.has(n)).sort();
  return { needed, found, missing };
}

// ---------------------------------------------------------------------- main

async function main() {
  mkdirSync(INDEX_DIR, { recursive: true });
  mkdirSync(PACKAGE_DIR, { recursive: true });

  console.log(`fetching the ${RELEASE} indexes (main + community)`);
  const indexPackages = [];
  for (const repo of ["main", "community"]) {
    const url = `https://dl-cdn.alpinelinux.org/alpine/${RELEASE}/${repo}/${ARCH}/APKINDEX.tar.gz`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
    const tarPath = join(INDEX_DIR, `APKINDEX.${repo}.tar.gz`);
    const gz = Buffer.from(await response.arrayBuffer());
    writeFileSync(tarPath, gz);
    const text = gunzipSync(gz).toString("utf8");
    const parsed = parseIndex(text, repo);
    indexPackages.push(...parsed);
    console.log(`  ${repo}: ${parsed.length} packages`);
  }

  // What the minirootfs already has, including its provides. /bin/sh and
  // so:libc.musl-x86.so.1 resolve here and never become downloads.
  const rootfs = join(ROOT, "vendor", "alpine", "alpine-minirootfs-3.24.0-x86.tar.gz");
  const installed = await tarFileText(rootfs, "lib/apk/db/installed");
  if (!installed) throw new Error("no lib/apk/db/installed in the minirootfs");
  const base = { names: new Map(), provides: new Set() };
  for (const pkg of parseIndex(installed, "base")) {
    base.names.set(pkg.P, pkg);
    for (const token of provideTokens(pkg.p)) base.provides.add(token);
  }
  console.log(`  minirootfs: ${base.names.size} packages already installed`);

  const { chosen, unresolved } = resolve(SEEDS, indexPackages, base);
  if (unresolved.length) {
    console.error(`\nunresolved dependencies (add a seed that provides them):`);
    for (const token of [...new Set(unresolved)].sort()) console.error(`  ${token}`);
    process.exit(1);
  }

  const compressed = chosen.reduce((sum, p) => sum + Number(p.S || 0), 0);
  const installedSize = chosen.reduce((sum, p) => sum + Number(p.I || 0), 0);
  console.log(`\nclosure: ${chosen.length} packages, ` +
    `${(compressed / 1048576).toFixed(1)} MB compressed, ` +
    `${(installedSize / 1048576).toFixed(1)} MB installed on disk`);

  console.log(`\nfetching into spikes/tex/packages`);
  const { fetched, reused } = await fetchAll(chosen, PACKAGE_DIR);
  console.log(`  ${fetched} fetched, ${reused} already present`);

  console.log(`\nverifying the paper's files are in the set`);
  const { needed, found, missing } = await coverage(chosen, PACKAGE_DIR);
  console.log(`  ${found.size}/${needed.size} distinct resource files present`);
  if (missing.length) {
    console.error(`  MISSING from the set:`);
    for (const name of missing) console.error(`    ${name}`);
  }

  const manifest = {
    release: RELEASE, arch: ARCH,
    seeds: SEEDS,
    packages: chosen.map((p) => ({
      name: p.P, version: p.V, repo: p.repo,
      file: `${p.P}-${p.V}.apk`,
      size: Number(p.S || 0), installedSize: Number(p.I || 0)
    })).sort((a, b) => a.name.localeCompare(b.name)),
    compressedBytes: compressed,
    installedBytes: installedSize,
    coverage: { needed: needed.size, found: found.size, missing }
  };
  writeFileSync(join(HERE, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`\nwrote spikes/tex/manifest.json`);

  if (missing.length) {
    console.error(`\nthe set is incomplete; the guest install would fail or a file would be absent`);
    process.exit(2);
  }
  console.log(`\nready. next: node spikes/tex/run.mjs`);
}

// Run as a script; importable as a library, because build-image.mjs borrows
// the index parser, the resolver and the tar readers rather than carrying a
// second copy of them that could drift.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
