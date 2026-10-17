// Pack a font package the repository cannot carry into a synthetic Alpine
// package. The repository is the texmf-dist family minus -doc, -examples and
// -dbg; fontsextra -- the collection lato and fontawesome5 live in -- is
// 897 MB compressed and cannot fit a disk a browser will hand back, so the
// few fonts a document actually names are packed here instead, from the TeX
// Live archive of the package, and checked into extras/ as ordinary
// repository members.
//
// The layout is abuild's v2, verified against apk-tools 2.14.4 reading it:
//   control.tar.gz = gzip(tar(.PKGINFO))                       -- cut, no zeros
//   data.tar.gz    = gzip(tar(dirs, pax checksums, files, zeros))
//   .apk           = control.tar.gz + data.tar.gz, message length = datahash
//   datahash       = sha256 of the data member's compressed bytes
// Each regular file carries pax extended headers (ctime, atime, and an
// APK-TOOLS.checksum.SHA1 digest) -- apk 2.x records those in its installed
// database, and a file without them makes it report a broken package.
//
// Run from anywhere:  node spikes/tex/make-apk.mjs [package...]
// The names are TeX Live package names under tlnet/archive -- fontawesome5
// and lato are built by name, and the default is fontawesome5. Each archive
// is downloaded into this directory on first run (it is gitignored, like the
// packages the image fetch does), then written to extras/ as
// texmf-dist-<name>-2024.0-r0.apk. The CTAN tlnet mirrors track the current
// TeX Live year while the image is TeX Live 2024; the payloads these packages
// carry -- .sty, .fd, .tfm, .pfb, .map -- are stable across years, so the
// mix is deliberate, not an oversight. After building, refresh the served
// repository index with: node spikes/tex/refresh-repo.mjs

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, "extras");

const VERSION = "2024.0-r0";

// What each known package calls itself. A package outside this table is
// still packable: it gets generic metadata, since the packer only needs the
// name to find the archive.
const KNOWN = {
  fontawesome5: {
    description: "Font Awesome 5 icon fonts and LaTeX support",
    url: "https://ctan.org/pkg/fontawesome5",
    license: "OFL-1.1"
  },
  lato: {
    description: "Lato fonts with LaTeX support",
    url: "https://ctan.org/pkg/lato",
    license: "OFL-1.1"
  }
};

// A fixed time for every header, near the TeX Live 2024 release, so a rerun
// produces the same archive rather than a new mtime in every entry.
const MTIME = 1728000000;
const PREFIX = "usr/share/texmf-dist";
const CHECKSUM_KEY = "APK-TOOLS.checksum.SHA1";

// --------------------------------------------------------------- the source

async function source(pkg) {
  if (!existsSync(pkg.tree)) {
    if (!existsSync(pkg.archive)) {
      console.log(`fetching ${pkg.sourceUrl}`);
      const response = await fetch(pkg.sourceUrl);
      if (!response.ok) throw new Error(`GET ${pkg.sourceUrl} -> ${response.status}`);
      writeFileSync(pkg.archive, Buffer.from(await response.arrayBuffer()));
    }
    console.log(`extracting ${basename(pkg.archive)}`);
    // bsdtar (Windows' tar, and the system tar on the guests this runs on)
    // reads xz. The archive's entries sit at the root -- fonts/, tex/ -- so
    // they are extracted into the tree, which plays the role of the TDS root.
    // It also carries a tlpkg/ directory of TeX Live metadata, which the
    // packer below leaves out.
    mkdirSync(pkg.tree, { recursive: true });
    const tar = spawnSync("tar", ["-xf", pkg.archive, "-C", pkg.tree], { stdio: "inherit" });
    if (tar.error || tar.status !== 0) throw new Error(`tar could not extract ${pkg.archive}`);
  }
}

