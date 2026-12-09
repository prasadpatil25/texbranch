// The large assets laid out for an asset host (src/tex/assets.js).
//
// A deployment on a static host (GitHub Pages: 1 GB at most, no file over
// 100 MB) keeps the gitignored files under spikes/tex/ on an object store
// with CORS, and assets.json names the base. This writes that base's tree:
// the same paths as beside the app, with three differences.
//
// - The image's parts are named tex-disk-<start>-<end>.img.zst, not .zst.
//   v86 names a part by splitting the URL at the leftmost match of
//   /\.[^\.]+(\.zst)?$/; on a host whose name has dots the single .zst
//   matched from the host on and every part 404'd. The double extension is
//   matched whole first (partsUrl() in src/tex/assets.js).
// - Only what the page fetches: the raw 2.5 GB image is left out (the parts
//   carry the disk; --raw adds it), and so are BusyTeX's texlive-basic and
//   texlive-recommended tiers (texlive-extra contains both; the page loads it
//   alone) and the release tarball.
// - The TeX Live mirror's index (owner.map, repo.json) and its containers,
//   which a missing package is installed from; --no-tlnet leaves them out,
//   and the machine then cannot install a package the image lacks.
//
//   node tools/stage-assets.mjs                  list what would be staged and its size
//   node tools/stage-assets.mjs --out <dir>      write the tree (hard links where the volume allows)
//   ... --raw --no-tlnet                         the raw image in; the mirror out
//
// Upload the tree under a path of its own (a version, a build digest), allow
// GET and HEAD from the app's origin, and put that base in assets.json for
// the app's hostname, with no query string in it. A new image build
// goes to a new base, never over the old one: every branch's machine names
// the image it was built on.

import { existsSync, readdirSync, statSync, mkdirSync, linkSync, copyFileSync, readFileSync } from "node:fs";
import { join, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), ".."));
const IMAGE = "spikes/tex/image";
const BUSYTEX_FILES = [
  "SOURCE.txt", "busytex.js", "busytex.wasm", "busytex_worker.js", "busytex_pipeline.js", "busytex_biber.js",
  "texlive-extra.js", "texlive-extra.data", "texlive-extra.txt", "biber.js", "biber.wasm", "biber.data"
];

/**
 * Every file the asset host carries: its published path (relative to the
 * base) and where it comes from on this disk.
 * @param {{root?: string, raw?: boolean, tlnet?: boolean}} [options]
 * @returns {{files: Array<{path: string, source: string, bytes: number}>, missing: string[]}}
 */
export function stagedFiles({ root = ROOT, raw = false, tlnet = true } = {}) {
  const files = [];
  const missing = [];
  const add = (path, source = path) => {
    const full = join(root, source);
    if (!existsSync(full)) { missing.push(source); return; }
    files.push({ path, source: full, bytes: statSync(full).size });
  };
  for (const name of ["image.json", "boot-state.zst", "owner.map", "repo.json"]) add(`${IMAGE}/${name}`);
  // The saved machine under the name its record gives it (stateUrl() in src/tex/profile.js).
  const meta = join(root, IMAGE, "image.json");
  let record = null;
  try { record = JSON.parse(readFileSync(meta, "utf8")).state; } catch { /* no record, or not one: the fixed name alone */ }
  if (record && /^boot-state[A-Za-z0-9_-]+\.zst$/.test(record.file || "")) add(`${IMAGE}/${record.file}`);
  if (raw) add(`${IMAGE}/tex-disk.img`);
  const partsDir = join(root, IMAGE, "parts");
  if (existsSync(partsDir)) {
    for (const name of readdirSync(partsDir)) {
      if (!/^tex-disk-\d+-\d+\.zst$/.test(name)) continue;
      add(`${IMAGE}/parts/${name.replace(/\.zst$/, ".img.zst")}`, `${IMAGE}/parts/${name}`);
    }
  } else {
    missing.push(`${IMAGE}/parts/`);
  }
  for (const name of BUSYTEX_FILES) add(`${IMAGE}/busytex/${name}`);
  if (tlnet) {
    for (const name of ["owner.map", "repo.json"]) add(`spikes/tex/tlnet/${name}`);
    const archive = join(root, "spikes/tex/tlnet/archive");
    if (existsSync(archive)) {
      for (const name of readdirSync(archive)) if (name.endsWith(".tar.xz")) add(`spikes/tex/tlnet/archive/${name}`);
    } else {
      missing.push("spikes/tex/tlnet/archive/");
    }
  }
  return { files, missing };
}

/** The CORS rule the asset host needs, in the shape Cloudflare R2 and S3 take. */
export function corsRule(origins) {
  return [{
    AllowedOrigins: origins,
    AllowedMethods: ["GET", "HEAD"],
    AllowedHeaders: ["*"],
    ExposeHeaders: ["Content-Length", "Content-Range", "Accept-Ranges"],
    MaxAgeSeconds: 86400
  }];
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.includes(name);
  const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const { files, missing } = stagedFiles({ raw: flag("--raw"), tlnet: !flag("--no-tlnet") });
  const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;
  const total = files.reduce((n, f) => n + f.bytes, 0);
  const groups = {};
  for (const f of files) {
    const key = f.path.includes("/parts/") ? "image parts" : f.path.includes("/busytex/") ? "BusyTeX" : f.path.includes("/tlnet/") ? "TeX Live mirror" : "image record and saved machine";
    groups[key] = groups[key] || { count: 0, bytes: 0 };
    groups[key].count++;
    groups[key].bytes += f.bytes;
  }
  for (const [k, g] of Object.entries(groups)) console.log(`  ${k.padEnd(32)} ${String(g.count).padStart(6)} files  ${mb(g.bytes).padStart(8)}`);
  console.log(`  ${"total".padEnd(32)} ${String(files.length).padStart(6)} files  ${mb(total).padStart(8)}`);
  const largest = files.reduce((a, f) => (f.bytes > a.bytes ? f : a), { bytes: 0 });
  if (largest.path) console.log(`  largest file: ${largest.path} (${mb(largest.bytes)})`);
  if (missing.length) console.log(`  missing (build them first): ${missing.join(", ")}`);
  const image = JSON.parse(readFileSync(join(ROOT, IMAGE, "image.json"), "utf8"));
  console.log(`  image build: ${String(image.sha256 || "?").slice(0, 16)} -- give each build a base of its own`);
  const out = value("--out");
  if (!out) {
    console.log("\n(listing only; --out <dir> writes the tree)");
    return;
  }
  let linked = 0, copied = 0;
  for (const f of files) {
    const target = join(out, f.path);
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) continue;
    try { linkSync(f.source, target); linked++; } catch { copyFileSync(f.source, target); copied++; }
  }
  console.log(`\nwrote ${out}: ${linked} hard links, ${copied} copies`);
  console.log("CORS rule for the bucket (replace the origin with the app's):");
  console.log(JSON.stringify(corsRule(["https://you.github.io"]), null, 2));
}

if (process.argv[1] && normalize(process.argv[1]) === normalize(fileURLToPath(import.meta.url))) main();
