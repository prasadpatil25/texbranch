// Build the offline TeX Live repository tlmgr installs from.
//
// The machine's TeX tree is Alpine's, not a TeX Live installation: Alpine
// supplies the binaries and the collections the paper needs, and its texlive
// package has no local tlpdb. What it has is the tlmgr script and the
// TeXLive Perl modules, so a generated local database is enough to make the
// official manager work. This script writes that database, the repository
// tlpdb tlmgr reads, the owner map an auto-install consults, and the package
// archives themselves.
//
// The mirror is not the whole of TeX Live. Alpine already installed the
// collections the paper uses; the set here is every package that ships a
// LaTeX resource file those collections do not, plus its dependency closure.
// That is what a compile can ask for and not find. The selection is made
// against the archives' own file lists (manifest.packages), so the image and
// the mirror cannot disagree about what is installed.
//
// It also carries what the image has and BusyTeX's pack does not (`image: true`
// in repo.json). A session without the machine -- how editor.html opens most
// projects -- compiles in the tab, where a file the pack lacks comes from its
// container; with no machine there is no tree to read it from, and these
// packages, installed on the image, had no container either. 602 packages with
// LaTeX files were out of reach that way, `algorithms`, `algorithmicx`,
// `algorithm2e`, `acmart`, `elsarticle`, `llncs`, `revtex` and `ieeetran`
// among them; their containers are about 27 MB. The machine never installs
// them (the image has them); the page only unpacks them. Without BusyTeX's
// pack list beside the image (spikes/tex/busytex.mjs) they are left out.
// They are described and fetched by a tlpdb of their own (image.tlpdb, the
// mirror's as it was when they were first fetched, then reused): tlnet
// replaces a container when its package changes, so 33 of them no longer
// matched the pinned tlpdb (acmart among them), and the pinned one cannot
// move without the image, whose tlmgr checks the mirror's containers by it.
// tlmgr never reads image.tlpdb.
//
// Run from the repository root, after prepare.mjs:
//   node spikes/tex/tlnet.mjs
//   node spikes/tex/tlnet.mjs --dry-run   # write indexes, fetch no archives
//
// The output is spikes/tex/tlnet/, all gitignored: tlpkg/texlive.tlpdb and
// its .sha512, local.tlpdb, owner.map, repo.json, archive/*.tar.xz, tlnet.json.

import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ownerMap } from "./repo-index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = join(HERE, "packages");
const EXTRA_DIR = join(HERE, "extras");
const TLNET_DIR = join(HERE, "tlnet");
const ARCHIVE_DIR = join(TLNET_DIR, "archive");
const TLPDB_PATH = join(TLNET_DIR, "tlpkg", "texlive.tlpdb");
const TLPDB_SHA_PATH = join(TLNET_DIR, "tlpkg", "texlive.tlpdb.sha512");
const IMAGE_TLPDB_PATH = join(TLNET_DIR, "tlpkg", "image.tlpdb");
const IMAGE_TLPDB_SHA_PATH = join(TLNET_DIR, "tlpkg", "image.tlpdb.sha512");
const LOCAL_PATH = join(TLNET_DIR, "local.tlpdb");
const OWNER_PATH = join(TLNET_DIR, "owner.map");
const REPO_PATH = join(TLNET_DIR, "repo.json");
const META_PATH = join(TLNET_DIR, "tlnet.json");
const BUSYTEX_LIST = join(HERE, "image", "busytex", "texlive-extra.txt");

const MIRROR = (process.env.TLNET || "https://ftp.fau.de/ctan/systems/texlive/tlnet/")
  .replace(/\/?$/, "/");
const DRY = process.argv.includes("--dry-run");

// A LaTeX resource that names a package by file: the imports the app resolves.
// .tex/.ltx are not seeds -- a package that needs one usually ships it beside
// its .sty and comes in through that -- but they are indexed when present.
const SEED_EXT = new Set([
  ".sty", ".cls", ".clo", ".def", ".cfg", ".fd", ".ldf", ".bst", ".bbx", ".cbx", ".lbx"
]);
const MAP_EXT = new Set([
  ".sty", ".cls", ".clo", ".def", ".cfg", ".fd", ".ldf", ".bst", ".bbx", ".cbx", ".lbx",
  ".tex", ".ltx", ".enc", ".cmap", ".map", ".ttf", ".otf", ".ttc", ".tfm", ".pfb", ".vf"
]);
const EXT_OF = (path) => {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot).toLowerCase();
};
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);

// The infrastructure install-tl would have written into the local database.
// It is all in Alpine's texlive/texmf-dist packages; the records tell tlmgr
// those files exist, and the symlink farm makes the commands reachable.
const INFRA = [
  "hyphen-base", "kpathsea", "kpathsea.i386-linux", "scheme-infraonly",
  "texlive-scripts", "texlive-scripts.i386-linux",
  "texlive.infra", "texlive.infra.i386-linux"
];

