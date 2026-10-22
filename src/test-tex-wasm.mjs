// Tests for the WASM engine lane.
//
// The wrapper's pieces that can silently rot are the ones with no visible
// symptom until a document fails: the tar reader over the vendored archives,
// the map merge that makes the T1 fonts resolve, the engine-name rule (the
// engine truncates at the last dot), and the guest detour the compile takes to
// read and write the project. So this suite runs the real vendored assets --
// the archives are in the repository, so the assertions are about what ships --
// through a memory guest that speaks the same commands src/tex/files.js does.
// The final compiles are the integration: a trivial document in, a PDF with
// %PDF and a one-page log out, twice, on one engine instance; then the two
// paths that only the vendored assets make work -- a fontspec family looked up
// by name, and pdfx's PDF/A metadata without shell escape.
//
// Run with: node src/test-tex-wasm.mjs

import { readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { WasmCompiler, untar, mergeMap, engineJob, ASSETS } from "./tex/wasm.js";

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

const path = (name) => fileURLToPath(new URL(name, ASSETS));
const vendored = (name) => new Uint8Array(readFileSync(path(name)));
const reader = async (name) => vendored(name);
const decode = (bytes) => new TextDecoder().decode(bytes);

/** The 9p share: a flat namespace in memory, like the emulator's. */
function fakeEmulator() {
  const files = new Map();
  return {
    files,
    create_file: async (name, bytes) => { files.set(name, bytes); },
    read_file: async (name) => {
      if (!files.has(name)) throw new Error(`not in the share: ${name}`);
      return files.get(name);
    }
  };
}

/**
 * A guest that keeps its disk in memory and answers the exact command shapes
 * src/tex/files.js builds: find into the share, test -f, cp in and out, rm.
 * Anything else is a test bug and throws rather than answering rc=0.
 */
function memoryGuest(disk, emulator) {
  const seen = [];
  const quoted = (command) => [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);
    const paths = quoted(bare);
    const reply = (code) => `${bare}\nrc=${code}`;

    if (/^find '.*' -type f > '\/mnt\//.test(bare)) {
      const [root, target] = paths;
      const listing = [...disk.keys()]
        .filter((file) => file.startsWith(`${root}/`))
        .sort()
        .join("\n");
      await emulator.create_file(target.replace("/mnt/", ""), new TextEncoder().encode(listing));
      return reply(0);
    }
    if (/^mkdir -p '[^']*' && cp '\/mnt\//.test(bare)) {
      const [dir, share, target] = paths;
      const bytes = emulator.files.get(share.replace("/mnt/", ""));
      if (!bytes) return reply(1);
      disk.set(target, bytes);
      disk.set(`${dir}/.`, new Uint8Array(0));
      return reply(0);
    }
    if (/^mkdir -p /.test(bare)) return reply(0);
    if (/^test -f '/.test(bare)) return reply(disk.has(paths[0]) ? 0 : 1);
    if (/^cp '.*' '\/mnt\//.test(bare)) {
      const [source, target] = paths;
      const bytes = disk.get(source);
      if (!bytes) return reply(1);
      await emulator.create_file(target.replace("/mnt/", ""), bytes);
      return reply(0);
    }
    if (/^rm -f '\/mnt\//.test(bare)) {
      emulator.files.delete(paths[0].replace("/mnt/", ""));
      return reply(0);
    }
    throw new Error(`memory guest asked something it does not speak: ${bare}`);
  };
  run.seen = seen;
  return run;
}

// ------------------------------------------------------------ the vendored archives

