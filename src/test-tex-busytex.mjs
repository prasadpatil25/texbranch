// Tests for the BusyTeX pdfLaTeX lane.
//
// The assets themselves are a 500 MB download and are gitignored, so this
// suite tests the rules around them: which compiler names map to which
// BusyTeX driver, which files are project inputs rather than this job's own
// outputs, where the packs, the two LPPL extras and the optional font pack are
// served from, and the worker message the app would send. A fake Worker
// exercises the init path without a browser or the packs; the real engine path
// is covered by `node tools/smoke-tex.mjs --busytex` and `--resume`.
//
// Run with: node src/test-tex-busytex.mjs

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import {
  driverFor, packUrls, workerUrl, isTextPath, isJobOutput,
  BusytexCompiler, ASSETS, texNeeds, packListUrl
} from "./tex/busytex.js";
import { tar, untar } from "./tex/archive.js";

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

const base = new URL("https://example.test/busytex/");
const packs = packUrls(base);

eq("pdfLaTeX selects BusyTeX's pdftex+bibtex8 driver", driverFor("pdflatex"), "pdftex_bibtex8");
eq("XeLaTeX is BusyTeX's XeTeX", driverFor("xelatex"), "xetex_bibtex8_dvipdfmx");
eq("and LuaLaTeX is not a driver of this lane yet", driverFor("lualatex"), null);
eq("LuaLaTeX is not exposed here", driverFor("lualatex"), null);
eq("one pack, texlive-extra, is preloaded and catalogued", packs.map((url) => url.split("/").pop()), ["texlive-extra.js"]);
check("the pack URLs are absolute .js files", packs.every((url) => url.startsWith("https://example.test/busytex/") && url.endsWith(".js")));
check("the worker lives beside the packs", workerUrl(base) === "https://example.test/busytex/busytex_worker.js");
check("the served assets end where profile/README say", ASSETS.href.endsWith("/spikes/tex/image/busytex/"));

eq("source files travel as text", isTextPath("main.tex"), true);
eq("font encodings travel as text", isTextPath("lato.enc"), true);
eq("a figure travels as bytes", isTextPath("images/jvt.jpg"), false);
eq("this job's aux is not an input", isJobOutput("main.aux", "main"), true);
eq("another document's aux is an input", isJobOutput("chapter.aux", "main"), false);
eq("the bibliography is an input", isJobOutput("main.bib", "main"), false);

console.log("\nwhat a source asks TeX to load (texNeeds)");
eq("a package is its .sty, or a .cls of the name", texNeeds("\\usepackage{algorithm}"), [["algorithm.sty", "algorithm.cls"]]);
eq("a class the same way, whatever its options", texNeeds("\\documentclass[journal,10pt]{IEEEtran}"), [["IEEEtran.sty", "IEEEtran.cls"]]);
eq("a list of packages is each of them", texNeeds("\\usepackage{url,cite}").map((choices) => choices[0]), ["url.sty", "cite.sty"]);
eq("a bibliography style is its .bst", texNeeds("\\bibliographystyle{IEEEtran}"), [["IEEEtran.bst"]]);
eq("a bibliography is each database, named with or without .bib",
   texNeeds("\\bibliography{IEEEabrv, refs.bib}"), [["IEEEabrv.bib"], ["refs.bib"]]);
eq("a \\LoadClass is a .cls", texNeeds("\\LoadClassWithOptions{article}"), [["article.cls"]]);
eq("a biblatex style is its .bbx and .cbx, beside biblatex itself",
   texNeeds("\\usepackage[backend=biber,style=apa]{biblatex}"),
   [["biblatex.sty", "biblatex.cls"], ["apa.bbx"], ["apa.cbx"]]);
eq("a babel language is its .ldf, beside babel itself",
   texNeeds("\\usepackage[spanish,es-tabla]{babel}"),
   [["babel.sty", "babel.cls"], ["spanish.ldf"]]);