const INSTALLATION = `name 00texlive.installation
category TLCore
depend opt_autobackup:0
depend opt_backupdir:tlpkg/backups
depend opt_create_formats:0
depend opt_desktop_integration:0
depend opt_file_assocs:0
depend opt_generate_updmap:0
depend opt_install_docfiles:0
depend opt_install_srcfiles:0
depend opt_location:/var/cache/tlnet
depend opt_post_code:0
depend opt_sys_bin:/usr/local/bin
depend opt_sys_info:/usr/local/share/info
depend opt_sys_man:/usr/local/share/man
depend opt_w32_multi_user:1
depend setting_available_architectures:i386-linux
depend setting_platform:i386-linux`;

const sha512 = (buffer) => createHash("sha512").update(buffer).digest("hex");
const mb = (bytes) => (bytes / 1048576).toFixed(1);

function parseTlpdb(text) {
  const records = new Map();
  for (const block of text.replace(/\r\n/g, "\n").split(/\n\n+/)) {
    const lines = block.split("\n");
    const field = (name) => {
      const line = lines.find((l) => l.startsWith(`${name} `));
      return line ? line.slice(name.length + 1).trim() : null;
    };
    const name = field("name");
    if (!name) continue;
    const record = {
      name,
      category: field("category") || "",
      revision: Number(field("revision") || 0),
      size: Number(field("containersize") || 0),
      checksum: field("containerchecksum"),
      files: [],
      deps: [],
      executes: []
    };
    let reading = null;
    for (const line of lines) {
      if (line.startsWith("runfiles ")) { reading = "runfiles"; continue; }
      if (line.startsWith("binfiles ")) { reading = "binfiles"; continue; }
      if (/^\S/.test(line)) { reading = null; }
      if (reading === "runfiles" && /^\s/.test(line)) {
        const path = line.trim().replace(/^RELOC\//, "");
        if (path) record.files.push(path);
        continue;
      }
      if (reading === "binfiles" && /^\s/.test(line)) {
        const path = line.trim();
        if (path) record.files.push(path);
      }
      if (line.startsWith("depend ")) record.deps.push(line.slice(7).trim());
      if (line.startsWith("execute ")) {
        const [action, ...rest] = line.slice(8).trim().split(/\s+/);
        record.executes.push({ action, args: rest });
      }
    }
    records.set(name, record);
  }
  return records;
}

function parseOwnerBases(text) {
  const bases = new Set();
  for (const line of text.split(/\r?\n/)) {
    const base = line.trim().split(/\s+/)[0];
    if (base) bases.add(base);
  }
  return bases;
}

function mirrorDeps(record, records, mirror) {
  const deps = [];
  for (const dep of record.deps) {
    if (!mirror.has(dep) || deps.includes(dep)) continue;
    const target = records.get(dep);
    if (!target || target.category === "Collection" || target.category === "Scheme") continue;
    if (target.files.some((file) => file.startsWith("bin/"))) continue;
    deps.push(dep);
  }
  return deps;
}

async function fetchOk(url, { attempts = 4 } = {}) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      last = err;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`cannot fetch ${url}: ${last.message}`);
}

async function tlpdbFiles(path = TLPDB_PATH, shaPath = TLPDB_SHA_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && existsSync(shaPath)) {
    const expected = readFileSync(shaPath, "utf8").trim().split(/\s+/)[0];
    if (sha512(readFileSync(path)) === expected) {
      console.log(`${basename(path)}: reusing ${mb(statSync(path).size)} MB, sha512 ${expected.slice(0, 12)}`);
      return { expected, bytes: statSync(path).size };
    }
  }
  console.log(`${basename(path)}: fetching from ${MIRROR}tlpkg/`);
  const shaText = (await fetchOk(`${MIRROR}tlpkg/texlive.tlpdb.sha512`)).toString("utf8");
  const expected = shaText.trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{128}$/.test(expected)) {
    throw new Error(`the mirror's texlive.tlpdb.sha512 does not start with a sha512: ${shaText.slice(0, 80)}`);
  }
  const database = await fetchOk(`${MIRROR}tlpkg/texlive.tlpdb`);
  const actual = sha512(database);
  if (actual !== expected) {
    throw new Error(`texlive.tlpdb sha512 mismatch: got ${actual}, mirror says ${expected}`);
  }
  writeFileSync(path, database);
  writeFileSync(shaPath, `${expected}  ${basename(path)}\n`);
  console.log(`${basename(path)}: ${mb(database.length)} MB, sha512 ${expected.slice(0, 12)}`);
  return { expected, bytes: database.length };
}

