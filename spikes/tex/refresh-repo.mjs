// Regenerate the repository index the page fetches at runtime: repo/owner.map
// and repo/repo.json beside extras/. The built image carries its own copies --
// built by build-image.mjs with the very same code -- but a package added to
// extras/ after the image was built (a font make-apk.mjs packed, say) is not
// in them, so the page also fetches this fresh index and merges it over the
// image's. Only extras/ needs to be complete for a refresh: the prepared set's
// part of the owner map comes from manifest.json and packages/, exactly as the
// image build computed it.
//
// Run from anywhere:  node spikes/tex/refresh-repo.mjs
// Needs manifest.json, packages/ and index/ from prepare.mjs, and the package
// archives in extras/ (including anything make-apk.mjs built).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseIndex } from "./prepare.mjs";
import { ownerMap, repoIndexFrom } from "./repo-index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = join(HERE, "packages");
const EXTRA_DIR = join(HERE, "extras");
const INDEX_DIR = join(HERE, "index");
const OUT_DIR = join(HERE, "repo");

const mb = (bytes) => (bytes / 1048576).toFixed(1);

async function main() {
  const manifestPath = join(HERE, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("no spikes/tex/manifest.json; run node spikes/tex/prepare.mjs first");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  // The indexes, exactly as prepare.mjs fetched them. They are only needed for
  // the in-repository dependency edges: a synthetic package (make-apk.mjs's
  // output) is not in any index, and has no dependencies.
  const index = [];
  for (const repo of ["main", "community"]) {
    const path = join(INDEX_DIR, `APKINDEX.${repo}.tar.gz`);
    if (!existsSync(path)) {
      throw new Error(`no ${path}; run node spikes/tex/prepare.mjs first`);
    }
    index.push(...parseIndex(gunzipSync(readFileSync(path)).toString("utf8"), repo));
  }
  const byName = new Map();
  for (const pkg of index) if (!byName.has(pkg.P)) byName.set(pkg.P, pkg);

  const extras = readdirSync(EXTRA_DIR)
    .filter((file) => file.endsWith(".apk"))
    .map((file) => {
      // The name by the first hyphen a digit follows: Alpine revisions look
      // like 2024.0-r5, so the version itself may carry a hyphen.
      const match = /^(.*?)-(\d.*)\.apk$/.exec(file);
      if (!match) throw new Error(`cannot read a package name out of ${file}`);
      const [, P, V] = match;
      // The index is only a lookup for dependency edges; a wrong split would
      // silently miss them, so a name the index knows must agree on version.
      const known = byName.get(P);
      if (known && known.V !== V) throw new Error(`${file} has version ${V}, the index says ${known.V}`);
      return { P, V, D: known?.D || "" };
    })
    .sort((a, b) => a.P.localeCompare(b.P));
  const synthetic = extras.filter((p) => !byName.has(p.P)).map((p) => p.P);
  const extraBytes = extras.reduce((sum, p) => sum + statSync(join(EXTRA_DIR, `${p.P}-${p.V}.apk`)).size, 0);
  console.log(`prepared set: ${manifest.packages.length} packages (from manifest.json)`);
  console.log(`repository:   ${extras.length} packages (${mb(extraBytes)} MB compressed)`);
  if (synthetic.length) console.log(`  synthetic (not in the fetched indexes): ${synthetic.join(", ")}`);

  console.log(`building the owner map from the archives' file lists`);
  const { text: mapText, maps, mapFiles } = await ownerMap(manifest.packages, extras, {
    packageDir: PACKAGE_DIR,
    extraDir: EXTRA_DIR
  });
  const mapBytes = new TextEncoder().encode(mapText);
  console.log(`  ${mapText.split("\n").length - 1} files, ${mb(mapBytes.length)} MB, ` +
    `${maps.size} packages with font maps`);

  const repoIndex = repoIndexFrom(extras, maps, mapFiles);
  const repoBytes = new TextEncoder().encode(JSON.stringify(repoIndex, null, 2) + "\n");
  const repoEdges = extras.reduce((n, pkg) => n + repoIndex[pkg.P].deps.length, 0);
  console.log(`  repository index: ${extras.length} packages, ${repoEdges} in-repository dependencies`);

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "owner.map"), mapBytes);
  writeFileSync(join(OUT_DIR, "repo.json"), repoBytes);
  console.log(`wrote spikes/tex/repo/owner.map and spikes/tex/repo/repo.json`);
}

await main();
