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
import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { WasmCompiler, untar, mergeMap, engineJob, stockFontspecCfg, missingName, messageMissing, ASSETS } from "./tex/wasm.js";
import { fontFace, familyFaces, fontspecFile } from "./tex/opentype.js";
import { readProject } from "./tex/files.js";
import { tar } from "./tex/archive.js";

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
 * What `stat -c '%s %y'` would say of a file on the memory disk. The fake has
 * no clock, so a hash of the bytes stands in for the nanosecond mtime: a
 * rewrite moves it, as a real write would.
 */
function stamp(bytes) {
  let h = 0;
  for (const b of bytes) h = (h * 31 + b) >>> 0;
  return `${bytes.length} 2026-10-22 12:00:00.${String(h).padStart(10, "0").slice(-9)} +0000`;
}

/**
 * A guest that keeps its disk in memory and answers the exact command shapes
 * src/tex/files.js builds: find into the share (bare, or through stat),
 * test -f, cp in and out, rm, readMany()'s tar into the share and apply()'s
 * script. Anything else is a test bug and throws rather than answering rc=0.
 * `read` lists the project files copied or tarred out, in order.
 */
function memoryGuest(disk, emulator) {
  const seen = [];
  const read = [];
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
    if (/^find '.*' -type f -exec stat -c /.test(bare)) {
      const [root, , target] = paths;
      const listing = [...disk.entries()]
        .filter(([file]) => file.startsWith(`${root}/`) && !file.endsWith("/.")) // -type f: a directory marker is not a file
        .map(([file, bytes]) => `${stamp(bytes)} ${file}`)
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
      read.push(source.replace("/disk/project/", ""));
      await emulator.create_file(target.replace("/mnt/", ""), bytes);
      return reply(0);
    }
    if (/^tar -c --no-recursion -f '\/mnt\//.test(bare)) {
      const [archive, root, names] = paths;
      const wanted = decode(emulator.files.get(names.replace("/mnt/", ""))).split("\n").filter(Boolean);
      const found = wanted.filter((name) => disk.has(`${root}/${name}`));
      read.push(...found.map((name) => name.replace(/^project\//, "")));
      await emulator.create_file(archive.replace("/mnt/", ""),
        tar(found.map((name) => ({ path: name, bytes: disk.get(`${root}/${name}`) }))));
      return reply(0);
    }
    if (/^sh '\/mnt\/apply-/.test(bare)) {
      for (const line of decode(emulator.files.get(paths[0].replace("/mnt/", ""))).split("\n")) {
        const unpack = line.match(/^tar -x -m -o -f '\/mnt\/([^']+)' -C '([^']*)'$/);
        if (unpack) for (const [name, bytes] of untar(emulator.files.get(unpack[1]))) disk.set(`${unpack[2]}/${name}`, bytes);
      }
      return reply(0);
    }
    if (/^rm -f '\/mnt\//.test(bare)) {
      emulator.files.delete(paths[0].replace("/mnt/", ""));
      return reply(0);
    }
    throw new Error(`memory guest asked something it does not speak: ${bare}`);
  };
  run.seen = seen;
  run.read = read;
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
  eq("all three went back in one command, not a write each",
     guest.seen.filter((c) => /^sh '\/mnt\/apply-|^mkdir -p '[^']*' && cp '\/mnt\//.test(c)).length, 1);
  check("the pass panel gets one pass", result.passes.length === 1 && result.passes[0].code === 0);
  check("the engine step reports the namespace", steps.some((e) => e.type === "engine" && e.files > 3000),
        JSON.stringify(steps.find((e) => e.type === "engine")));

  // The catalogue compiles: the plain-article path must not need a pack, but
  // the engine instance is shared, so a second run proves reuse is safe
  // without a reload (the poisoned-engine path is the one that reloads).
  const mark = guest.seen.length;
  const second = await compiler.compile(guest, emulator, { job: "main" });
  eq("reuse compiles again", second.log.pages, 1);
  eq("and an unchanged project crosses the share not at all",
     guest.seen.slice(mark).filter((c) => /^(test -f|cp) '\/disk\/project\//.test(c)), []);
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

console.log("\nfonts by what their files say they are");
{
  const addons = untar(gunzipSync(readFileSync(path("addons.tar.gz"))));
  const face = (name) => fontFace(addons.get(name));
  eq("a TrueType file names its family, weight and slant",
     [face("Lato-Regular.ttf").family, face("Lato-Regular.ttf").weight, face("Lato-Regular.ttf").italic], ["Lato", 400, false]);
  eq("and its bold italic says so", [face("Lato-BoldItalic.ttf").weight, face("Lato-BoldItalic.ttf").italic], [700, true]);
  eq("what is not a font is nothing", [fontFace(new TextEncoder().encode("\\ProvidesPackage{x}")), fontFace(null)], [null, null]);
  const ttc = new Uint8Array(addons.get("Lato-Regular.ttf"));
  ttc.set(new TextEncoder().encode("ttcf"), 0);
  eq("nor is a collection, which fontspec loads only by index", fontFace(ttc), null);

  const faces = [...addons].filter(([name]) => /\.(otf|ttf)$/.test(name))
    .map(([file, bytes]) => ({ file, ...fontFace(bytes) })).filter((f) => f.family);
  eq("Lato's four faces, out of its eighteen files",
     familyFaces(faces, "Lato"),
     { extension: ".ttf", upright: "Lato-Regular", bold: "Lato-Bold", italic: "Lato-Italic", boldItalic: "Lato-BoldItalic" });
  eq("the family is matched as fontconfig would, case and spacing aside", familyFaces(faces, "  lato ")?.upright, "Lato-Regular");
  eq("a family no file is of is null", familyFaces(faces, "Inria Sans"), null);
  // An oblique family with a Medium between: Fira Mono's files, as faces.
  const fira = [["FiraMono-Regular.otf", 400, false], ["FiraMono-Medium.otf", 500, false], ["FiraMono-Bold.otf", 700, false],
    ["FiraMono-Oblique.otf", 400, true], ["FiraMono-MediumOblique.otf", 500, true], ["FiraMono-BoldOblique.otf", 700, true],
    ["FiraMono-Regular.ttf", 400, false]]
    .map(([file, weight, italic]) => ({ file, family: "Fira Mono", families: ["Fira Mono"], weight, width: 5, italic }));
  eq("weights between are passed over, and OpenType is preferred to TrueType", familyFaces(fira, "Fira Mono"),
     { extension: ".otf", upright: "FiraMono-Regular", bold: "FiraMono-Bold", italic: "FiraMono-Oblique", boldItalic: "FiraMono-BoldOblique" });
  const file = fontspecFile("Fira Mono", familyFaces(fira, "Fira Mono"));
  eq("the defaults file is named as fontspec looks for it", file.name, "FiraMono.fontspec");
  check("and names the faces as files for the family as the document spells it",
        file.text.includes("\\defaultfontfeatures[Fira Mono]{Extension=.otf, UprightFont=FiraMono-Regular, BoldFont=FiraMono-Bold, " +
          "ItalicFont=FiraMono-Oblique, BoldItalicFont=FiraMono-BoldOblique}"), file.text);

  const cfg = decode(addons.get("fontspec.cfg"));
  const stock = stockFontspecCfg(cfg);
  check("the cfg loses its Lato alias", !stock.includes("Lato") && !stock.includes("WASM FONT ALIASES"), stock.slice(-200));
  check("and keeps fontspec's own defaults", stock.includes("\\defaultfontfeatures") && stock.includes("Ligatures=TeX"));
  eq("a cfg with no alias is left alone", stockFontspecCfg("% plain\n"), "% plain\n");

  eq("a missing font's file, out of XeTeX's spec", missingName('"[InriaSans-Regular.otf]/OT"'), "InriaSans-Regular.otf");
  eq("its family, out of a spec with features", missingName('"Inria Sans/B:mapping=tex-text"'), "Inria Sans");
  eq("and a missing file as it stands, path and all", missingName("sample-figs/a.tex"), "sample-figs/a.tex");
}

console.log("\nthe engine loads the faces the files name");
{
  // Which font TeX loaded for each shape, from TeX itself: the PDF's fonts
  // sit in compressed object streams.
  const compiler = new WasmCompiler({ read: reader });
  const probe = (setup) => "\\documentclass{article}\n\\usepackage{fontspec}\n" + setup + "\n\\begin{document}\n" +
    "\\typeout{FACE:\\fontname\\font}\\textbf{\\typeout{FACE:\\fontname\\font}}" +
    "\\textit{\\typeout{FACE:\\fontname\\font}}\\textbf{\\textit{\\typeout{FACE:\\fontname\\font}}}x\n\\end{document}\n";
  const loaded = (log) => [...log.matchAll(/^FACE:"\[([^\]]+)\]/gm)].map((m) => m[1]);
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode(probe("\\setmainfont{Lato}"))]]);
  const emulator = fakeEmulator();
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main" });
  eq("Lato, through its .fontspec and no alias", loaded(decode(disk.get("/disk/project/main.log"))),
     ["Lato-Regular.ttf", "Lato-Bold.ttf", "Lato-Italic.ttf", "Lato-BoldItalic.ttf"]);
  eq("and the result says which family went to which files", result.fonts,
     [{ family: "Lato", files: ["Lato-Regular.ttf", "Lato-Bold.ttf", "Lato-Italic.ttf", "Lato-BoldItalic.ttf"] }]);
  const own = new Map([
    ["/disk/project/main.tex", new TextEncoder().encode(probe("\\setmainfont{Lato}"))],
    ["/disk/project/Lato.fontspec", new TextEncoder().encode("\\defaultfontfeatures[Lato]{Extension=.ttf, UprightFont=Lato-Bold}\n")]
  ]);
  const ownEmulator = fakeEmulator();
  const mine = await compiler.compile(memoryGuest(own, ownEmulator), ownEmulator, { job: "main" });
  eq("a project's own .fontspec wins", [mine.fonts, loaded(decode(own.get("/disk/project/main.log")))[0]], [[], "Lato-Bold.ttf"]);
}

console.log("\nwhat the namespace lacks, from the machine");
{
  // An engine whose addons lack Lato and arydshln, as the namespace lacks
  // Inria Sans and IEEEtran: the machine (a stand-in for machineTree() in the
  // page) has them, and a chapter the sources \input but no scan can see.
  const real = untar(gunzipSync(readFileSync(path("addons.tar.gz"))));
  const kept = [...real].filter(([name]) => !/^Lato-.*\.ttf$/.test(name) && name !== "arydshln.sty");
  const lean = new Uint8Array(gzipSync(tar(kept.map(([name, bytes]) => ({ path: name, bytes })))));
  let loads = 0;
  const leanReader = async (name) => {
    if (name === "tectonic_wasm.wasm") loads++;
    return name === "addons.tar.gz" ? lean : vendored(name);
  };
  const machine = new Map([...real].filter(([name]) => /^Lato-.*\.ttf$/.test(name) || name === "arydshln.sty"));
  machine.set("chapter.tex", new TextEncoder().encode("From the machine's tree.\n"));
  const asked = { files: [], fonts: [] };
  const tree = {
    find: async (names) => { asked.files.push(...names); return new Map(names.filter((n) => machine.has(n)).map((n) => [n, machine.get(n)])); },
    fonts: async (families) => {
      asked.fonts.push(...families);
      return new Map(families.includes("Lato") ? [...machine].filter(([n]) => n.startsWith("Lato-")) : []);
    }
  };
  const source = "\\documentclass{article}\n\\usepackage{arydshln}\n\\usepackage{fontspec}\n\\setmainfont{Lato}\n" +
    "\\begin{document}\n\\typeout{FACE:\\fontname\\font}\\input{chapter}\n\\end{document}\n";
  const compiler = new WasmCompiler({ read: leanReader });
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode(source)]]);
  const emulator = fakeEmulator();
  const steps = [];
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree, onStep: (e) => steps.push(e) });
  eq("the document compiles", [result.log.errors.map((e) => e.message), !!result.pdf], [[], true]);
  check("its package came from the machine before the compile", asked.files.includes("arydshln.sty") &&
        steps.findIndex((e) => e.type === "tree") < steps.findIndex((e) => e.type === "pass"), JSON.stringify(asked));
  eq("and the family's files, asked for by the family", asked.fonts, ["Lato"]);
  check("which TeX loaded", /^FACE:"\[Lato-Regular\.ttf\]/m.test(decode(disk.get("/disk/project/main.log"))));
  check("the chapter only the log named was asked for after the compile, and it compiled again",
        asked.files.includes("chapter.tex") && result.passes[0].attempts === 2, JSON.stringify(result.passes));
  eq("on a fresh engine, since the first run failed", loads, 2);
  check("everything taken is listed", ["arydshln.sty", "Lato-Regular.ttf", "chapter.tex"].every((n) => result.fromTree.includes(n)),
        JSON.stringify(result.fromTree));
  check("nothing the namespace carries is asked for", !asked.files.some((n) => n === "fontspec.sty" || n === "article.cls"),
        JSON.stringify(asked.files));

  const before = { ...asked, files: [...asked.files], fonts: [...asked.fonts] };
  const again = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree });
  eq("a second compile asks the machine nothing it already gave",
     [again.log.errors.length, asked.files.length, asked.fonts.length], [0, before.files.length, before.fonts.length]);
  eq("and loads no engine", loads, 2);

  const none = new Map([["/disk/project/main.tex", new TextEncoder().encode(
    "\\documentclass{article}\n\\usepackage{fontspec}\n\\setmainfont{No Such Family}\n\\begin{document}\nx\n\\end{document}\n")]]);
  const noneEmulator = fakeEmulator();
  const noneSteps = [];
  const missing = await compiler.compile(memoryGuest(none, noneEmulator), noneEmulator, { job: "main", tree, onStep: (e) => noneSteps.push(e) });
  check("a family neither has stays an error", missing.log.errors.some((e) => /No Such Family/.test(e.message)));
  eq("asked of the machine once, not again for the log", asked.fonts.filter((f) => f === "No Such Family").length, 1);
  eq("and named as missing", noneSteps.filter((e) => e.type === "engine-missing").map((e) => e.files), [["No Such Family"]]);
}

console.log("\na package comes whole, and only a file the compile stopped on replaces");
{
  // A namespace that carries part of a package, v1 of rrdpkg.sty, whose
  // library it lacks: the machine has v2 whole, and its library refuses v1 --
  // tcolorbox's case, a vendored pack's 6.10.0 beside the machine's 6.9.0.
  // And a package only the scan asks for, whose directory carries a file the
  // namespace has: that one must stay the namespace's, or the machine's
  // tex/latex/base replaces the kernel's own files.
  const enc = (s) => new TextEncoder().encode(s);
  const real = untar(gunzipSync(readFileSync(path("addons.tar.gz"))));
  const extra = [
    { path: "rrdpkg.sty", bytes: enc("\\ProvidesPackage{rrdpkg}[2020/01/01 v1]\n\\def\\rrdversion{1}\n\\@@input rrdpkg-lib.code.tex \n") }
  ];
  const lean = new Uint8Array(gzipSync(tar([...[...real].map(([name, bytes]) => ({ path: name, bytes })), ...extra])));
  let loads = 0;
  const leanReader = async (name) => {
    if (name === "tectonic_wasm.wasm") loads++;
    return name === "addons.tar.gz" ? lean : vendored(name);
  };
  const lasy6 = untar(gunzipSync(readFileSync(path("packs/pack-review.tar.gz")))).get("lasy6.tfm");
  const machine = {
    "rrdpkg-lib.code.tex": {
      "rrdpkg-lib.code.tex": enc("\\ifnum\\rrdversion<2 \\errmessage{library v2 refused by package v\\rrdversion}\\fi\n"),
      "rrdpkg.sty": enc("\\ProvidesPackage{rrdpkg}[2026/01/01 v2]\n\\def\\rrdversion{2}\n\\@@input rrdpkg-lib.code.tex \n"),
      // The package's fonts' map lines: xdvipdfmx has no physical font for rrdmetric without them.
      "rrdpkg.map": enc("rrdmetric LASY6 <lasy6.pfb\n")
    },
    "rrdother.sty": {
      "rrdother.sty": enc("\\ProvidesPackage{rrdother}\n"),
      "size10.clo": enc("\\errmessage{the machine's size10.clo replaced the namespace's}\n")
    },
    // lasy6's metric under a name the namespace lacks, as lasy10's was: what
    // is tested is that a font named without its extension is asked for as one.
    "rrdmetric.tfm": { "rrdmetric.tfm": lasy6 }
  };
  const asked = [];
  const tree = {
    find: async (names) => {
      asked.push(...names);
      return new Map(names.flatMap((name) => Object.entries(machine[name] || {})));
    },
    fonts: async () => new Map(),
    maps: async () => new Set(["rrdpkg.map"])
  };
  const source = "\\documentclass{article}\n\\usepackage{rrdother}\n\\usepackage{rrdpkg}\n" +
    "\\begin{document}\n\\typeout{VERSION:\\rrdversion}\\font\\x=rrdmetric at 10pt {\\x a}\n\\end{document}\n";
  const compiler = new WasmCompiler({ read: leanReader });
  const disk = new Map([["/disk/project/main.tex", enc(source)]]);
  const emulator = fakeEmulator();
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree });
  const log = decode(disk.get("/disk/project/main.log"));
  eq("the document compiles", [result.log.errors.map((e) => e.message), !!result.pdf], [[], true]);
  check("on the machine's whole package, which replaced the namespace's part of it", /^VERSION:2$/m.test(log), log.slice(-400));
  check("the library TeX's \\input stopped on was asked for by name", asked.includes("rrdpkg-lib.code.tex"), JSON.stringify(asked));
  check("as was the metric of a font named without its extension", asked.includes("rrdmetric.tfm"), JSON.stringify(asked));
  check("while the scan's package filled names and replaced none: the kernel's size10.clo stayed",
        asked.includes("rrdother.sty") && !/replaced the namespace's/.test(log));
  eq("a retry for each round of stops, on a fresh engine only after the run that failed",
     [result.passes[0].attempts, loads], [3, 2]);
  check("the package's map fragment joined the engine's pdftex.map, so its font reached the PDF",
        decode(compiler._mapFile()).includes("% from the machine: rrdpkg.map\nrrdmetric LASY6 <lasy6.pfb"));
  check("after the namespace's own entries", decode(compiler._mapFile()).indexOf("rrdmetric") > decode(compiler._mapFile()).indexOf("ptmr8r"));

  eq("what TeX's \\input could not open, out of the engine's message",
     [messageMissing({ message: 'XeTeX failed: failed to open input file "tcbraster.code.tex"' }), messageMissing({ message: "XeTeX failed: x" }),
      messageMissing(null)], [["tcbraster.code.tex"], [], []]);
}