eq("a TikZ library is its code file", texNeeds("\\usetikzlibrary{quantikz2}"),
   [["tikzlibraryquantikz2.code.tex", "pgflibraryquantikz2.code.tex", "tikzlibraryquantikz2.tex"]]);
eq("a list of TikZ libraries is each of them",
   texNeeds("\\usetikzlibrary{backgrounds, fit}").map((choices) => choices[0]),
   ["tikzlibrarybackgrounds.code.tex", "tikzlibraryfit.code.tex"]);
eq("a comment asks for nothing", texNeeds("% \\usepackage{old}\n"), []);
eq("nor a load the source makes only when a file exists",
   texNeeds("\\IfFileExists{simpleiconsglyphs-pdftex.tex}{\\RequirePackage{simpleicons}}{}"), []);
eq("nor one in a macro's body, which runs only with the macro", texNeeds("\\def\\enforce{\\RequirePackage{newtxmath}}"), []);
eq("an \\InputIfFileExists line is not taken for one", texNeeds("\\InputIfFileExists{xref-s.tex}{}{}\\usepackage{tikz}"),
   [["tikz.sty", "tikz.cls"]]);
check("a pack's file list is the release's, beside it", packListUrl("texlive-extra.js", base) === "https://example.test/busytex/texlive-extra.txt");

// PACKS loads texlive-extra alone because the other two tiers add no path
// it lacks. The release is pinned by SHA-256 in spikes/tex/busytex.mjs, so
// this holds for the unpacked copy; it is checked whenever one is present,
// and a new release that broke it would fail here before a compile did.
{
  const unpacked = fileURLToPath(ASSETS);
  const listing = (tier) => join(unpacked, `texlive-${tier}.txt`);
  if (["basic", "recommended", "extra"].every((tier) => existsSync(listing(tier)))) {
    const paths = (tier) => new Set(readFileSync(listing(tier), "utf8").split(/\r?\n/).filter(Boolean)
      .map((line) => line.slice(`build/texlive-${tier}`.length)));
    const extra = paths("extra");
    for (const tier of ["basic", "recommended"]) {
      const missing = [...paths(tier)].filter((path) => !extra.has(path));
      eq(`every texlive-${tier} path is also in texlive-extra`, missing.slice(0, 5), []);
    }
  } else {
    console.log("  SKIP  pack containment: the BusyTeX release is not unpacked (node spikes/tex/busytex.mjs)");
  }
}

/**
 * A Worker that answers the init and compile messages without the engine.
 * `respond`, when set, answers a compile request in place of the clean
 * one-page run: the tests that need a log naming a missing file set it.
 */
class FakeWorker {
  static last = null;
  static respond = null;
  constructor(url) {
    FakeWorker.last = this;
    this.url = url;
    this.posted = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
  }
  postMessage(message) {
    this.posted.push(message);
    if (message.busytex_wasm) {
      queueMicrotask(() => this.onmessage?.({ data: { initialized: { pdftex: "test" } } }));
      return;
    }
    const data = FakeWorker.respond ? FakeWorker.respond(message) : {
      pdf: new Uint8Array([37, 80, 68, 70]),
      synctex: new Uint8Array([1, 2, 3]),
      log: "Output written on main.pdf (1 page, 4 bytes).",
      exit_code: 0,
      logs: []
    };
    queueMicrotask(() => this.onmessage?.({ data }));
  }
  terminate() { this.terminated = true; }
}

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
 * The command shapes src/tex/files.js builds, over an in-memory disk. `read`
 * lists the project files tarred out (readMany()), in order.
 */
