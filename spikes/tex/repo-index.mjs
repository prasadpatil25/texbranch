// The repository index pieces build-image.mjs and refresh-repo.mjs share:
// the owner map -- which package ships which resource file, by basename --
// and repo.json -- each member's file, the members it depends on, and the
// font map fragments it carries. build-image.mjs bakes both into the disk
// image; refresh-repo.mjs regenerates them beside extras/ so the page can
// fetch a fresh copy at runtime and install packages a built image does not
// carry. The definitions live here so the two cannot drift.

import { existsSync } from "node:fs";
import { join } from "node:path";

import { dependencyTokens, tarEntries } from "./prepare.mjs";

// Extensions that name a TeX resource a document can ask for. What pdflatex
// reports as missing -- and what an import resolves to -- is one of the first
// group; a font a XeTeX or LuaLaTeX document names is one of the second,
// which the engines ask for by family name and the map holds by file name
// (packages.js matches the two). Both are indexed by basename rather than by
// every file in the distribution.
export const MAP_EXT = new Set([
  ".sty", ".cls", ".def", ".cfg", ".fd", ".ldf", ".clo", ".bst",
  ".bbx", ".cbx", ".lbx", ".tex", ".ltx", ".enc", ".cmap", ".map",
  ".ttf", ".otf", ".ttc", ".tfm", ".pfb", ".vf"
]);

/**
 * The owner map: for every package going on the disk, the resource files it
 * ships, indexed by basename. Documentation and source trees are skipped --
 * pdflatex never opens a file from them, and they would triple the map's size.
 * Which packages ship font map fragments comes out of the same walk: it is what
 * decides whether a runtime install has to regenerate the map database. The
 * fragments themselves are collected too, by their paths inside the guest --
 * the archive entries as the walk saw them -- so an install can append them
 * to the live database instead of regenerating every map on the disk.
 *
 * prepared is manifest.packages, {file, name} entries from packageDir; extras
 * is {P, V} entries from extraDir.
 */
export async function ownerMap(prepared, extras, { packageDir, extraDir }) {
  const owners = new Map();
  const maps = new Set();
  const mapFiles = new Map();
  const index = (name, entryName) => {
    if (entryName.endsWith(".map")) {
      maps.add(name);
      if (!mapFiles.has(name)) mapFiles.set(name, new Set());
      mapFiles.get(name).add(entryName);
    }
    if (entryName.includes("/doc/") || entryName.includes("/source/")) return;
    const dot = entryName.lastIndexOf(".");
    if (dot < 0 || !MAP_EXT.has(entryName.slice(dot).toLowerCase())) return;
    const base = entryName.slice(entryName.lastIndexOf("/") + 1);
    if (!owners.has(base)) owners.set(base, new Set());
    owners.get(base).add(name);
  };

  const walk = async (dir, file, name) => {
    const path = join(dir, file);
    if (!existsSync(path)) return 0;
    let count = 0;
    for (const entry of await tarEntries(path)) {
      index(name, entry.name);
      count++;
    }
    return count;
  };

  for (const pkg of prepared) await walk(packageDir, pkg.file, pkg.name);
  for (const pkg of extras) await walk(extraDir, `${pkg.P}-${pkg.V}.apk`, pkg.P);

  const lines = [...owners.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([base, pkgs]) => `${base} ${[...pkgs].sort().join(" ")}`);
  return { text: lines.join("\n") + "\n", maps, mapFiles };
}

/**
 * The repository index a compile reads, repo.json: each package's file name,
 * the packages in the repository it depends on, and which font map fragments
 * it ships, by guest path -- an install suppresses apk's own triggers (they
 * regenerate the entire map database unconditionally, which is an hour on
 * this emulator), so whoever installs registers the fragments by hand when it
 * can and falls back to a rebuild when it cannot. The rest of a member's
 * dependencies are installed on the disk, and apk resolves them against the
 * installed database when handed the file. extras is sorted by P first, so
 * the JSON's key order is stable.
 */
export function repoIndexFrom(extras, maps, mapFiles) {
  const extraNames = new Set(extras.map((p) => p.P));
  const repoIndex = {};
  for (const pkg of extras) {
    repoIndex[pkg.P] = {
      file: `${pkg.P}-${pkg.V}.apk`,
      deps: dependencyTokens(pkg.D).filter((token) => extraNames.has(token)),
      maps: maps.has(pkg.P),
      mapFiles: [...(mapFiles.get(pkg.P) || [])].sort()
    };
  }
  return repoIndex;
}