function localDatabase(records) {
  const config = records.get("00texlive.config");
  if (!config) throw new Error("the repository tlpdb has no 00texlive.config record");
  const chosen = [config.text, INSTALLATION];
  for (const name of INFRA) {
    const record = records.get(name);
    if (!record) throw new Error(`the repository tlpdb has no ${name} record`);
    chosen.push(record.text);
  }
  return `${chosen.join("\n\n")}\n`;
}

function selection(records, prepared) {
  const chosen = new Set();
  for (const record of records.values()) {
    if (record.category !== "Package") continue;
    if (!record.files.length) continue;
    const hasMissing = record.files.some((file) =>
      SEED_EXT.has(EXT_OF(file)) && !prepared.has(baseOf(file)));
    if (hasMissing) chosen.add(record.name);
  }

  // The closure is what a package needs to work, not just to unpack. It also
  // brings in the font packages whose .tfm or .otf files a .sty loads.
  const queue = [...chosen];
  while (queue.length) {
    const record = records.get(queue.shift());
    if (!record) continue;
    for (const dep of record.deps) {
      if (chosen.has(dep) || INFRA.includes(dep)) continue;
      const target = records.get(dep);
      if (!target) continue;
      if (target.category !== "Package" && target.category !== "TLCore") continue;
      if (target.files.some((file) => file.startsWith("bin/"))) continue;
      if (dep.startsWith("collection-") || dep.startsWith("scheme-")) continue;
      chosen.add(dep);
      queue.push(dep);
    }
  }
  return [...chosen].filter((name) => records.get(name)?.size > 0).sort();
}

/**
 * Packages the image has whose LaTeX files BusyTeX's pack lacks: the page
 * unpacks them for a compile in the tab, the machine already has them.
 * `records` is image.tlpdb's; a package the pinned tlpdb does not name came
 * after the image and is not on it.
 */
function imageOnly(records, pinned, mirror, packBases) {
  const chosen = new Set(mirror);
  const picked = [];
  for (const record of records.values()) {
    if (record.category !== "Package" || chosen.has(record.name) || !pinned.has(record.name) ||
        !(record.size > 0)) continue;
    if (record.files.some((file) => SEED_EXT.has(EXT_OF(file)) && !file.includes("/doc/") &&
        !file.includes("/source/") && !packBases.has(baseOf(file)))) picked.push(record.name);
  }
  return picked.sort();
}

function ownerAndRepo(records, mirror, prepared, image = []) {
  const owners = new Map();
  const index = {};
  const onImage = new Set(image);
  for (const name of [...mirror, ...image]) {
    const record = records.get(name);
    const mapFiles = [];
    let maps = false;
    for (const file of record.files) {
      if (file.includes("/doc/") || file.includes("/source/")) continue;
      const base = baseOf(file);
      // An image package's files are all on the image: they are named
      // anyway, for the page, which has no image to look in.
      if (MAP_EXT.has(EXT_OF(file)) && (onImage.has(name) || !prepared.has(base))) {
        if (!owners.has(base)) owners.set(base, new Set());
        owners.get(base).add(name);
      }
      if (EXT_OF(file) === ".map") mapFiles.push(`usr/share/texmf-dist/${file}`);
    }
    for (const execute of record.executes) {
      if (/^add(?:Pl|Mixed|Kanji)?Map$/.test(execute.action)) maps = true;
    }
    index[name] = {
      file: `${name}.tar.xz`,
      deps: onImage.has(name) ? [] : mirrorDeps(record, records, new Set(mirror)),
      tl: true,
      maps,
      mapFiles: [...new Set(mapFiles)].sort()
    };
    // Installed on the image: the machine's installer leaves it alone
    // (installSets() in src/tex/packages.js), the page unpacks it.
    if (onImage.has(name)) index[name].image = true;
  }
  const lines = [...owners.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([base, pkgs]) => `${base} ${[...pkgs].sort().join(" ")}`);
  return {
    ownerText: lines.length ? `${lines.join("\n")}\n` : "",
    repoIndex: index
  };
}