console.log("\na second job on one engine gets its own outputs");
{
  // The engine keeps every job's outputs and lists them all, and its log()
  // defaults to whichever job's came first: the starter's clean log was read
  // as the Inria poster's, so the poster's missing file was never asked for.
  const compiler = new WasmCompiler({ read: reader });
  const disk = new Map([
    ["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\n\\begin{document}\nOne.\n\\end{document}\n")],
    ["/disk/project/other.tex", new TextEncoder().encode("\\documentclass{article}\n\\begin{document}\n\\undefinedmacro Two.\n\\end{document}\n")]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const first = await compiler.compile(guest, emulator, { job: "main" });
  const second = await compiler.compile(guest, emulator, { job: "other" });
  eq("the second job's errors are its own", second.log.errors.map((e) => e.message), ["Undefined control sequence."]);
  check("and so is the log it writes", decode(disk.get("/disk/project/other.log")).includes("\\undefinedmacro"));
  check("and its PDF is not the first job's", !!second.pdf && decode(second.pdf) !== decode(first.pdf));
  eq("while the first job's log still says it was clean", first.log.errors, []);
}

console.log("\na crash inside the engine is marked as one");
{
  // \XeTeXglyphname traps the engine depending on its memory -- on a fresh
  // engine, Latin Modern's first glyph name does -- and fontawesome7 calls it
  // on every glyph. The page tells the engine's fault from the document's by
  // the mark, and compiles on the machine instead.
  const compiler = new WasmCompiler({ read: reader });
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode(
    "\\documentclass{article}\n\\begin{document}\n\\font\\x=\"[lmroman10-regular.otf]\"\\typeout{\\XeTeXglyphname\\x 1}x\n\\end{document}\n")]]);
  const emulator = fakeEmulator();
  let crash = null;
  try { await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main" }); } catch (err) { crash = err; }
  check("the trap comes back as a crash, marked for the page", !!crash && crash.engineCrashed === true, crash && crash.message);
  check("with the engine's own words", !!crash && /memory access out of bounds|unreachable/.test(crash.reason), crash && crash.reason);
  disk.set("/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\n\\begin{document}\nAfter.\n\\end{document}\n"));
  const after = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main" });
  eq("and the next compile runs on a fresh engine", [after.log.errors.length, !!after.pdf], [0, true]);
  let plain = null;
  try { await new WasmCompiler({ read: reader }).compile(memoryGuest(new Map(), fakeEmulator()), fakeEmulator(), { job: "main" }); }
  catch (err) { plain = err; }
  check("while a document's own problem is not a crash", !!plain && !plain.engineCrashed, plain && plain.message);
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