function memoryGuest(disk, emulator) {
  const quoted = (command) => [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const seen = [];
  const read = [];
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);
    const paths = quoted(bare);
    const reply = (code) => `${bare}\nrc=${code}`;
    if (/^find '.*' -type f > '\/mnt\//.test(bare)) {
      const [root, target] = paths;
      const listing = [...disk.keys()].filter((file) => file.startsWith(`${root}/`)).sort().join("\n");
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
      await emulator.create_file(target.replace("/mnt/", ""), bytes);
      return reply(0);
    }
    // files.readMany(): the named files the disk has, tarred into the share.
    if (/^tar -c --no-recursion -f '\/mnt\//.test(bare)) {
      const [archive, root, names] = paths;
      const wanted = new TextDecoder().decode(emulator.files.get(names.replace("/mnt/", ""))).split("\n").filter(Boolean);
      const found = wanted.filter((name) => disk.has(`${root}/${name}`));
      read.push(...found.map((name) => name.replace(/^project\//, "")));
      await emulator.create_file(archive.replace("/mnt/", ""),
        tar(found.map((name) => ({ path: name, bytes: disk.get(`${root}/${name}`) }))));
      return reply(0);
    }
    // files.apply(): its script's unpack, onto the disk.
    if (/^sh '\/mnt\/apply-/.test(bare)) {
      for (const line of new TextDecoder().decode(emulator.files.get(paths[0].replace("/mnt/", ""))).split("\n")) {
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

const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base });
eq("a new compiler has started no load", compiler.started, false);
const loading = compiler.load();
eq("a load counts as started at once, so the page does not start a second", compiler.started, true);
const worker = await loading;
check("and a second load() is the same load", compiler.load() === loading);
const init = FakeWorker.last.posted[0];
check("the worker is created beside the packs", FakeWorker.last.url === "https://example.test/busytex/busytex_worker.js");
eq("the init preloads the one pack", init.preload_data_packages_js, packs);
eq("the catalogue is the same pack", init.data_packages_js, packs);
eq("no texmf layer is mounted", init.texmf_local, []);
check("the engine and wasm are named", init.busytex_js.endsWith("/busytex.js") && init.busytex_wasm.endsWith("/busytex.wasm"));
check("the worker resolves after initialized", worker === FakeWorker.last);
compiler.stop();
check("stop terminates the worker", FakeWorker.last.terminated === true);
check("and a stopped compiler has started nothing", compiler.started === false);

const unsupported = new BusytexCompiler({ WorkerImpl: null });
let refused = "";
try {
  await unsupported.compile(null, null, { job: "main", compiler: "lualatex" });
} catch (err) {
  refused = err.message;
}
check("an unsupported compiler is refused before loading anything", /BusyTeX does not run "lualatex"/.test(refused), refused);

console.log("\ncompiling through the guest share");
{
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/main.tex", encoder.encode("\\documentclass{article}\n\\begin{document}Hi\\end{document}\n")],
    ["/disk/project/fig.png", new Uint8Array([137, 80, 78, 71])],
    ["/disk/project/main.pdf", new Uint8Array([1, 2, 3])]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  };
  const compiler = new BusytexCompiler({
    WorkerImpl: FakeWorker, assets: base, fetchImpl
  });
  const steps = [];
  const result = await compiler.compile(guest, emulator, {
    job: "main", compiler: "pdflatex", onStep: (step) => steps.push(step)
  });
  const request = FakeWorker.last.posted[1];
  const names = request.files.map((file) => file.path).sort();
  eq("the compile names the main file", request.main_tex_path, "main.tex");
  eq("a project .bib alone does not force bibtex", request.bibtex, null);
  eq("biber stays off", request.biber, false);
  eq("the catalog travels with the compile", request.data_packages_js, packs);
  eq("the driver is pdftex+bibtex8", request.driver, "pdftex_bibtex8");
  eq("this job's PDF is not an input", names, ["fig.png", "main.tex"]);
  check("source travels as text and the figure as bytes",
    typeof request.files.find((file) => file.path === "main.tex").contents === "string" &&
    request.files.find((file) => file.path === "fig.png").contents instanceof Uint8Array);
  eq("nothing is fetched beside the packs without a tree: no pack list, no font pack", fetched, []);
  check("the result is the WASM pdfLaTeX lane",
    result.backend === "busytex" && result.compiler === "wasm" && result.engine === "pdflatex");
  eq("the log parses one page with no errors", [result.log.pages, result.log.errors.length], [1, 0]);
  eq("the pass panel gets one row", result.passes.length, 1);
  check("the PDF and log are written back",
    disk.get("/disk/project/main.pdf")?.length === 4 && disk.has("/disk/project/main.log"));
  eq("in one command, not a write each",
     guest.seen.filter((c) => /^sh '\/mnt\/apply-|^mkdir -p '[^']*' && cp '\/mnt\//.test(c)).length, 1);
  eq("the inputs came out in one command too", guest.seen.filter((c) => /^tar -c |^cp '\/disk/.test(c)).length, 1);
  check("the engine and pass were reported, and no extras without a font pack",
    ["engine", "pass"].every((type) => steps.some((step) => step.type === type)) && !steps.some((step) => step.type === "extras"));

  // A second compile with only the source edited: the figure comes from
  // memory, the edit crosses the share, and the engine still gets both.
  disk.set("/disk/project/main.tex", encoder.encode("\\documentclass{article}\n\\begin{document}Hi again\\end{document}\n"));
  const mark = guest.read.length;
  await compiler.compile(guest, emulator, { job: "main", compiler: "pdflatex" });
  eq("the second compile reads only the edited source", guest.read.slice(mark), ["main.tex"]);
  const again = FakeWorker.last.posted.at(-1);
  eq("and the engine still gets every input", again.files.map((file) => file.path).sort(),
    ["fig.png", "main.tex"]);
  check("with the edit in it", again.files.find((file) => file.path === "main.tex").contents.includes("Hi again"));
  compiler.stop();
  check("stop terminates the compile worker", FakeWorker.last.terminated === true);
}

// ------------------------------------------- what the packs lack, from the tree

/**
 * The machine's TeX tree, as `compile({ tree })` sees it: `files` is what
 * kpsewhich finds there, name -> source; `asks` records every lookup.
 */
function fakeTree(files) {
  const asks = [];
  return {
    asks,
    find: async (names) => {
      asks.push([...names].sort());
      return new Map(names.filter((name) => name in files).map((name) => [name, new TextEncoder().encode(files[name])]));
    }
  };
}

/** A fetch that serves a pack list (`texlive-extra.txt`) and 404s the rest. */
function packFetch(list) {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (list !== null && url.endsWith("/texlive-extra.txt")) return { ok: true, text: async () => list };
    return { ok: false, status: 404 };
  };
  fetchImpl.fetched = fetched;
  return fetchImpl;
}

const listed = (...names) => names.map((name) => `build/texlive-extra/texmf-dist/tex/latex/x/${name}`).join("\n") + "\n";
const filesOf = (message) => new Map(message.files.map((file) => [file.path, file.contents]));

console.log("\nwhat the packs lack comes from the machine's TeX tree");
{
  // texs/rrd's shape: a class, two algorithm styles and a bibliography style
  // the packs lack, one package they carry, and a database of its own.
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass[journal]{IEEEtran}\n\\usepackage{amsmath}\n\\usepackage{algorithm}\n\\usepackage{algpseudocode}\n" +
      "\\begin{document}x\\bibliographystyle{IEEEtran}\\bibliography{refs}\\end{document}\n")],
    ["/disk/project/refs.bib", encoder.encode("@misc{a, title={A}}\n")]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const tree = fakeTree({
    "IEEEtran.cls": "\\ProvidesClass{IEEEtran}\n",
    "IEEEtran.bst": "ENTRY { address } {} { label }\n",
    "algorithm.sty": "\\RequirePackage{float}\n\\RequirePackage{ifthen}\n",
    "algpseudocode.sty": "\\RequirePackage{ifthen}%\n\\RequirePackage{algorithmicx}%\n",
    "algorithmicx.sty": "\\RequirePackage{ifthen}\n",
    "amsmath.sty": "the machine has this too; the packs carry it"
  });
  const fetchImpl = packFetch(listed("amsmath.sty", "float.sty", "ifthen.sty", "article.cls"));
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl });
  const steps = [];
  const result = await compiler.compile(guest, emulator, { job: "main", tree, onStep: (step) => steps.push(step) });
  eq("the first lookup asks for what the sources load and the packs lack, as .sty or .cls", tree.asks[0],
     ["IEEEtran.bst", "IEEEtran.cls", "IEEEtran.sty", "algorithm.cls", "algorithm.sty", "algpseudocode.cls", "algpseudocode.sty"]);
  eq("the second, for what those load in turn", tree.asks[1], ["algorithmicx.cls", "algorithmicx.sty"]);
  eq("and no more: what algorithmicx loads, the packs carry", tree.asks.length, 2);
  check("a package the packs carry is never asked for", !tree.asks.flat().includes("amsmath.sty"));
  check("nor a database the project has", !tree.asks.flat().includes("refs.bib"));
  const sent = filesOf(FakeWorker.last.posted.at(-1));
  eq("the engine gets them beside the project",
     [...sent.keys()].sort(), ["IEEEtran.bst", "IEEEtran.cls", "algorithm.sty", "algorithmicx.sty", "algpseudocode.sty", "main.tex", "refs.bib"]);
  check("as text", typeof sent.get("algorithm.sty") === "string" && sent.get("algorithm.sty").includes("float"));
  eq("and the step names them", steps.find((step) => step.type === "tree")?.files.sort(),
     ["IEEEtran.bst", "IEEEtran.cls", "algorithm.sty", "algorithmicx.sty", "algpseudocode.sty"]);
  eq("as the result does", result.fromTree.length, 5);
  check("the pack list was read from beside the packs", fetchImpl.fetched.some((url) => url === "https://example.test/busytex/texlive-extra.txt"));

  // The next compile of the session: what was found is kept, and the other
  // choice of each name -- IEEEtran.sty, algorithm.cls -- is not asked again.
  const asked = tree.asks.length;
  await compiler.compile(guest, emulator, { job: "main", tree });
  eq("a second compile asks the machine for nothing", tree.asks.length, asked);
  eq("and still sends every file", [...filesOf(FakeWorker.last.posted.at(-1)).keys()].length, 7);
  eq("the pack list is read once a session", fetchImpl.fetched.filter((url) => url.endsWith("texlive-extra.txt")).length, 1);
  compiler.stop();
}
{
  // A file the project ships is the project's.
  const disk = new Map([
    ["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\\usepackage{algorithm}\n")],
    ["/disk/project/algorithm.sty", new TextEncoder().encode("% the project's own\n")]
  ]);
  const emulator = fakeEmulator();
  const tree = fakeTree({ "algorithm.sty": "the machine's" });
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(listed("article.cls")) });
  await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree });
  eq("a file the project ships is not asked for", tree.asks, []);
  check("and the engine gets the project's copy", filesOf(FakeWorker.last.posted.at(-1)).get("algorithm.sty").includes("project's own"));
  compiler.stop();
}
{
  // Without the pack list nothing tells what the packs lack, so nothing is
  // asked before the compile; the log still is.
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\\usepackage{algorithm}\n")]]);
  const emulator = fakeEmulator();
  const tree = fakeTree({ "algorithm.sty": "\\relax\n" });
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null) });
  await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree });
  eq("no pack list, no lookup before the compile", tree.asks, []);
  compiler.stop();
}