async function downloadArchives(records, mirror) {
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  const todo = [];
  for (const name of mirror) {
    const record = records.get(name);
    const path = join(ARCHIVE_DIR, `${name}.tar.xz`);
    if (existsSync(path) && sha512(readFileSync(path)) === record.checksum) continue;
    todo.push({ name, record, path });
  }
  const bytes = todo.reduce((sum, { record }) => sum + record.size, 0);
  console.log(`archives: ${mirror.length - todo.length} present, ${todo.length} to fetch, ${mb(bytes)} MB`);
  if (DRY || !todo.length) return { fetched: 0, reused: mirror.length - todo.length, bytes };

  let done = 0;
  let fetched = 0;
  let next = 0;
  const worker = async () => {
    for (;;) {
      const at = next++;
      if (at >= todo.length) return;
      const { name, record, path } = todo[at];
      const url = `${MIRROR}archive/${name}.tar.xz`;
      const body = await fetchOk(url);
      if (body.length !== record.size) {
        throw new Error(`${name}: fetched ${body.length} bytes, tlpdb says ${record.size}`);
      }
      const digest = sha512(body);
      if (digest !== record.checksum) {
        throw new Error(`${name}: sha512 mismatch: got ${digest}, tlpdb says ${record.checksum}`);
      }
      const part = `${path}.part`;
      writeFileSync(part, body);
      renameSync(part, path);
      done += body.length;
      fetched++;
      if (fetched % 10 === 0 || at === todo.length - 1) {
        process.stdout.write(`  ${fetched}/${todo.length} (${mb(done)} MB)\r`);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  process.stdout.write("\n");
  return { fetched, reused: mirror.length - todo.length, bytes };
}

async function main() {
  mkdirSync(join(TLNET_DIR, "tlpkg"), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(HERE, "manifest.json"), "utf8"));
  const preparedOwner = await ownerMap(manifest.packages, [], {
    packageDir: PACKAGE_DIR, extraDir: EXTRA_DIR
  });
  const prepared = parseOwnerBases(preparedOwner.text);
  console.log(`prepared set: ${manifest.packages.length} packages, ${prepared.size} resource basenames`);

  const { expected, bytes: tlpdbBytes } = await tlpdbFiles();
  const records = parseTlpdb(readFileSync(TLPDB_PATH, "utf8"));
  // Attach the record text without re-reading the 20 MB file per package.
  const blocks = readFileSync(TLPDB_PATH, "utf8").replace(/\r\n/g, "\n").split(/\n\n+/);
  const textByName = new Map();
  for (const block of blocks) {
    const match = /^name (.+)$/m.exec(block);
    if (match) textByName.set(match[1], block.trimEnd());
  }
  for (const [name, record] of records) record.text = textByName.get(name);

  const mirror = selection(records, prepared);
  const archiveBytes = mirror.reduce((sum, name) => sum + records.get(name).size, 0);
  console.log(`mirror: ${mirror.length} packages, ${mb(archiveBytes)} MB compressed`);
  let image = [];
  // Every package by the tlpdb that describes it: the mirror's by the pinned
  // one, the image's by image.tlpdb.
  const described = new Map(records);
  if (existsSync(BUSYTEX_LIST)) {
    const packBases = new Set(readFileSync(BUSYTEX_LIST, "utf8").split(/\r?\n/).map(baseOf).filter(Boolean));
    await tlpdbFiles(IMAGE_TLPDB_PATH, IMAGE_TLPDB_SHA_PATH);
    const imageRecords = parseTlpdb(readFileSync(IMAGE_TLPDB_PATH, "utf8"));
    image = imageOnly(imageRecords, records, mirror, packBases);
    for (const name of image) described.set(name, imageRecords.get(name));
    const imageBytes = image.reduce((sum, name) => sum + described.get(name).size, 0);
    console.log(`for the tab: ${image.length} packages on the image that BusyTeX's pack lacks, ${mb(imageBytes)} MB compressed`);
  } else {
    console.log("BusyTeX's pack list is not beside the image (node spikes/tex/busytex.mjs): " +
      "the packages only the image has are left out, and a session without the machine cannot reach them");
  }

  writeFileSync(LOCAL_PATH, localDatabase(records));
  const { ownerText, repoIndex } = ownerAndRepo(described, mirror, prepared, image);
  writeFileSync(OWNER_PATH, ownerText);
  writeFileSync(REPO_PATH, `${JSON.stringify(repoIndex, null, 2)}\n`);
  console.log(`local tlpdb: ${statSync(LOCAL_PATH).size} bytes, ${INFRA.length + 2} records`);
  console.log(`owner map: ${ownerText.split("\n").length - 1} files, ${mb(Buffer.byteLength(ownerText))} MB`);
  console.log(`repo index: ${mirror.length + image.length} packages, ` +
    `${mirror.reduce((n, name) => n + repoIndex[name].deps.length, 0)} dependencies`);

  const downloaded = await downloadArchives(described, [...mirror, ...image]);
  writeFileSync(META_PATH, `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    mirror: MIRROR,
    tlpdb: { sha512: expected, bytes: tlpdbBytes },
    local: { records: INFRA.length + 2, bytes: statSync(LOCAL_PATH).size },
    packages: mirror.length,
    imagePackages: image.length,
    archiveBytes,
    fetched: downloaded.fetched,
    reused: downloaded.reused,
    ownerMap: { files: ownerText.split("\n").length - 1, bytes: Buffer.byteLength(ownerText) },
    repoIndex: { packages: mirror.length + image.length, bytes: statSync(REPO_PATH).size }
  }, null, 2)}\n`);
  console.log(`wrote spikes/tex/tlnet (${DRY ? "dry run: no archives" : "ready"})`);
}

await main();