// ------------------------------------------------------------------- the tar

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function tarHeader(name, size, mode, type) {
  if (Buffer.byteLength(name) > 100) throw new Error(`tar name too long: ${name}`);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(mode.toString(8).padStart(6, "0") + " \0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "utf8");
  header.write(MTIME.toString(8).padStart(11, "0") + "\0", 136, 12, "utf8");
  header.write("        ", 148, 8, "utf8");
  header.write(type, 156, 1, "utf8");
  header.write("ustar\0" + "00", 257, 8, "utf8");
  header.write("root", 265, 32, "utf8");
  header.write("root", 297, 32, "utf8");
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
  return header;
}

function tarEntry(name, data, mode, type = "0") {
  const parts = [tarHeader(name, data.length, mode, type), data];
  const pad = (512 - (data.length % 512)) % 512;
  if (pad) parts.push(Buffer.alloc(pad));
  return parts;
}

// The pax record format is "LENGTH key=value\n" where LENGTH counts the whole
// record, itself included -- so the digit count is part of what it counts.
function paxRecord(name, value) {
  const body = `${name}=${value}`;
  let len = 1 + body.length + 1 + 1;
  for (let i = len; i > 9; i = Math.floor(i / 10)) len++;
  return `${len} ${body}\n`;
}

function paxChecksumBlob(hex) {
  return Buffer.from(
    paxRecord("ctime", "0") + paxRecord("atime", "0") + paxRecord(CHECKSUM_KEY, hex),
    "utf8"
  );
}

// ------------------------------------------------------------------- packing

async function main() {
  const requested = process.argv.slice(2);
  if (!requested.length) requested.push("fontawesome5");

  for (const name of requested) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
      throw new Error(`${JSON.stringify(name)} is not a TeX Live package name`);
    }
    const known = KNOWN[name] || {
      description: `TeX Live package ${name}`,
      url: `https://ctan.org/pkg/${name}`,
      license: "unknown"
    };
    await pack({
      treeName: name,
      pkgName: `texmf-dist-${name}`,
      ...known,
      archive: join(HERE, `${name}.tar.xz`),
      tree: join(HERE, name),
      sourceUrl: `https://mirrors.ctan.org/systems/texlive/tlnet/archive/${name}.tar.xz`
    });
  }
}

async function pack(pkg) {
  await source(pkg);

  const files = walk(pkg.tree).filter((f) => !relative(pkg.tree, f).startsWith("tlpkg"));
  const entries = [];
  const dirs = new Set();
  let total = 0;
  for (const f of files) {
    const rel = relative(pkg.tree, f).split("\\").join("/");
    const target = `${PREFIX}/${rel}`;
    let dir = target.slice(0, target.lastIndexOf("/"));
    while (dir) { dirs.add(dir); dir = dir.slice(0, dir.lastIndexOf("/")); }
    const data = readFileSync(f);
    total += data.length;
    entries.push({ name: target, data });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  // --- data tar ---
  const dataParts = [];
  for (const dir of [...dirs].sort()) {
    if (dir === "." || dir === "") continue;
    dataParts.push(...tarEntry(dir + "/", Buffer.alloc(0), 0o755, "5"));
  }
  for (const e of entries) {
    const hex = createHash("sha1").update(e.data).digest("hex");
    const pax = paxChecksumBlob(hex);
    dataParts.push(...tarEntry(`PaxHeaders/${basename(e.name)}`, pax, 0o644, "x"));
    dataParts.push(...tarEntry(e.name, e.data, 0o644, "0"));
  }
  dataParts.push(Buffer.alloc(1024));
  const dataTarGz = gzipSync(Buffer.concat(dataParts), { level: 9 });
  const datahash = createHash("sha256").update(dataTarGz).digest("hex");

  // --- control tar (cut: no end-of-archive zero blocks) ---
  const pkginfo = [
    "# Generated by make-apk.mjs from the TeX Live package archive",
    `pkgname = ${pkg.pkgName}`,
    `pkgver = ${VERSION}`,
    `pkgdesc = ${pkg.description}`,
    `url = ${pkg.url}`,
    `builddate = ${MTIME}`,
    "packager = repo-root-disk-app",
    `size = ${total}`,
    "arch = noarch",
    "origin = texmf-dist",
    `license = ${pkg.license}`,
    `datahash = ${datahash}`
  ].join("\n") + "\n";
  const controlParts = tarEntry(".PKGINFO", Buffer.from(pkginfo, "utf8"), 0o644, "0");
  const controlTarGz = gzipSync(Buffer.concat(controlParts), { level: 9 });

  const apk = Buffer.concat([controlTarGz, dataTarGz]);
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  const out = join(OUT_DIR, `${pkg.pkgName}-${VERSION}.apk`);
  writeFileSync(out, apk);
  console.log(`${out}`);
  console.log(`  ${apk.length} bytes (control ${controlTarGz.length} + data ${dataTarGz.length})`);
  console.log(`  ${entries.length} files, ${total} bytes installed, ${dirs.size} dirs`);
  console.log(`  datahash: ${datahash}`);
  console.log(`  sha256:   ${createHash("sha256").update(apk).digest("hex")}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
