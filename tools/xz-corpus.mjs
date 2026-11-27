// Every container of the local TeX Live mirror through src/tex/xz.js, against
// the system's own `xz -d`, byte for byte. The suite (src/test-tex-xz.mjs)
// runs a sample; this is the whole corpus, for after a change to the decoder.
//
//   node tools/xz-corpus.mjs [--limit N]
//
// Needs spikes/tex/tlnet/archive/ (node spikes/tex/tlnet.mjs) and xz on PATH.

import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { unxz } from "../src/tex/xz.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "spikes/tex/tlnet/archive");
const at = process.argv.indexOf("--limit");
const limit = at >= 0 ? Number(process.argv[at + 1]) : Infinity;

const files = readdirSync(DIR).filter((f) => f.endsWith(".tar.xz")).sort().slice(0, limit);
let ok = 0, bad = 0, inBytes = 0, outBytes = 0, ms = 0;
for (const file of files) {
  const input = readFileSync(join(DIR, file));
  const want = execFileSync("xz", ["-dc", join(DIR, file)], { maxBuffer: 1 << 30 });
  const t0 = performance.now();
  let got;
  try { got = unxz(input); } catch (err) { bad++; console.log(`FAIL ${file}: ${err.message}`); continue; }
  ms += performance.now() - t0;
  if (got.length === want.length && Buffer.from(got.buffer, got.byteOffset, got.length).equals(want)) {
    ok++;
    inBytes += input.length;
    outBytes += got.length;
  } else {
    bad++;
    let first = 0;
    while (first < Math.min(got.length, want.length) && got[first] === want[first]) first++;
    console.log(`FAIL ${file}: ${got.length} bytes against ${want.length}, first difference at ${first}`);
  }
}
console.log(`${ok} of ${files.length} containers identical to xz -d; ${(inBytes / 1048576).toFixed(0)} MB -> ` +
  `${(outBytes / 1048576).toFixed(0)} MB in ${(ms / 1000).toFixed(1)} s (${(outBytes / 1048576 / (ms / 1000)).toFixed(0)} MB/s)`);
process.exit(bad ? 1 : 0);
