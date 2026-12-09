// Tests for src/tex/assets.js (where the large assets are fetched from) and
// tools/stage-assets.mjs (their layout on an asset host).
//
// Two ways this goes wrong without a sound. A moved image whose identity
// moved with it: every branch's manifest names IMAGE.url as its base, so the
// fetch location may change and the name may not. And v86's part naming:
// it splits a URL at the leftmost /\.[^\.]+(\.zst)?$/, so on a host with dots
// in its name the parts were asked for under a garbled name, 404'd, and v86
// retried forever with the BIOS waiting. The checks run v86's own pattern
// over the URLs the page would hand it.
//
// Run with: node src/test-tex-assets.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assetBaseFor, resolveAsset, v86PartNaming, partsUrl, asset, ASSET_BASE } from "./tex/assets.js";
import { IMAGE, PROFILE } from "./tex/profile.js";
import { stagedFiles, corsRule } from "../tools/stage-assets.mjs";
import { mirrorFetch } from "./tex/asset-paths.js";
import { readFileSync } from "node:fs";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

const ROOT = new URL("../", import.meta.url).href;
const BASE = "https://pub-abc123.r2.dev/rrd/2026-11/";

console.log("assetBaseFor");
{
  const config = { assets: { "you.github.io": "https://pub-abc123.r2.dev/rrd/2026-11", "bad.example": "javascript:alert(1)", "rel.example": "/assets/" } };
  eq("the page's host names its base, a slash added", assetBaseFor(config, "you.github.io"), BASE);
  eq("another host keeps the assets beside the app", assetBaseFor(config, "localhost"), null);
  eq("only http and https", assetBaseFor(config, "bad.example"), null);
  eq("a base must be absolute", assetBaseFor(config, "rel.example"), null);
  eq("no map", assetBaseFor({}, "you.github.io"), null);
  eq("not an object", assetBaseFor("nonsense", "you.github.io"), null);
  eq("the committed default names no host", assetBaseFor({ assets: {} }, "you.github.io"), null);
}

console.log("resolveAsset");
{
  eq("no base: beside the app, as before", resolveAsset("../spikes/tex/image/image.json"), ROOT + "spikes/tex/image/image.json");
  eq("a base: the same path under it", resolveAsset("../spikes/tex/image/image.json", BASE), BASE + "spikes/tex/image/image.json");
  eq("a folder too (BusyTeX's)", resolveAsset("../spikes/tex/image/busytex/", BASE), BASE + "spikes/tex/image/busytex/");
  eq("the mirror's containers", resolveAsset(PROFILE.tlnetPackagesUrl, BASE), BASE + "spikes/tex/tlnet/archive/");
  eq("code and vendor files stay the app's", resolveAsset("../vendor/alpine/alpine-minirootfs-3.24.0-x86.tar.gz", BASE), ROOT + "vendor/alpine/alpine-minirootfs-3.24.0-x86.tar.gz");
  eq("the kernel stays the app's", resolveAsset("../guest/bzimage-linux4.bin", BASE), ROOT + "guest/bzimage-linux4.bin");
  eq("the image's identity is untouched: IMAGE.url is still its name", IMAGE.url, "../spikes/tex/image/tex-disk.img");
  eq("in Node there is no page, so no base", ASSET_BASE, null);
  eq("and asset() is beside the app", asset(IMAGE.meta), ROOT + "spikes/tex/image/image.json");
}

console.log("v86's part naming");
{
  // v86 asks for <basename>-<start>-<end><extension>.
  const name = (url) => { const { basename, extension } = v86PartNaming(url); return `${basename}-0-262144${extension}`; };
  eq("a path-absolute .zst beside the app", name("/spikes/tex/image/parts/tex-disk.zst"), "/spikes/tex/image/parts/tex-disk-0-262144.zst");
  eq("a dotted host with .zst: garbled from the host on, the bug", name("https://pub-abc123.r2.dev/rrd/parts/tex-disk.zst"), "https://pub-abc123.r2-0-262144.dev/rrd/parts/tex-disk.zst");
  eq("a dotted host with .img.zst: right", name("https://pub-abc123.r2.dev/rrd/parts/tex-disk.img.zst"), "https://pub-abc123.r2.dev/rrd/parts/tex-disk-0-262144.img.zst");
}

