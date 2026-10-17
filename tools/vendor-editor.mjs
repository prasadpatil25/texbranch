// Vendoring the editor and the PDF renderer.
//
// This repository has no build step and never will: what runs in the browser is
// what is committed. That makes "vendoring" a one-time download recorded in the
// tree rather than a dependency on a package manager at serve time, which is
// the same thing the v86 runtime and the Alpine rootfs already are.
//
// CodeMirror 6 ships as ESM whose modules import each other by bare specifier
// ("@codemirror/state"), which a browser cannot resolve on its own. The usual
// answer is a bundler; the one used here is an import map, which is a table in
// the page rather than a build artefact. This script downloads the packages,
// lays them out under vendor/codemirror/, works out each one's ESM entry, and
// prints the import map to paste into app/tex.html. pdf.js needs no map: its
// ESM build has no bare imports, so vendor/pdfjs/pdf.mjs loads directly.
//
// Run: node tools/vendor-editor.mjs
// Then compare the printed map with the one inline in app/tex.html.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CM_DIR = join(ROOT, "vendor", "codemirror");
const PDFJS_DIR = join(ROOT, "vendor", "pdfjs");
const REGISTRY = "https://registry.npmjs.org";

/** What the editor needs. The closure under each is resolved from the registry. */
const EDITOR_PACKAGES = [
  "@codemirror/state",
  "@codemirror/view",
  "@codemirror/commands",
  "@codemirror/language",
  "@codemirror/search",
  "@codemirror/autocomplete",
  "@codemirror/lint",
  "@codemirror/legacy-modes",
  "@lezer/highlight"
];

const PDFJS = { name: "pdfjs-dist", files: ["build/pdf.mjs", "build/pdf.worker.mjs", "LICENSE"] };

/**
 * Packages whose exports are subpaths rather than a root entry. The map needs
 * the individual specifier a page will import, not the package name; LaTeX's
 * mode in the legacy collection is called stex.
 */
const SUBPATHS = {
  "@codemirror/legacy-modes": ["@codemirror/legacy-modes/mode/stex"]
};

/** Abbreviated metadata keeps the response to a few kilobytes per package. */
async function metadata(name) {
  const url = `${REGISTRY}/${name.replace("/", "%2F")}`;
  const res = await fetch(url, { headers: { accept: "application/vnd.npm.install-v1+json" } });
  if (!res.ok) throw new Error(`registry: ${name} -> HTTP ${res.status}`);
  return res.json();
}

/** Every package the roots need, depth first, each at its latest version. */
async function closure(roots) {
  const seen = new Map();
  const queue = [...roots];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const meta = await metadata(name);
    const version = meta["dist-tags"].latest;
    const entry = meta.versions[version];
    seen.set(name, { version, tarball: entry.dist.tarball, dependencies: entry.dependencies || {} });
    for (const dep of Object.keys(entry.dependencies || {})) queue.push(dep);
  }
  return seen;
}

async function download(url, to) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download: ${url} -> HTTP ${res.status}`);
  writeFileSync(to, Buffer.from(await res.arrayBuffer()));
}

function untar(tarball, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", dest, "--strip-components=1"], { stdio: "pipe" });
}

/**
 * Which file in a package is its browser ESM entry.
 *
 * The order follows what packages actually declare: the exports map first,
 * then the bundler-facing "module" field, then a guess at dist/. A package
 * whose only entry is CommonJS is a real error rather than something to paper
 * over -- a browser cannot run it and the import map would point at nothing.
 */
function esmEntry(dir, name) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const fromExports = pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)
    ? (typeof pkg.exports["."] === "string" ? pkg.exports["."] : pkg.exports["."]?.import || pkg.exports["."]?.default)
    : null;
  const candidates = [fromExports, pkg.module, pkg.main].filter(Boolean);
  for (const rel of candidates) {
    const file = join(dir, rel);
    if (!existsSync(file)) continue;
    if (rel.endsWith(".mjs")) return rel;
    if (pkg.type === "module" && rel.endsWith(".js")) return rel;
    // Dual packages keep the ESM copy beside the CommonJS one.
    const esm = file.replace(/\.js$/, ".mjs");
    if (existsSync(esm)) return rel.replace(/\.js$/, ".mjs");
  }
  throw new Error(`${name}: no ESM entry found (tried ${candidates.join(", ") || "nothing"})`);
}

async function main() {
  console.log("resolving the editor's dependency closure");
  const packages = await closure(EDITOR_PACKAGES);
  for (const [name, info] of packages) console.log(`  ${name}@${info.version}`);

  mkdirSync(CM_DIR, { recursive: true });
  const map = {};
  for (const [name, info] of packages) {
    const dir = join(CM_DIR, ...name.split("/"));
    const tarball = join(CM_DIR, `.pack-${name.replace("/", "-")}.tgz`);
    await download(info.tarball, tarball);
    untar(tarball, dir);
    rmSync(tarball);
    if (SUBPATHS[name]) {
      for (const sub of SUBPATHS[name]) {
        const rest = sub.slice(name.length + 1);
        const file = join(dir, ...rest.split("/")) + ".js";
        if (!existsSync(file)) throw new Error(`${sub}: ${rest}.js is missing`);
        map[sub] = `../vendor/codemirror/${sub}.js`.replace(/\\/g, "/");
        console.log(`  ${sub} -> ${map[sub]}`);
      }
      continue;
    }
    const entry = esmEntry(dir, name);
    const relative = `../vendor/codemirror/${name}/${entry}`.replace(/\\/g, "/");
    map[name] = relative;
    console.log(`  ${name} -> ${relative}`);
  }

  console.log("\nfetching pdf.js");
  const pdfMeta = await metadata(PDFJS.name);
  const pdfVersion = pdfMeta["dist-tags"].latest;
  // The archive must live outside the directory untar clears, which is why the
  // CodeMirror tarballs sit in the parent too.
  const pdfTarball = join(ROOT, "vendor", `.pack-${PDFJS.name}.tgz`);
  mkdirSync(PDFJS_DIR, { recursive: true });
  await download(pdfMeta.versions[pdfVersion].dist.tarball, pdfTarball);
  untar(pdfTarball, PDFJS_DIR);
  rmSync(pdfTarball);
  console.log(`  pdfjs-dist@${pdfVersion}`);
  for (const file of PDFJS.files) {
    if (!existsSync(join(PDFJS_DIR, file))) throw new Error(`pdfjs-dist: ${file} is missing`);
    console.log(`  kept ${file}`);
  }

  const mapText = Object.entries(map)
    .map(([name, path]) => `    ${JSON.stringify(name)}: ${JSON.stringify(path)},`)
    .join("\n");
  console.log(`\nimport map entries (${Object.keys(map).length}):\n${mapText}`);
}

await main();