console.log("\nXeLaTeX on BusyTeX's XeTeX, and its families by their files");
{
  // Real Lato files, for their tables: which face is which is read from them.
  const addons = untar(gunzipSync(readFileSync(fileURLToPath(new URL("../vendor/tex-wasm/addons.tar.gz", import.meta.url)))));
  const lato = new Map([...addons].filter(([name]) => /^Lato-.*\.ttf$/.test(name)));
  const fonts = (families) => families.includes("Lato") ? lato : new Map();
  const doc = (body) => new Map([["/disk/project/main.tex", new TextEncoder().encode(
    `\\documentclass{article}\n\\usepackage{fontspec}\n${body}\n\\begin{document}x\\end{document}\n`)]]);
  const run = async (disk, { tree, list = listed("article.cls", "fontspec.sty", "texgyretermes-regular.otf"), compiler: name = "xelatex" } = {}) => {
    const emulator = fakeEmulator();
    const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(list) });
    const steps = [];
    const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", compiler: name, tree, onStep: (s) => steps.push(s) });
    compiler.stop();
    return { result, steps, sent: filesOf(FakeWorker.last.posted.at(-1)), request: FakeWorker.last.posted.at(-1) };
  };
  const asked = [];
  const tree = { find: async () => new Map(), fonts: async (families) => { asked.push(...families); return fonts(families); } };

  const latoRun = await run(doc("\\setmainfont{Lato}"), { tree });
  eq("XeLaTeX runs BusyTeX's XeTeX driver", latoRun.request.driver, "xetex_bibtex8_dvipdfmx");
  eq("a family its packs lack is asked of the machine by its name", asked, ["Lato"]);
  check("and the engine gets fontspec's defaults file naming the files",
        String(latoRun.sent.get("Lato.fontspec")).includes("\\defaultfontfeatures[Lato]{Extension=.ttf, UprightFont=Lato-Regular, BoldFont=Lato-Bold"),
        String(latoRun.sent.get("Lato.fontspec")));
  check("with the files themselves", latoRun.sent.get("Lato-Regular.ttf") instanceof Uint8Array);
  eq("which the result and a step name", [latoRun.result.fonts[0].family, latoRun.steps.find((s) => s.type === "fonts")?.families[0].family], ["Lato", "Lato"]);

  asked.length = 0;
  const termes = await run(doc("\\setmainfont{TeX Gyre Termes}"), { tree });
  eq("a family its packs carry is fontconfig's: nothing asked, nothing written", [asked, termes.sent.has("TeXGyreTermes.fontspec")], [[], false]);

  const ownDisk = doc("\\setmainfont{Lato}");
  ownDisk.set("/disk/project/Lato.fontspec", new TextEncoder().encode("% mine\n"));
  const own = await run(ownDisk, { tree });
  const mine = own.sent.get("Lato.fontspec");
  check("a project's own defaults file wins",
        (typeof mine === "string" ? mine : new TextDecoder().decode(mine)).includes("% mine") && !own.result.fonts.length, String(mine));

  asked.length = 0;
  const shipped = doc("\\setmainfont{Lato}");
  for (const [name, bytes] of lato) shipped.set(`/disk/project/fonts/${name}`, bytes);
  const fromProject = await run(shipped, { tree });
  eq("a family whose files the project ships is mapped to them, the machine not asked",
     [asked, fromProject.result.fonts.length], [[], 1]);

  asked.length = 0;
  const pdf = await run(doc("\\setmainfont{Lato}"), { tree, compiler: "pdflatex" });
  eq("under pdfLaTeX no family is mapped", [asked, pdf.sent.has("Lato.fontspec"), pdf.request.driver], [[], false, "pdftex_bibtex8"]);

  // A family only the log names -- set in a theme the machine sends -- is
  // the retry's: the first run's fontspec error, then its files and again.
  asked.length = 0;
  const themed = new Map([["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\n\\usepackage{mytheme}\n\\begin{document}x\\end{document}\n")]]);
  const themeTree = {
    find: async (names) => new Map(names.includes("mytheme.sty") ? [["mytheme.sty", new TextEncoder().encode("\\RequirePackage{fontspec}\n\\newcommand\\usetheme{\\setmainfont{Lato}}\n")]] : []),
    fonts: tree.fonts
  };
  let calls = 0;
  FakeWorker.respond = (message) => ({
    pdf: new Uint8Array([37, 80, 68, 70]),
    log: ++calls === 1 ? "! Package fontspec Error: The font \"Lato\" cannot be found.\n\nl.3 x\n" : "Output written on main.pdf (1 page).",
    exit_code: calls === 1 ? 1 : 0, logs: [], files: message.files
  });
  const retried = await run(themed, { tree: themeTree });
  FakeWorker.respond = null;
  eq("the log's family is asked for, and the compile runs again with it",
     [asked, retried.result.passes[0].attempts, retried.sent.has("Lato.fontspec")], [["Lato"], 2, true]);
}
{
  // The worker failing is the engine's fault, marked for the page's fallback.
  class CrashingWorker extends FakeWorker {
    postMessage(message) {
      if (message.busytex_wasm) return super.postMessage(message);
      queueMicrotask(() => this.onerror?.({ message: "RuntimeError: memory access out of bounds", preventDefault() {} }));
    }
  }
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\\begin{document}x\\end{document}\n")]]);
  const emulator = fakeEmulator();
  const compiler = new BusytexCompiler({ WorkerImpl: CrashingWorker, assets: base, fetchImpl: packFetch(null) });
  let crash = null;
  try { await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", compiler: "xelatex" }); } catch (err) { crash = err; }
  check("a worker that crashes is an engine crash, with its words", !!crash && crash.engineCrashed === true && /out of bounds/.test(crash.reason),
        crash && `${crash.message} / ${crash.reason}`);
}

console.log("\na font package comes whole, and every compile of the session gets all of it");
{
  // The page's tree answers lato.sty with all of Lato (fontPackageFiles()):
  // the .fd files, metrics and fonts no source names. They have to reach
  // the engine on every compile, not only the one that asked.
  const disk = new Map([["/disk/project/cv.tex", new TextEncoder().encode("\\documentclass{article}\\usepackage{lato}\n")]]);
  const emulator = fakeEmulator();
  const lato = ["lato.sty", "T1LatoLight-TLF.fd", "LatoLight-tlf-t1.tfm", "Lato-Light.pfb", "lato.map"];
  const asks = [];
  const tree = {
    find: async (names) => {
      asks.push([...names].sort());
      return names.includes("lato.sty")
        ? new Map(lato.map((name) => [name, new TextEncoder().encode(`% ${name}\n`)]))
        : new Map();
    }
  };
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(listed("article.cls")) });
  const steps = [];
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "cv", tree, onStep: (step) => steps.push(step) });
  eq("one lookup, for the file the source names", asks, [["lato.cls", "lato.sty"]]);
  eq("and every file it brought reaches the engine", [...filesOf(FakeWorker.last.posted.at(-1)).keys()].sort(), [...lato, "cv.tex"].sort());
  check("the map travels as text, the font as bytes",
        typeof filesOf(FakeWorker.last.posted.at(-1)).get("lato.map") === "string" &&
        filesOf(FakeWorker.last.posted.at(-1)).get("Lato-Light.pfb") instanceof Uint8Array);
  eq("the result names them all", result.fromTree.sort(), [...lato].sort());
  await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "cv", tree });
  eq("the next compile asks for nothing", asks.length, 1);
  eq("and still hands the engine the whole package", [...filesOf(FakeWorker.last.posted.at(-1)).keys()].sort(), [...lato, "cv.tex"].sort());
  compiler.stop();
}