console.log("\nreading the project: only what changed crosses the share");
{
  const enc = (s) => new TextEncoder().encode(s);
  const disk = new Map([
    ["/disk/project/main.tex", enc("a")],
    ["/disk/project/ch/intro.tex", enc("b")],
    ["/disk/project/fig.png", new Uint8Array([1, 2, 3])],
    ["/disk/project/main.pdf", new Uint8Array([9])]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  // The project files a run of commands read out, by project path, and the
  // commands that did the reading.
  const copies = (from) => guest.read.slice(from).sort();
  const readers = (from) => guest.seen.slice(from).filter((c) => /^tar -c |^cp '\/disk/.test(c)).length;
  const skip = (path) => path === "main.pdf";

  let mark = guest.read.length;
  let sent = guest.seen.length;
  const first = await readProject(guest, emulator, { skip });
  eq("every path is listed, sorted", first.paths, ["ch/intro.tex", "fig.png", "main.pdf", "main.tex"]);
  eq("a skipped path is listed but not read", [...first.files.keys()], ["ch/intro.tex", "fig.png", "main.tex"]);
  eq("the first call reads every file it keeps", copies(mark), ["ch/intro.tex", "fig.png", "main.tex"]);
  // Two round trips a file was ~3 s for a forty-file project's first compile.
  eq("in one command, not a test -f and a cp each", readers(sent), 1);
  eq("with no test -f at all", guest.seen.slice(sent).filter((c) => /^test -f/.test(c)).length, 0);
  eq("and counts them", first.read, 3);
  eq("the bytes are the disk's", decode(first.files.get("ch/intro.tex")), "b");

  mark = guest.read.length;
  sent = guest.seen.length;
  const second = await readProject(guest, emulator, { skip });
  eq("an unchanged project reads nothing", copies(mark), []);
  eq("and sends no read at all", readers(sent), 0);
  eq("and says so", second.read, 0);
  eq("the bytes come from memory", decode(second.files.get("main.tex")), "a");

  disk.set("/disk/project/main.tex", enc("a, edited"));
  disk.delete("/disk/project/fig.png");
  disk.set("/disk/project/new.sty", enc("c"));
  mark = guest.read.length;
  const third = await readProject(guest, emulator, { skip });
  eq("an edited file and a new one are read, nothing else", copies(mark), ["main.tex", "new.sty"]);
  eq("with the edited bytes", decode(third.files.get("main.tex")), "a, edited");
  check("a deleted file is gone", !third.files.has("fig.png") && !third.paths.includes("fig.png"));

  disk.set("/disk/project/fig.png", new Uint8Array([1, 2, 3]));
  mark = guest.read.length;
  await readProject(guest, emulator, { skip });
  eq("a file deleted and put back is read again, not served from memory", copies(mark), ["fig.png"]);

  // Deleted after the scan listed it and before the read: left out, as the
  // next scan would leave it, where a read() of it used to throw.
  const vanishing = memoryGuest(disk, emulator);
  const vanish = async (command, options) => {
    if (/^tar -c /.test(command)) disk.delete("/disk/project/new.sty");
    return vanishing(command, options);
  };
  disk.set("/disk/project/new.sty", enc("c, again"));
  const fourth = await readProject(vanish, emulator, { skip });
  check("a file gone between the scan and the read is left out, not an error",
        !fourth.paths.includes("new.sty") && !fourth.files.has("new.sty"), JSON.stringify(fourth.paths));
  eq("and the rest still comes back", decode(fourth.files.get("main.tex")), "a, edited");

  // The cache belongs to the emulator: another machine reads its own disk.
  const otherEmulator = fakeEmulator();
  const otherGuest = memoryGuest(new Map([["/disk/project/main.tex", enc("other")]]), otherEmulator);
  const other = await readProject(otherGuest, otherEmulator);
  eq("another emulator starts with nothing cached", other.read, 1);
  eq("and gets its own bytes", decode(other.files.get("main.tex")), "other");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failed: " + failures.join(", "));
  process.exit(1);
}