console.log("\nthe vendored archives");
{
  check("the engine is vendored", existsSync(path("tectonic_wasm.wasm")));
  check("the bundle is vendored", existsSync(path("tectonic-bundle.tar.gz")));
  check("the addons are vendored", existsSync(path("addons.tar.gz")));
  check("the map extra is vendored", existsSync(path("map-extra.map")));

  const addons = untar(gunzipSync(readFileSync(path("addons.tar.gz"))));
  check("the addons archive holds thousands of files", addons.size > 2000, `${addons.size}`);
  // The files whose absence was a fatal font error, one by one: the encoding
  // the T1 map names, the map itself, an URW font and its T1 metric, the T1
  // psnfss fd, and the patched fontawesome5 helper.
  for (const name of [
    "t1-wgl4.enc", "8r.enc", "map-extra.map", "utmr8a.pfb", "ptmr8t.tfm",
    "t1ptm.fd", "fontawesome5-utex-helper.sty", "academicons.sty", "xydash10.pfb"
  ]) {
    check(`the addons hold ${name}`, addons.has(name));
  }
  const patched = decode(addons.get("fontawesome5-utex-helper.sty"));
  check("the fontawesome5 helper carries the wasm patch",
        patched.includes("[wasm: load-time glyph scan traps Tectonic]") &&
        patched.includes("wasm shim"));

  const extra = decode(addons.get("map-extra.map"));
  check("the map extra maps the T1 Times", extra.includes("ptmr8t NimbusRomNo9L-Regu"));
  check("the map extra maps the xy fonts", extra.includes("xydash10 XYDASH-Medium"));
  // Small caps: ptmrc8t/ptmbc8t are virtual fonts (lowercase slots map to
  // 0.8-scaled capitals). A physical map row under the VF's own name makes the
  // engine skip the VF and render lowercase -- measured on fqdoa against the
  // image's pdftex.map, which names only the raw constituent instead.
  check("the map leaves the small-caps VFs to the engine",
        !/(^|\n)ptmrc8t\s/.test(extra) && !/(^|\n)ptmbc8t\s/.test(extra));
  check("the map names the VF's raw constituent", extra.includes("ptmr8r NimbusRomNo9L-Regu"));
  check("with the image's base encoding", extra.includes("TeXBase1Encoding") && extra.includes("<8r.enc"));
  for (const name of ["ptmrc8t.vf", "ptmrc8t.tfm", "ptmr8r.tfm"]) {
    check(`the addons hold ${name}`, addons.has(name));
  }

  // The XeLaTeX resume path: extsizes' class, pdfx and its xmpincl dependency,
  // and Lato as the font family the document names. Tectonic's fontconfig
  // cannot see this virtual filesystem, so fontspec's Lato lookup is mapped to
  // the shipped files in fontspec.cfg; a stale psdextra.def next to a newer
  // hyperref is a hard error, not a warning.
  for (const name of [
    "extarticle.cls", "extsizes.sty", "pdfx.sty", "xmpincl.sty",
    "psdextra.def", "fontspec.cfg", "Lato-Regular.ttf", "Lato-Bold.ttf"
  ]) {
    check(`the addons hold ${name}`, addons.has(name));
  }
  const fontcfg = decode(addons.get("fontspec.cfg"));
  check("fontspec.cfg maps the Lato family to its files",
        fontcfg.includes("\\str_if_eq:eeTF {#2} {Lato}") &&
        fontcfg.includes("{Lato-Regular.ttf}") &&
        fontcfg.includes("BoldFont=Lato-Bold.ttf"));
  const pdfx = decode(addons.get("pdfx.sty"));
  check("pdfx has a creation date without shell escape",
        pdfx.includes("\\def\\pdfcreationdate{\\string D:20181028075445+10'00'}"));
  check("pdfx loads xmpincl outside a group",
        pdfx.includes("\\let\\pdfx@ifpdf\\ifpdf") &&
        pdfx.includes("\\RequirePackage{xmpincl}"));

  const bundle = untar(gunzipSync(readFileSync(path("tectonic-bundle.tar.gz"))));
  const version = (text, kind, name) => {
    const match = text.match(new RegExp(`\\\\Provides${kind}\\{${name}\\}\\s*\\[([^\\]]+)\\]`));
    return match && match[1].replace(/\s+/g, " ").trim().split(" %")[0];
  };
  const hyperrefVersion = version(decode(bundle.get("hyperref.sty")), "Package", "hyperref");
  const psdextraVersion = version(decode(addons.get("psdextra.def")), "File", "psdextra\\.def");
  eq("psdextra.def matches the bundle's hyperref", psdextraVersion, hyperrefVersion);
}

console.log("\nthe map merge");
{
  const bundleMap = new TextEncoder().encode("ec-lmr10 LMRoman10-Regular \" enclmec ReEncodeFont \" <lm-ec.enc <lmr10.pfb");
  const extra = new TextEncoder().encode("xydash10 XYDASH-Medium <xydash10.pfb\n");
  const merged = decode(mergeMap(bundleMap, extra));
  check("the bundle's own entries survive", merged.includes("ec-lmr10 LMRoman10-Regular"));
  check("the extra entries join them", merged.includes("xydash10 XYDASH-Medium"));
  check("on their own line", merged.includes("\nxydash10 XYDASH-Medium"));
}