console.log("partsUrl");
{
  const page = "http://127.0.0.1:8000";
  eq("beside the app: the path-absolute URL, as before", partsUrl(`${page}/spikes/tex/image/parts/tex-disk.zst`, page), "/spikes/tex/image/parts/tex-disk.zst");
  eq("on an asset host: the .img.zst name", partsUrl(`${BASE}spikes/tex/image/parts/tex-disk.zst`, "https://you.github.io"),
     `${BASE}spikes/tex/image/parts/tex-disk.img.zst`);
  eq("a dot in the base's path is fine: the pattern cannot reach back past .img",
     partsUrl("https://pub-abc123.r2.dev/rrd/v1.2/spikes/tex/image/parts/tex-disk.zst", "https://you.github.io"),
     "https://pub-abc123.r2.dev/rrd/v1.2/spikes/tex/image/parts/tex-disk.img.zst");
  eq("a page path with a dot beside the app: not used", partsUrl(`${page}/a.b/spikes/tex/image/parts/tex-disk.zst`, page), null);
  eq("a query: not used", partsUrl(`${BASE}spikes/tex/image/parts/tex-disk.zst?x=1`, "https://you.github.io"), null);
  const remote = partsUrl(`${BASE}spikes/tex/image/parts/tex-disk.zst`, "https://you.github.io");
  const { basename, extension } = v86PartNaming(remote);
  eq("and v86 asks for exactly the files staging writes", `${basename}-1000079360-1000341504${extension}`,
     `${BASE}spikes/tex/image/parts/tex-disk-1000079360-1000341504.img.zst`);
}