console.log("\na package's own TikZ library comes from the tree with it");
{
  // quantikz.sty's text asks for quantikz2, a library no source names. The
  // package reached the engine but its code file did not, so TikZ stopped
  // with no PDF. The fetched .sty is scanned like a source, and the library
  // it loads is fetched before the first pass.
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode(
    "\\documentclass{article}\\usepackage{quantikz}\\begin{document}x\\end{document}\n")]]);
  const emulator = fakeEmulator();
  const tree = fakeTree({
    "quantikz.sty": "\\RequirePackage{tikz}\n\\usetikzlibrary{quantikz2}\n",
    "tikzlibraryquantikz2.code.tex": "\\relax\n"
  });
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(listed("article.cls", "tikz.sty")) });
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree });
  eq("the package is asked for first", tree.asks[0], ["quantikz.cls", "quantikz.sty"]);
  eq("and the library it loads next", tree.asks[1],
     ["pgflibraryquantikz2.code.tex", "tikzlibraryquantikz2.code.tex", "tikzlibraryquantikz2.tex"]);
  eq("one pass, because the library arrives before the engine starts", result.passes[0].attempts, 1);
  check("and reaches the engine", filesOf(FakeWorker.last.posted.at(-1)).has("tikzlibraryquantikz2.code.tex"));
  compiler.stop();
}