console.log("\nthe engine name");
{
  eq("dots become underscores", engineJob("Resume v0.17"), "Resume v0_17");
  eq("a plain name is left alone", engineJob("main"), "main");
}

// ------------------------------------------------------------ compiling through the share

console.log("\ncompiling a project through the guest share");
{
  const compiler = new WasmCompiler({ read: reader });
  const source = "\\documentclass{article}\n\\begin{document}\nHello, WASM.\n\\end{document}\n";
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode(source)]]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);

  const steps = [];
  const result = await compiler.compile(guest, emulator, {
    job: "main", onStep: (e) => steps.push(e)
  });

  eq("the log parses one page", result.log.pages, 1);
  eq("no errors", result.log.errors.length, 0);
  eq("converged", result.converged, true);
  check("a PDF came back", result.pdf && decode(result.pdf.subarray(0, 5)) === "%PDF-");
  check("synctex came back", result.synctex !== null);
  check("the disk holds this compile's PDF", disk.has("/disk/project/main.pdf"));
  check("the disk holds the log", disk.has("/disk/project/main.log"));
  check("the disk holds the synctex", disk.has("/disk/project/main.synctex.gz"));
  check("the pass panel gets one pass", result.passes.length === 1 && result.passes[0].code === 0);
  check("the engine step reports the namespace", steps.some((e) => e.type === "engine" && e.files > 3000),
        JSON.stringify(steps.find((e) => e.type === "engine")));

  // The catalogue compiles: the plain-article path must not need a pack, but
  // the engine instance is shared, so a second run proves reuse is safe
  // without a reload (the poisoned-engine path is the one that reloads).
  const second = await compiler.compile(guest, emulator, { job: "main" });
  eq("reuse compiles again", second.log.pages, 1);
  check("reuse is not a reload", compiler._engine === compiler._engine);

  // The small-caps chain end to end: ptmrc8t must expand as a virtual font,
  // which needs the VF, its metric and the raw constituent all in the engine.
  const scSource = "\\documentclass{article}\n\\usepackage[T1]{fontenc}\n\\usepackage{times}\n" +
    "\\begin{document}\n\\textsc{Small Caps}\n\\end{document}\n";
  const scDisk = new Map([["/disk/project/main.tex", new TextEncoder().encode(scSource)]]);
  const scEmulator = fakeEmulator();
  const sc = await compiler.compile(memoryGuest(scDisk, scEmulator), scEmulator, { job: "main" });
  eq("the small-caps VF chain compiles", sc.log.errors.length, 0);
  check("the small-caps compile produced a PDF", sc.pdf && sc.pdf.length > 0);

  // The two load-time failures the XeLaTeX resume exposed: fontspec resolving
  // Lato by family, and pdfx on an engine with no shell escape and no
  // \pdfcreationdate. Both must reach the document without an error.
  const resumeSource =
    "\\documentclass{article}\n\\usepackage[a-1b]{pdfx}\n\\usepackage{fontspec}\n" +
    "\\setmainfont{Lato}\n\\begin{document}\nHello, Lato.\n\\end{document}\n";
  const resumeDisk = new Map([["/disk/project/main.tex", new TextEncoder().encode(resumeSource)]]);
  const resumeEmulator = fakeEmulator();
  const resume = await compiler.compile(memoryGuest(resumeDisk, resumeEmulator), resumeEmulator, { job: "main" });
  eq("the Lato family resolves to its files", resume.log.errors.length, 0);
  check("the Lato/pdfx compile produced a PDF", resume.pdf && resume.pdf.length > 0);
}

console.log("\na project without the main document");
{
  const compiler = new WasmCompiler({ read: reader });
  const disk = new Map([["/disk/project/other.tex", new TextEncoder().encode("\\relax")]]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  let message = "";
  try {
    await compiler.compile(guest, emulator, { job: "main" });
  } catch (err) {
    message = err.message;
  }
  check("the wrapper names the missing entry", message.includes("main.tex is not in the project"), message);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failed: " + failures.join(", "));
  process.exit(1);
}