console.log("stagedFiles");
{
  const root = mkdtempSync(join(tmpdir(), "rrd-stage-"));
  const put = (path, bytes = 1) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), Buffer.alloc(bytes)); };
  try {
    put("spikes/tex/image/image.json", 10);
    put("spikes/tex/image/boot-state.zst", 20);
    put("spikes/tex/image/owner.map");
    put("spikes/tex/image/repo.json");
    put("spikes/tex/image/tex-disk.img", 100);
    put("spikes/tex/image/busytex-assets.tar.gz", 50);
    put("spikes/tex/image/parts/tex-disk-0-262144.zst", 5);
    put("spikes/tex/image/parts/tex-disk-262144-524288.zst", 5);
    put("spikes/tex/image/parts/notes.txt");
    for (const n of ["SOURCE.txt", "busytex.js", "busytex.wasm", "busytex_worker.js", "busytex_pipeline.js", "busytex_biber.js",
      "texlive-extra.js", "texlive-extra.data", "texlive-extra.txt", "biber.js", "biber.wasm", "biber.data",
      "texlive-basic.data", "texlive-recommended.data"]) put(`spikes/tex/image/busytex/${n}`);
    put("spikes/tex/tlnet/owner.map");
    put("spikes/tex/tlnet/repo.json");
    put("spikes/tex/tlnet/local.tlpdb");
    put("spikes/tex/tlnet/archive/fontawesome5.tar.xz");
    const { files, missing } = stagedFiles({ root });
    const paths = files.map((f) => f.path);
    check("parts are renamed .img.zst", paths.includes("spikes/tex/image/parts/tex-disk-0-262144.img.zst") && !paths.some((p) => /parts\/.*[^g]\.zst$/.test(p)));
    check("only parts go under parts/", !paths.includes("spikes/tex/image/parts/notes.txt.img.zst") && !paths.some((p) => p.endsWith("notes.txt")));
    check("the raw image is left out", !paths.includes("spikes/tex/image/tex-disk.img"));
    check("and the release tarball", !paths.some((p) => p.endsWith(".tar.gz")));
    check("BusyTeX's unused tiers are left out", !paths.some((p) => /texlive-(basic|recommended)/.test(p)));
    check("its loaded tier, engine and biber are in", ["texlive-extra.data", "busytex.wasm", "biber.data", "SOURCE.txt"].every((n) => paths.includes(`spikes/tex/image/busytex/${n}`)));
    check("the mirror's index and containers are in, its tlpdb (baked into the image) out",
      paths.includes("spikes/tex/tlnet/owner.map") && paths.includes("spikes/tex/tlnet/archive/fontawesome5.tar.xz") && !paths.includes("spikes/tex/tlnet/local.tlpdb"));
    eq("nothing missing", missing, []);
    eq("sizes are the files'", files.find((f) => f.path.endsWith("boot-state.zst")).bytes, 20);
    check("--raw adds the raw image", stagedFiles({ root, raw: true }).files.some((f) => f.path.endsWith("tex-disk.img")));
    check("--no-tlnet leaves the mirror out", !stagedFiles({ root, tlnet: false }).files.some((f) => f.path.includes("tlnet")));
    // The saved machine under the name its record gives it, beside the fixed one.
    writeFileSync(join(root, "spikes/tex/image/image.json"), JSON.stringify({ state: { file: "boot-state-0123abcd.zst" } }));
    put("spikes/tex/image/boot-state-0123abcd.zst", 20);
    const named = stagedFiles({ root }).files.map((f) => f.path);
    check("the state its record names is staged too", named.includes("spikes/tex/image/boot-state-0123abcd.zst") &&
      named.includes("spikes/tex/image/boot-state.zst"));
    writeFileSync(join(root, "spikes/tex/image/image.json"), JSON.stringify({ state: { file: "../../secret.zst" } }));
    check("but never a path the record makes up", !stagedFiles({ root }).files.some((f) => f.path.includes("secret")));
    rmSync(join(root, "spikes/tex/image/busytex/biber.data"));
    eq("a file not built yet is named", stagedFiles({ root }).missing, ["spikes/tex/image/busytex/biber.data"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const rule = corsRule(["https://you.github.io"])[0];
  check("the CORS rule allows GET and HEAD from the app and exposes the lengths",
    rule.AllowedOrigins[0] === "https://you.github.io" && rule.AllowedMethods.join() === "GET,HEAD" && rule.ExposeHeaders.includes("Content-Length"));
}

console.log("\nthe mirror is asked again, not taken from the browser's copy");
{
  // The asset host sends no Cache-Control: a browser kept the old index for
  // a day after the mirror was replaced, and algorithm.sty had no container.
  const asked = [];
  await mirrorFetch("https://assets.example/spikes/tex/tlnet/repo.json", async (url, init) => { asked.push([url, init]); return {}; });
  eq("with cache: no-cache (an ETag's 304 when unchanged)", asked, [["https://assets.example/spikes/tex/tlnet/repo.json", { cache: "no-cache" }]]);
  // Every fetch of the mirror goes through it: the page's and the service worker's.
  const plainFetches = (path) => readFileSync(new URL(path, import.meta.url), "utf8").split(/\r?\n/)
    .filter((line) => /tlnet(?:Index|Packages)Url/.test(line) && /\bfetch(?:ArrayBuffer)?\(/.test(line) && !/mirrorFetch\(|mirror: true/.test(line));
  eq("no mirror fetch in the page bypasses it", plainFetches("../app/tex.js"), []);
  eq("nor in the service worker", plainFetches("./tex/remote-sw.js"), []);
  check("and the service worker's index and containers both use it",
    (readFileSync(new URL("./tex/remote-sw.js", import.meta.url), "utf8").match(/await mirrorFetch\(/g) || []).length === 2);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