console.log("\na file the log names missing is taken from the tree, and the compile runs again");
{
  // What the sources do not say -- a .def a package reads -- the log does.
  FakeWorker.respond = (message) => filesOf(message).has("ltxcmds-extra.def")
    ? { pdf: new Uint8Array([37, 80, 68, 70]), log: "Output written on main.pdf (1 page, 4 bytes).", exit_code: 0 }
    : { log: "! LaTeX Error: File `ltxcmds-extra.def' not found.\n\n! ==> Fatal error occurred, no output PDF file produced!\n", exit_code: 1 };
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\n")]]);
  const emulator = fakeEmulator();
  const tree = fakeTree({ "ltxcmds-extra.def": "\\relax\n" });
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(listed("article.cls")) });
  const steps = [];
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree, onStep: (step) => steps.push(step) });
  eq("the missing file was asked for", tree.asks, [["ltxcmds-extra.def"]]);
  eq("the compile ran twice", result.passes[0].attempts, 2);
  eq("and the second is clean", [result.log.errors.length, !!result.pdf], [0, true]);
  check("the step says why it ran again", steps.some((step) => step.type === "tree" && step.missing?.includes("ltxcmds-extra.def")));
  compiler.stop();
}
{
  // A file the machine does not have either is reported, not retried.
  FakeWorker.respond = () => ({ log: "! LaTeX Error: File `nowhere.sty' not found.\n", exit_code: 1 });
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\n")]]);
  const emulator = fakeEmulator();
  const tree = fakeTree({});
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(listed("article.cls")) });
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main", tree });
  eq("asked once", tree.asks, [["nowhere.sty"]]);
  eq("compiled once", result.passes[0].attempts, 1);
  check("and the error stands", result.log.errors.length > 0);
  compiler.stop();
}
FakeWorker.respond = null;

