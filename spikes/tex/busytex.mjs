// Fetch and unpack BusyTeX beside the served TeX image.
//
// The release is TeXlyre's assets-v1.4.1 build of BusyTeX: TeX Live 2026 data
// packs, the combined busytex.wasm (pdfTeX, XeTeX and LuaHBTeX), and the
// worker/pipeline scripts. The tarball is 497.6 MB and unpacks to 636 MB of
// `.data` plus 32 MB of wasm. The image pipeline's artifacts are gitignored
// for the same reason: they are large, regenerable downloads, not source.
//
//   node spikes/tex/busytex.mjs [--force]
//
// It writes spikes/tex/image/busytex/. The archive's SHA-256 is pinned: a
// changed release at the same URL is a different engine, and the parity
// measurement in src/tex/busytex.js was made against these bytes. What the
// packs lack -- collection-science, collection-publishers, most fonts -- is
// not packed here: the page takes it from the machine's own TeX tree, the
// same TeX Live release (src/tex/busytex.js).

import { createHash } from "node:crypto";
import {
  createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync, copyFileSync, writeFileSync
} from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize } from "node:path";

const ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const IMAGE = join(ROOT, "spikes/tex/image");
const TARGET = join(IMAGE, "busytex");
const ARCHIVE = join(IMAGE, "busytex-assets.tar.gz");
const URL = "https://github.com/TeXlyre/texlyre-busytex/releases/download/assets-v1.4.1/busytex-assets.tar.gz";
const SHA256 = "4f63731fe4ec9238d877846074ab424350add6f6e956944def389e6752d2c78b";

const force = process.argv.includes("--force");
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * extra/ held what the packs lack: copies of single files (IEEEtran.cls, the
 * algorithm styles), then a tar of Lato and Font Awesome 5 from tracked
 * APKs. The machine's tree supplies all of it now, so an older run's extra/
 * is removed rather than left to look current.
 */
function clearExtras() {
  rmSync(join(TARGET, "extra"), { recursive: true, force: true });
}

function complete() {
  for (const name of ["busytex.wasm", "busytex.js", "busytex_worker.js", "texlive-basic.data", "texlive-recommended.data", "texlive-extra.data"]) {
    if (!existsSync(join(TARGET, name))) return false;
  }
  return true;
}

function writeSource() {
  writeFileSync(join(TARGET, "SOURCE.txt"),
    `BusyTeX assets-v1.4.1\n${URL}\nSHA-256 ${SHA256}\n` +
    "Data packs: TeX Live 2026 (TeXlyre build); a file they lack is taken from the machine's TeX tree.\n");
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function download() {
  mkdirSync(IMAGE, { recursive: true });
  const part = `${ARCHIVE}.part`;
  rmSync(part, { force: true });
  console.log(`downloading ${URL}`);
  const response = await fetch(URL, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`the BusyTeX release answered HTTP ${response.status}`);
  const total = Number(response.headers.get("content-length") || 0);
  let loaded = 0;
  let shown = -1;
  const hash = createHash("sha256");
  const body = Readable.fromWeb(response.body);
  body.on("data", (chunk) => {
    loaded += chunk.length;
    hash.update(chunk);
    if (total) {
      const percent = Math.floor((loaded / total) * 100);
      if (percent >= shown + 5) {
        shown = percent;
        process.stdout.write(`\r  ${String(percent).padStart(3)}%  ${mb(loaded)} / ${mb(total)}`);
      }
    }
  });
  await pipeline(body, createWriteStream(part));
  process.stdout.write("\n");
  if (total && loaded !== total) throw new Error(`the download stopped at ${loaded} of ${total} bytes`);
  const actual = hash.digest("hex");
  if (actual !== SHA256) {
    rmSync(part, { force: true });
    throw new Error(`the BusyTeX release changed: SHA-256 ${actual}, expected ${SHA256}`);
  }
  rmSync(ARCHIVE, { force: true });
  copyFileSync(part, ARCHIVE);
  rmSync(part, { force: true });
}

async function extract() {
  console.log(`unpacking ${mb(statSync(ARCHIVE).size)} into ${TARGET}`);
  rmSync(TARGET, { recursive: true, force: true });
  mkdirSync(TARGET, { recursive: true });
  const tar = spawnSync("tar", ["-xzf", ARCHIVE, "-C", TARGET, "--strip-components=1"], { stdio: "inherit" });
  if (tar.error) throw tar.error;
  if (tar.status !== 0) throw new Error(`tar exited ${tar.status}`);
}

if (!force && complete()) {
  clearExtras();
  writeSource();
  console.log(`BusyTeX is already in ${TARGET} (${mb(statSync(join(TARGET, "busytex.wasm")).size)} wasm)`);
  process.exit(0);
}

if (force || !existsSync(ARCHIVE)) await download();
else {
  const actual = await digest(ARCHIVE);
  if (actual !== SHA256) {
    console.log(`the cached archive is ${actual}, not the pinned release; downloading again`);
    await download();
  }
}

await extract();
for (const name of ["busytex.wasm", "busytex.js", "busytex_worker.js", "texlive-basic.js", "texlive-basic.data", "texlive-recommended.data", "texlive-extra.data"]) {
  if (!existsSync(join(TARGET, name))) throw new Error(`the BusyTeX release did not contain ${name}`);
}
clearExtras();
writeSource();

const bytes = ["busytex.wasm", "texlive-basic.data", "texlive-recommended.data", "texlive-extra.data"]
  .reduce((sum, name) => sum + statSync(join(TARGET, name)).size, 0);
console.log(`BusyTeX ready in ${TARGET}: ${mb(bytes)} of engine and packs`);