// With the release's own pack list, the files texs/rrd asks the machine for
// are the ones it stopped on -- algorithm, algpseudocode -- and the IEEE
// class and style, and nothing the packs carry (amsmath, tikz, hyperref).
console.log("\nwith the release's own pack list, texs/rrd asks the machine for what the packs lack");
{
  const listing = join(fileURLToPath(ASSETS), "texlive-extra.txt");
  if (existsSync(listing)) {
    const root = fileURLToPath(new URL("../texs/rrd/", import.meta.url));
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
    const disk = new Map(walk(root).map((path) =>
      [`/disk/project/${path.slice(root.length).split(/[\\/]/).join("/")}`, new Uint8Array(readFileSync(path))]));
    const emulator = fakeEmulator();
    const tree = fakeTree({});
    const real = readFileSync(listing, "utf8");
    const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(real) });
    await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "repo-as-root-disk", tree });
    eq("texs/rrd asks for its algorithm styles and the IEEE class and style", tree.asks[0],
       ["IEEEtran.bst", "IEEEtran.cls", "IEEEtran.sty", "algorithm.cls", "algorithm.sty", "algpseudocode.cls", "algpseudocode.sty"]);
    compiler.stop();
  } else {
    console.log("  SKIP  the release's pack list: the BusyTeX release is not unpacked (node spikes/tex/busytex.mjs)");
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join(", ")); process.exit(1); }
