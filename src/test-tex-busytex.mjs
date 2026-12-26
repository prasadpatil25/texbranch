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
  BusytexCompiler, ASSETS, texNeeds, packListUrl, texLogOf
} from "./tex/busytex.js";
import { shapeRuns, filesState, sameFiles, runKey, wrotePages } from "./tex/busytex-runs.js";
import { KeptResults, memoryResultStore, sourcesSignature, overLimits, ANSWER_BYTES } from "./tex/busytex-results.js";
import { treeStamp, passSummary } from "./tex/compile.js";
import { parse as parseLog } from "./tex/log.js";
import { tar, untar } from "./tex/archive.js";
import { decodeCaretEscapes } from "./tex/bibtex8.js";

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
eq("and LuaLaTeX its LuaHBTeX", driverFor("lualatex"), "luahbtex_bibtex8");
eq("LaTeX's DVI route is not a driver of this lane", driverFor("latex"), null);
eq("one pack, texlive-extra, is preloaded and catalogued", packs.map((url) => url.split("/").pop()), ["texlive-extra.js"]);

console.log("\nBibTeX8 reads pdfTeX's .aux escapes");
{
  const decode = (text) => {
    const bytes = new TextEncoder().encode(text);
    const out = decodeCaretEscapes(bytes);
    return out ? new TextDecoder().decode(out) : null;
  };
  eq("a UTF-8 citation key comes back as its bytes", decode("s^^c3^^bcnkel"), "sünkel");
  eq("a high byte alone is decoded", Array.from(decodeCaretEscapes(new TextEncoder().encode("^^e2")) || []), [0xe2]);
  eq("ASCII ^^ escapes are left for TeX", decode("^^41"), null);
  eq("a control escape is not decoded", decode("a^^Mb"), null);
  eq("an untouched .aux needs no rewrite", decode("\\citation{plain}"), null);
}
check("the pack URLs are absolute .js files", packs.every((url) => url.startsWith("https://example.test/busytex/") && url.endsWith(".js")));
{
  const wrapped = new URL(workerUrl(base));
  check("the worker is the local wrapper of the packs' worker",
    wrapped.pathname.endsWith("/src/tex/busytex-worker.js") &&
    wrapped.searchParams.get("worker") === "https://example.test/busytex/busytex_worker.js");
}
check("the served assets end where profile/README say", ASSETS.href.endsWith("/spikes/tex/image/busytex/"));

eq("source files travel as text", isTextPath("main.tex"), true);
eq("font encodings travel as text", isTextPath("lato.enc"), true);
eq("a figure travels as bytes", isTextPath("images/jvt.jpg"), false);
eq("this job's aux is not an input", isJobOutput("main.aux", "main"), true);
eq("nor is the .bcf a previous compile left", isJobOutput("main.bcf", "main"), true);
eq("another document's aux is an input", isJobOutput("chapter.aux", "main"), false);
eq("the bibliography is an input", isJobOutput("main.bib", "main"), false);

console.log("\nwhat a source asks TeX to load (texNeeds)");
eq("a package is its .sty, or a .cls of the name", texNeeds("\\usepackage{algorithm}"), [["algorithm.sty", "algorithm.cls"]]);
eq("a class the same way, whatever its options", texNeeds("\\documentclass[journal,10pt]{IEEEtran}"), [["IEEEtran.sty", "IEEEtran.cls"]]);
eq("a name a macro makes is not asked for", texNeeds("\\bibliography{\\jobname,refs}"), [["refs.bib"]]);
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
  static project = null;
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
    if (message.read_project_file) {
      const contents = FakeWorker.project?.get(message.read_project_file) ?? null;
      queueMicrotask(() => this.onmessage?.({
        data: { request_id: message.request_id, contents }
      }));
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
check("the worker is created through the local wrapper",
  new URL(FakeWorker.last.url).pathname.endsWith("/src/tex/busytex-worker.js") &&
  new URL(FakeWorker.last.url).searchParams.get("worker") === "https://example.test/busytex/busytex_worker.js");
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
  await unsupported.compile(null, null, { job: "main", compiler: "latex" });
} catch (err) {
  refused = err.message;
}
check("an unsupported compiler is refused before loading anything, naming those it runs",
  /BusyTeX does not run "latex"; it runs pdflatex, xelatex, lualatex/.test(refused), refused);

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
  eq("a document without biblatex is compiled whole, its passes and all", request.rerun, true);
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

console.log("\nbiber is selected by the .bcf, not by the source text");
{
  const encoder = new TextEncoder();
  const disk = new Map([
    // The default backend is biber, but no source line says "backend=biber":
    // only the .bcf the first pass writes knows this document needs it.
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{bib-database/references.bib}\n" +
      "\\begin{document}\\cite{x}\\printbibliography\\end{document}\n")],
    ["/disk/project/bib-database/references.bib", encoder.encode("@misc{x, title={X}}\n")],
    ["/disk/project/main.bbl", encoder.encode("the previous compile's bibliography\n")]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const compiler = new BusytexCompiler({
    WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null)
  });
  FakeWorker.project = new Map([["main.bcf", "<bcf/>"]]);
  const calls = [];
  const steps = [];
  const result = await compiler.compile(guest, emulator, {
    job: "main",
    biber: {
      run: async (request) => {
        calls.push(request);
        return {
          bbl: encoder.encode("\\begin{thebibliography}{1}\\bibitem{x} X\\end{thebibliography}\n"),
          output: "biber output"
        };
      }
    },
    onStep: (step) => steps.push(step)
  });
  const requests = FakeWorker.last.posted.filter((message) => message.main_tex_path);
  eq("the .bcf costs one extra compile", requests.length, 2);
  // The first compile is there for the .bcf, which its first engine run
  // writes; the passes after it typeset citations biber has not resolved.
  eq("the first is its first engine run alone, the second the whole compile",
    [requests[0].rerun, requests[1].rerun], [false, true]);
  eq("the first compile leaves both tools to the page",
    [requests[0].biber, requests[0].bibtex], [false, null]);
  eq("the second compile runs no tool inside the engine",
    [requests[1].biber, requests[1].bibtex], [false, false]);
  eq("biber ran once", calls.length, 1);
  eq("with the .bcf and the project's .bib", [calls[0].job, calls[0].bcf], ["main", "<bcf/>"]);
  eq("and the .bib keeps its path", calls[0].files.map((file) => file.path), ["bib-database/references.bib"]);
  check("the new .bbl reaches the second compile, not the old one",
    requests[1].files.find((file) => file.path === "main.bbl").contents.includes("bibitem{x}"));
  eq("the page reports the biber tool", result.tools.map((tool) => [tool.tool, tool.browser, tool.ran]),
    [["biber", true, true]]);
  check("the biber step is reported", steps.some((step) => step.type === "tool" && step.tool === "biber"));
  compiler.stop();
  FakeWorker.project = null;
}

{
  // A source that says backend=biber but writes no .bcf, its first pass
  // having failed, must not send a guessed request to biber -- nor compile
  // again, the failure being the answer.
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass{article}\n\\usepackage[backend=biber]{biblatex}\n" +
      "\\begin{document}x\\end{document}\n")]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const compiler = new BusytexCompiler({
    WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null)
  });
  FakeWorker.project = new Map();
  FakeWorker.respond = () => ({ log: "! Undefined control sequence.\nl.3 \\x\n", exit_code: 1 });
  let calls = 0;
  const result = await compiler.compile(guest, emulator, {
    job: "main",
    biber: { run: async () => { calls++; return { bbl: new Uint8Array() }; } }
  });
  const requests = FakeWorker.last.posted.filter((message) => message.main_tex_path);
  eq("no .bcf from a pass that failed means one compile and no biber", [requests.length, calls], [1, 0]);
  eq("and no tool row", result.tools, []);
  eq("the failure is the answer", result.log.errors.length > 0, true);
  compiler.stop();
  FakeWorker.respond = null;
  FakeWorker.project = null;
}
{
  // biblatex on its bibtex backend writes no .bcf: the first run, cut short
  // for a .bcf that never came, is followed by the whole compile.
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass{article}\n\\usepackage[backend=bibtex]{biblatex}\n" +
      "\\begin{document}x\\end{document}\n")]
  ]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const compiler = new BusytexCompiler({
    WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null)
  });
  FakeWorker.project = new Map();
  let calls = 0;
  const result = await compiler.compile(guest, emulator, {
    job: "main",
    biber: { run: async () => { calls++; return { bbl: new Uint8Array() }; } }
  });
  const requests = FakeWorker.last.posted.filter((message) => message.main_tex_path);
  eq("a first run that worked without a .bcf is followed by the whole compile, and no biber",
    [requests.length, requests[0].rerun, requests[1].rerun, calls], [2, false, true, 0]);
  eq("which leaves bibtex to BusyTeX, as an ordinary compile does", [requests[1].bibtex, requests[1].biber], [null, false]);
  check("and its PDF is the answer", !!result.pdf);
  compiler.stop();
  FakeWorker.project = null;
}
{
  // The page's biber failing leaves the first compile's one run, cut short
  // for the .bcf: its references are not resolved either. The whole compile
  // follows, as it would have without biber, and the failure is reported.
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass{article}\n\\usepackage{biblatex}\n\\begin{document}\\cite{x}\\end{document}\n")]
  ]);
  const emulator = fakeEmulator();
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null) });
  FakeWorker.project = new Map([["main.bcf", "<bcf/>"]]);
  const steps = [];
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, {
    job: "main",
    biber: { run: async () => { throw new Error("biber's worker did not start"); } },
    onStep: (step) => steps.push(step)
  });
  const requests = FakeWorker.last.posted.filter((message) => message.main_tex_path);
  eq("a biber that fails after the run for the .bcf is followed by the whole compile",
    [requests.length, requests[0]?.rerun, requests[1]?.rerun], [2, false, true]);
  eq("which leaves bibtex to BusyTeX and biber off", [requests[1]?.bibtex, requests[1]?.biber], [null, false]);
  eq("the failure is a biber row", result.tools.map((tool) => [tool.tool, tool.ran]), [["biber", false]]);
  check("and a step that says why", steps.some((step) => step.type === "biber-browser-failed" && /did not start/.test(step.message)));
  check("and the whole compile's PDF is the answer", !!result.pdf);
  compiler.stop();
  FakeWorker.project = null;
}
{
  // The compile after biber is the compile's own: an engine crash there is
  // the engine's, for the page's fallback to the machine. It was caught as
  // biber failing, and the first run's PDF shown as the compile's.
  class CrashAfterBiber extends FakeWorker {
    postMessage(message) {
      if (message.main_tex_path && message.bibtex === false) {
        this.posted.push(message);
        queueMicrotask(() => this.onerror?.({ message: "RuntimeError: unreachable", preventDefault() {} }));
        return;
      }
      super.postMessage(message);
    }
  }
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass{article}\n\\usepackage{biblatex}\n\\begin{document}\\cite{x}\\end{document}\n")]
  ]);
  const emulator = fakeEmulator();
  const compiler = new BusytexCompiler({ WorkerImpl: CrashAfterBiber, assets: base, fetchImpl: packFetch(null) });
  FakeWorker.project = new Map([["main.bcf", "<bcf/>"]]);
  const steps = [];
  let crash = null;
  try {
    await compiler.compile(memoryGuest(disk, emulator), emulator, {
      job: "main",
      biber: { run: async () => ({ bbl: encoder.encode("\\begin{thebibliography}{1}\\bibitem{x} X\\end{thebibliography}\n") }) },
      onStep: (step) => steps.push(step)
    });
  } catch (err) { crash = err; }
  check("an engine crash in the compile after biber is the engine's",
    !!crash && crash.engineCrashed === true, crash ? crash.message : "the compile did not fail");
  check("not reported as biber failing", !steps.some((step) => step.type === "biber-browser-failed"));
  compiler.stop();
  FakeWorker.project = null;
}

{
  // Cross-document pointers in the tab: the document whose labels this one
  // reads is compiled first, and its .aux becomes the xref file this
  // compile is handed, over a stale copy on the disk. Not again while its
  // sources are unchanged; again once they change.
  const encoder = new TextEncoder();
  const disk = new Map([
    ["/disk/project/paper.tex", encoder.encode(
      "\\documentclass{article}\\makeatletter\\newcommand{\\Sref}[1]{\\@ifundefined{xr@S@#1}{??}{\\@nameuse{xr@S@#1}}}\n" +
      "\\InputIfFileExists{xref-supp.tex}{}{}\n\\begin{document}See \\Sref{sec:a}.\\end{document}\n")],
    ["/disk/project/supp.tex", encoder.encode("\\documentclass{article}\\begin{document}\\section{A}\\label{sec:a}\\end{document}\n")],
    ["/disk/project/xref-supp.tex", encoder.encode("% stale\n")]
  ]);
  const emulator = fakeEmulator();
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null) });
  let section = "1";
  FakeWorker.respond = (message) => ({
    pdf: new Uint8Array([37, 80, 68, 70]),
    log: "Output written on x.pdf (1 page, 4 bytes).",
    exit_code: 0,
    logs: [],
    generated: message.main_tex_path === "supp.tex"
      ? { "supp.aux": encoder.encode(`\\newlabel{sec:a}{{${section}}{1}}\n`) } : {}
  });
  const xref = [{ job: "supp", file: "xref-supp.tex", prefix: "S" }];
  let worker = null;
  const compileMain = async () => {
    const steps = [];
    // This compiler's worker: the first compile makes it.
    const before = worker ? worker.posted.length : 0;
    const result = await compiler.compile(memoryGuest(disk, emulator), emulator, {
      job: "paper", compiler: "pdflatex", xref, onStep: (step) => steps.push(step)
    });
    worker = FakeWorker.last;
    const requests = FakeWorker.last.posted.slice(before).filter((m) => m.main_tex_path);
    return { result, steps, requests };
  };
  const first = await compileMain();
  eq("the other document compiles first, then this one", first.requests.map((m) => m.main_tex_path), ["supp.tex", "paper.tex"]);
  const handed = first.requests[1].files.find((file) => file.path === "xref-supp.tex");
  eq("handed its labels as the xref file, over the disk's stale copy", handed?.contents,
     "% Generated from supp.aux by the tab's compile. Do not edit by hand.\n\\expandafter\\def\\csname xr@S@sec:a\\endcsname{1}\n");
  eq("the result names it, as the machine chain's does", first.result.xrefs, [{ file: "xref-supp.tex", from: "supp", labels: 1 }]);
  check("and a step says so", first.steps.some((s) => s.type === "xref-build" && s.job === "supp" && s.labels === 1));
  const again = await compileMain();
  eq("unchanged, the other document is not compiled again", again.requests.map((m) => m.main_tex_path), ["paper.tex"]);
  check("and its labels are still handed", again.requests[0].files.some((file) => file.path === "xref-supp.tex" && /\{1\}/.test(file.contents)));
  section = "2";
  disk.set("/disk/project/supp.tex", encoder.encode("\\documentclass{article}\\begin{document}\\section{Z}\\section{A}\\label{sec:a}\\end{document}\n"));
  const edited = await compileMain();
  eq("edited, it is compiled again", edited.requests.map((m) => m.main_tex_path), ["supp.tex", "paper.tex"]);
  check("and the new number is handed", edited.requests[1].files.some((file) => file.path === "xref-supp.tex" && /\{2\}/.test(file.contents)));
  disk.set("/disk/project/paper.tex", encoder.encode(disk.get("/disk/project/paper.tex").length + "\n" + new TextDecoder().decode(disk.get("/disk/project/paper.tex"))));
  const own = await compileMain();
  eq("an edit to this document alone does not compile the other", own.requests.map((m) => m.main_tex_path), ["paper.tex"]);
  const plain = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "supp", compiler: "pdflatex" });
  eq("a compile with no plan makes no xref file", plain.xrefs, []);
  compiler.stop();
  FakeWorker.respond = null;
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
  // From the tracked Lato package under spikes/tex/extras/ (they came from
  // Tectonic's addons before that lane was removed), keyed by file name.
  const apk = untar(gunzipSync(readFileSync(fileURLToPath(new URL("../spikes/tex/extras/texmf-dist-lato-2024.0-r0.apk", import.meta.url)))));
  const lato = new Map([...apk].filter(([name]) => /\/Lato-[^/]*\.ttf$/.test(name)).map(([name, data]) => [name.split("/").pop(), data]));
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

  // LuaLaTeX: luaotfload's database is the pack's, and knows a project's
  // or the machine's family no better than fontconfig does.
  asked.length = 0;
  const lua = await run(doc("\\setmainfont{Lato}"), { tree, compiler: "lualatex" });
  eq("LuaLaTeX runs BusyTeX's LuaHBTeX driver and maps a family as XeLaTeX does",
     [lua.request.driver, asked, String(lua.sent.get("Lato.fontspec")).includes("UprightFont=Lato-Regular")],
     ["luahbtex_bibtex8", ["Lato"], true]);
  asked.length = 0;
  const luaTermes = await run(doc("\\setmainfont{TeX Gyre Termes}"), { tree, compiler: "lualatex" });
  eq("and leaves a family its packs carry to the pack's database", [asked, luaTermes.sent.has("TeXGyreTermes.fontspec")], [[], false]);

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

console.log("\nthe empty PDF a fatal error leaves is no PDF");
{
  // pdfTeX removes its PDF at a fatal error and the pipeline answers with the
  // empty file; shown, the viewer said only "The PDF file is empty".
  FakeWorker.respond = () => ({ pdf: new Uint8Array(0), exit_code: 1,
    log: "! File ended while scanning use of \\pgffor@collectargument.\n\n! Emergency stop.\n\n!  ==> Fatal error occurred, no output PDF file produced!\n" });
  const disk = new Map([["/disk/project/main.tex", new TextEncoder().encode("\\documentclass{article}\n\\begin{document}\n\\foreach \\k in {1}{x\n\\end{document}\n")]]);
  const emulator = fakeEmulator();
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(listed("article.cls")) });
  const result = await compiler.compile(memoryGuest(disk, emulator), emulator, { job: "main" });
  eq("no PDF, and the errors are the answer", [result.pdf, result.log.errors.length > 0], [null, true]);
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

console.log("\nthe TeX log in BusyTeX's record of every run");
{
  // The shape busytex_pipeline.js writes: one record a run, sections between
  // "==" lines, "======" after each, and a TeX log blanked for every engine
  // run but the last.
  const record = (cmd, { log = "", stdout = "", stderr = "", code = 0 } = {}) =>
    [`$ ${cmd}`, `EXITCODE: ${code}`, "", "TEXMFLOG:", "", "==", "MISSFONTLOG:", "", "==", "LOG:", log, "==",
     "STDOUT:", stdout, "==", "STDERR:", stderr, "======"].join("\n");
  const transcript = "This is pdfTeX, Version 3.141592653-2.6-1.40.29 (TeX Live 2026)\n" +
    "LaTeX Warning: Citation `knuth84' on page 1 undefined on input line 4.\n\n" +
    "Output written on main.pdf (1 page, 9123 bytes).";
  const pdflatex = [
    record("pdflatex -synctex=1 --interaction=batchmode --halt-on-error main.tex"),
    record("bibtex8 --8bit main.aux", { log: "This is BibTeX, Version 0.99d" }),
    record("pdflatex -synctex=1 --interaction=batchmode --halt-on-error main.tex"),
    // nonstopmode: the terminal repeats the transcript.
    record("pdflatex -synctex=1 --interaction=nonstopmode --halt-on-error --output-format=pdf main.tex",
      { log: transcript, stdout: transcript })
  ].join("\n\n");
  eq("pdfLaTeX's last pass is the log, once", texLogOf(pdflatex), transcript);
  eq("so an undefined citation is counted once, where the whole record counted two",
     [parseLog(texLogOf(pdflatex)).citations.length, parseLog(pdflatex).citations.length], [1, 2]);
  const xelatex = [
    record("xelatex -synctex=1 --interaction=batchmode --no-pdf main.tex"),
    record("xelatex -synctex=1 --interaction=batchmode --no-pdf main.tex", { log: transcript }),
    // xdvipdfmx's record reads the TeX log as its own.
    record("xdvipdfmx -o main.pdf main.xdv", { log: transcript })
  ].join("\n\n");
  eq("XeLaTeX's too, xdvipdfmx's copy left out", parseLog(texLogOf(xelatex)).citations.length, 1);
  const crashed = record("pdflatex --interaction=nonstopmode main.tex", { stdout: "! Emergency stop.", code: 1 });
  eq("an engine that wrote no log gives its terminal", texLogOf(crashed), "! Emergency stop.");
  eq("and text that is not BusyTeX's record is taken as it is", texLogOf("Output written on main.pdf (1 page)."),
     "Output written on main.pdf (1 page).");
}

console.log("\nthe engine runs a compile leaves out");
{
  // An Emscripten filesystem in a Map: files with a time each write moves on.
  const memoryFs = (files = {}) => {
    let clock = 1000;
    const nodes = new Map(Object.entries(files).map(([path, text]) => [path, { bytes: new TextEncoder().encode(text), mtime: clock++ }]));
    return {
      nodes,
      readdir: (dir) => {
        const names = new Set([".", ".."]);
        for (const path of nodes.keys()) if (path.startsWith(`${dir}/`)) names.add(path.slice(dir.length + 1).split("/")[0]);
        return [...names];
      },
      stat: (path) => {
        const node = nodes.get(path);
        if (node) return { mode: 1, size: node.bytes.length, mtime: new Date(node.mtime) };
        if ([...nodes.keys()].some((p) => p.startsWith(`${path}/`))) return { mode: 2, size: 0, mtime: new Date(0) };
        throw new Error(`no ${path}`);
      },
      isDir: (mode) => mode === 2,
      isFile: (mode) => mode === 1,
      readFile: (path, options) => {
        const node = nodes.get(path);
        if (!node) throw new Error(`no ${path}`);
        return options && options.encoding === "utf8" ? new TextDecoder().decode(node.bytes) : node.bytes.slice();
      },
      writeFile: (path, data) => nodes.set(path, {
        bytes: typeof data === "string" ? new TextEncoder().encode(data) : data, mtime: ++clock
      }),
      text: (path) => nodes.has(path) ? new TextDecoder().decode(nodes.get(path).bytes) : null
    };
  };

  // BusyTeX's pipeline for the pdftex driver, its engine played by `tex`
  // (the files a run reads to the log it writes) and bibtex8 by `bibtex`.
  const fakePipeline = (FS, { tex, bibtex = null }) => ({
    project_dir: "/p", printed: [], engineRuns: 0, commands: [],
    print(message) { this.printed.push(message); },
    _run_cmd(Module, fs, cmd, errors, verbose, logPath, blgPath, auxPath, bblPath, memHeader, logs) {
      this.commands.push(cmd.join(" "));
      if (cmd[0] === "bibtex8") {
        if (bibtex) bibtex(fs);
        logs.push({ cmd: cmd.join(" "), log: "" });
        return { exit_code: 0, log: "" };
      }
      this.engineRuns++;
      const log = tex(fs);
      fs.writeFile("/p/main.log", log);
      fs.writeFile("/p/main.pdf", `%PDF ${this.engineRuns}`);
      logs.push({ cmd: cmd.join(" "), log });
      return { exit_code: 0, log };
    },
    async compile() {
      const logs = [];
      const initial = ["pdflatex", "-synctex=1", "--interaction=batchmode", "--halt-on-error", "main.tex"];
      const final = ["pdflatex", "-synctex=1", "--interaction=nonstopmode", "--halt-on-error", "--output-format=pdf", "main.tex"];
      const run = (cmd) => this._run_cmd(null, FS, cmd, [], "silent", "/p/main.log", "/p/main.blg", "/p/main.aux", "/p/main.bbl", null, logs);
      let { exit_code, log } = run(initial);
      if (bibtex) run(["bibtex8", "--8bit", "/p/main.aux"]);
      for (let pass = 0; pass < 3; pass++) {
        const cmd = pass === 2 ? final : initial;
        ({ exit_code, log } = run(cmd));
        if (exit_code) break;
        if (!/Rerun to get|There were undefined references/.test(log)) {
          if (cmd !== final) ({ exit_code, log } = run(final));
          break;
        }
      }
      return { exit_code, log: logs.map((l) => l.log).join("\n"), pdf: FS.text("/p/main.pdf") };
    }
  });
  // A document whose .aux settles on its first run's: what one page writes.
  const settles = (FS) => {
    FS.writeFile("/p/main.aux", "\\relax\n\\gdef\\@abspage@last{1}\n");
    return "Output written on main.pdf (1 page).";
  };

  const plain = memoryFs({ "/p/main.tex": "\\documentclass{article}" });
  const shaped = fakePipeline(plain, { tex: settles });
  const handle = shapeRuns(shaped, { decodeCaretEscapes });
  const result = await shaped.compile();
  eq("a one-page document is two engine runs where it was three", [shaped.engineRuns, handle.skipped], [2, 1]);
  eq("the compile says so", [result.tex_runs, result.tex_runs_skipped], [2, 1]);
  check("and the run left out is the last, nonstopmode one",
        shaped.printed.some((m) => /pdflatex not run again/.test(m)) && shaped.commands.at(-1).includes("batchmode"),
        JSON.stringify(shaped.commands));
  eq("the PDF is the run before's, which the one left out would have written", result.pdf, "%PDF 2");
  check("shaping a pipeline twice shapes it once", shapeRuns(shaped) === handle);
  // This filesystem keeps the first compile's files, where BusyTeX mounts a
  // fresh project directory: the second reads a settled .aux, and only its
  // first run is needed -- which still runs, nothing being remembered.
  await shaped.compile();
  eq("each compile starts with nothing remembered", [handle.runs, handle.skipped], [1, 2]);

  // A \ref to a label that exists nowhere: "There were undefined references"
  // asks the pipeline for every pass it has.
  const dangling = fakePipeline(memoryFs({ "/p/main.tex": "x" }), {
    tex: (FS) => { FS.writeFile("/p/main.aux", "\\relax\n"); return "LaTeX Warning: There were undefined references."; }
  });
  shapeRuns(dangling);
  const draft = await dangling.compile();
  eq("a draft with a dangling reference is two runs where it was four", [dangling.engineRuns, draft.tex_runs_skipped], [2, 2]);

  // A table of contents that takes a pass to settle: every run that reads
  // something new still runs.
  let n = 0;
  const toc = fakePipeline(memoryFs({ "/p/main.tex": "x" }), {
    tex: (FS) => {
      const before = FS.text("/p/main.toc");
      n = Math.min(n + 1, 2);
      FS.writeFile("/p/main.toc", `entries ${n}`);
      FS.writeFile("/p/main.aux", "\\relax\n");
      return before === `entries ${n}` ? "Output written" : "LaTeX Warning: Rerun to get cross-references right.";
    }
  });
  shapeRuns(toc);
  await toc.compile();
  eq("a table of contents that settles on the third run keeps all three, and only the fourth goes", toc.engineRuns, 3);

  // A tool between the runs changes what the next one reads: from an .aux
  // already settled, the first run is the last one needed -- unless bibtex
  // writes a .bbl after it.
  const settledAux = "\\relax\n\\gdef\\@abspage@last{1}\n";
  const uncited = fakePipeline(memoryFs({ "/p/main.tex": "x", "/p/main.aux": settledAux }), { tex: settles });
  shapeRuns(uncited);
  await uncited.compile();
  eq("a document that starts settled is one run", uncited.engineRuns, 1);
  const cited = fakePipeline(memoryFs({ "/p/main.tex": "x", "/p/main.aux": settledAux }), {
    tex: settles,
    bibtex: (FS) => FS.writeFile("/p/main.bbl", "\\begin{thebibliography}{1}\\end{thebibliography}")
  });
  shapeRuns(cited, { decodeCaretEscapes });
  await cited.compile();
  eq("but the run after bibtex wrote its .bbl still runs", cited.engineRuns, 2);

  // pdfTeX's ^^xx escapes, decoded at the bibtex8 run itself.
  const escapedFs = memoryFs({ "/p/main.tex": "x" });
  const escaped = fakePipeline(escapedFs, {
    tex: (FS) => { FS.writeFile("/p/main.aux", "\\citation{s^^c3^^bcnkel}\n\\bibdata{refs}\n"); return "Output written"; },
    bibtex: (FS) => FS.writeFile("/p/main.bbl", FS.text("/p/main.aux"))
  });
  shapeRuns(escaped, { decodeCaretEscapes });
  await escaped.compile();
  check("bibtex8 reads the key's own bytes", (escapedFs.text("/p/main.bbl") || "").includes("sünkel"), escapedFs.text("/p/main.bbl"));

  // An accented heading beside a classic bibliography: the .aux TeX wrote is
  // put back once bibtex8 has read it decoded, or the next run reads other
  // bytes than the last wrote and no run is ever a repeat.
  const accentFs = memoryFs({ "/p/main.tex": "x" });
  const accented = fakePipeline(accentFs, {
    tex: (FS) => { FS.writeFile("/p/main.aux", "\\@writefile{toc}{^^c3^^8dndice}\n\\bibdata{refs}\n"); return "Output written"; },
    bibtex: (FS) => FS.writeFile("/p/main.bbl", FS.text("/p/main.aux").includes("Índice") ? "read decoded" : "read raw")
  });
  accentFs.writeFile("/p/main.aux", "\\@writefile{toc}{^^c3^^8dndice}\n\\bibdata{refs}\n");
  accentFs.writeFile("/p/main.bbl", "read decoded");
  shapeRuns(accented, { decodeCaretEscapes });
  await accented.compile();
  eq("bibtex8 read it decoded, and it is as TeX wrote it after",
     [accentFs.text("/p/main.bbl"), accentFs.text("/p/main.aux").includes("^^c3^^8d")], ["read decoded", true]);
  eq("so a recompile that changes nothing is one run", accented.engineRuns, 1);

  // The pieces.
  eq("a run's key leaves out only what reaches the terminal",
     runKey(["pdflatex", "--interaction=batchmode", "main.tex"]) ===
       runKey(["pdflatex", "--interaction=nonstopmode", "--output-format=pdf", "main.tex"]) &&
     runKey(["pdflatex", "main.tex"]) !== runKey(["xelatex", "main.tex"]), true);
  const fs = memoryFs({ "/p/a.aux": "1", "/p/main.log": "log", "/p/sub/b.toc": "2" });
  const first = filesState(fs, "/p");
  eq("the state holds what a run reads back, nested, and not its transcript", [...first.keys()].sort(), ["/p/a.aux", "/p/sub/b.toc"]);
  fs.writeFile("/p/a.aux", "1");
  const rewritten = filesState(fs, "/p", first);
  check("a file rewritten with the same bytes is the same file", sameFiles(first, rewritten));
  fs.writeFile("/p/a.aux", "2");
  check("and with other bytes is not", !sameFiles(first, filesState(fs, "/p", rewritten)));
  eq("a pipeline without _run_cmd is left alone", shapeRuns({}), null);
}

console.log("\na job's files are carried through every compile, not every second one");
{
  // The page's compiler and the worker's shapeRuns() together, over an engine
  // that asks for a rerun when it starts without an .aux. Tested apart, each
  // was right and the pair was not: the worker took the carried .aux for a
  // source and reported nothing, so the compile after started from scratch.
  const encoder = new TextEncoder();
  let version = 1;
  class PipelineWorker {
    constructor() {
      let clock = 0;
      const nodes = new Map();
      const FS = {
        readdir: (dir) => [".", "..", ...[...nodes.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1))],
        stat: (path) => ({ mode: 1, size: nodes.get(path).bytes.length, mtime: new Date(nodes.get(path).time) }),
        isDir: () => false, isFile: () => true,
        readFile: (path, options) => {
          if (!nodes.has(path)) throw new Error("no such file");
          return options && options.encoding === "utf8" ? new TextDecoder().decode(nodes.get(path).bytes) : nodes.get(path).bytes.slice();
        },
        writeFile: (path, data) => nodes.set(path, { bytes: typeof data === "string" ? encoder.encode(data) : data, time: ++clock })
      };
      this.pipeline = {
        project_dir: "/p", print() {},
        _run_cmd() {
          const settled = nodes.has("/p/main.aux") && FS.readFile("/p/main.aux", { encoding: "utf8" }).includes(`{${version}}`);
          FS.writeFile("/p/main.aux", `\\newlabel{a}{{${version}}{1}}\n`);
          return { exit_code: 0, log: `${settled ? "" : "Rerun to get cross-references right.\n"}Output written on main.pdf (1 page, 9 bytes).` };
        },
        async compile(files) {
          nodes.clear();
          for (const file of files) FS.writeFile(`/p/${file.path}`, file.contents);
          const once = () => this._run_cmd(null, FS, ["pdflatex", "main.tex"], [], "silent", "/p/main.log", "", "/p/main.aux", "", null, []);
          let result = once();
          for (let i = 0; i < 3 && /Rerun to get/.test(result.log); i++) result = once();
          result = once();
          return { pdf: new Uint8Array([37]), log: result.log, exit_code: 0 };
        }
      };
      this.runs = shapeRuns(this.pipeline);
    }
    postMessage(message) {
      queueMicrotask(async () => {
        if (!message.files) { this.onmessage({ data: { initialized: true } }); return; }
        this.runs.carried = message.carried_files || null;
        PipelineWorker.sent = message;
        this.onmessage({ data: await this.pipeline.compile(message.files) });
      });
    }
    terminate() {}
  }
  const compiler = new BusytexCompiler({ WorkerImpl: PipelineWorker, assets: base, fetchImpl: packFetch(null) });
  const project = new Map([["main.tex", encoder.encode("\\documentclass{article}\\begin{document}\\label{a}\\end{document}")]]);
  const source = { read: async () => ({ paths: [...project.keys()], files: new Map(project) }), write: async () => {} };
  const runs = async () => (await compiler.compile(null, null, { job: "main", source })).passes[0].runs;
  const counts = [];
  for (let i = 0; i < 5; i++) counts.push(await runs());
  eq("the first compile takes two runs, every later one a single one", counts, [2, 1, 1, 1, 1]);
  version = 2;
  eq("a label that moved is a second run", await runs(), 2);
  eq("and what it wrote, not what it was handed, is carried on", await runs(), 1);
  check("which is this document's label for a reader of it",
    new TextDecoder().decode(compiler._carried.get("main\npdftex_bibtex8").files.get("main.aux")).includes("{2}"));
  // The project's own copy of a carried name, new since: it is read.
  const auxSent = () => new TextDecoder().decode(encoder.encode(PipelineWorker.sent.files.find((f) => f.path === "main.aux").contents));
  project.set("main.aux", encoder.encode("\\newlabel{mine}{{9}{9}}\n"));
  await runs();
  check("a file of that name that came into the project is read, not the carried one", auxSent().includes("mine"), auxSent());
  await runs();
  check("and only the once: unchanged since, the runs' own is carried again",
    !new TextDecoder().decode(PipelineWorker.sent.files.find((f) => f.path === "main.aux").contents).includes("mine"));

  // One chapter alone.
  const text = "% !TEX root\n\\documentclass{report}\\begin{document}\n\\include{ch/one}\n\\include{two}\\end{document}";
  project.set("main.tex", encoder.encode(text));
  project.set("two.tex", encoder.encode("\\chapter{B}"));
  const sentMain = () => {
    const { contents } = PipelineWorker.sent.files.find((f) => f.path === "main.tex");
    return typeof contents === "string" ? contents : new TextDecoder().decode(contents);
  };
  const one = await compiler.compile(null, null, { job: "main", source, onlyPath: "ch/one.tex" });
  eq("the open chapter alone is asked for, on the first line, so every line keeps its number",
    [sentMain(), one.only], [`\\includeonly{ch/one}${text}`, "ch/one"]);
  const all = await compiler.compile(null, null, { job: "main", source, onlyPath: "notes.tex" });
  eq("a file that is no chapter compiles the whole document", [sentMain(), all.only], [text, null]);
  await compiler.compile(null, null, { job: "main", source });
  eq("and the project's own copy was never changed", [sentMain(), new TextDecoder().decode(project.get("main.tex"))], [text, text]);
  compiler.stop();
}

console.log("\nthe preamble is made a format between compiles, and only then");
{
  const encoder = new TextEncoder();
  const asked = [];
  class FormatWorker {
    constructor() { FormatWorker.last = this; }
    postMessage(message) {
      queueMicrotask(() => {
        if (message.prepare_format) { asked.push(message.request_id); this.onmessage?.({ data: { request_id: message.request_id, format: { state: "ready", saves: 400, ms: 1 } } }); return; }
        if (!message.files) { this.onmessage({ data: { initialized: true } }); return; }
        FormatWorker.sent = message;
        this.onmessage({ data: { pdf: new Uint8Array([37]), log: FormatWorker.log, exit_code: 0, fixed_point: FormatWorker.fixed } });
      });
    }
    terminate() {}
  }
  const files = new Map([["main.tex", encoder.encode("\\documentclass{article}\\begin{document}x\\end{document}")]]);
  const source = { read: async () => ({ paths: ["main.tex"], files }), write: async () => {} };
  const steps = [];
  const pause = () => new Promise((resolve) => setTimeout(resolve, 15));
  const compiler = new BusytexCompiler({ WorkerImpl: FormatWorker, assets: base, fetchImpl: packFetch(null), formatDelayMs: 1 });
  const once = async (options = {}) => { await compiler.compile(null, null, { job: "main", source, onStep: (e) => steps.push(e), ...options }); await pause(); };
  FormatWorker.log = "Output written on main.pdf (1 page, 9 bytes)."; FormatWorker.fixed = true;
  await once();
  eq("a settled pdfLaTeX compile is followed by one", [asked.length, steps.at(-1).type, steps.at(-1).saves], [1, "format", 400]);
  await once({ compiler: "xelatex" });
  eq("XeLaTeX's is not", asked.length, 1);
  FormatWorker.fixed = false;
  await once();
  eq("nor one that has not settled: there is no run to check it against", asked.length, 1);
  FormatWorker.fixed = true; FormatWorker.log = "! Undefined control sequence.\nl.1 \\x\nOutput written on main.pdf (1 page, 9 bytes).";
  await once();
  eq("nor one with errors", asked.length, 1);
  compiler.forget("main");
  await once();
  eq("after Clean the next compile is from scratch, the one after it not",
    [FormatWorker.sent.from_scratch, (await once(), FormatWorker.sent.from_scratch)], [true, false]);
  FormatWorker.log = "Output written on main.pdf (1 page, 9 bytes).";
  await compiler.compile(null, null, { job: "main", source });
  await compiler.compile(null, null, { job: "main", source });
  await pause();
  eq("compiles that follow each other at once share one", asked.length, 2);
  compiler.stop();
  await pause();
}

console.log("\na job's next compile starts where its last good one ended");
{
  const encoder = new TextEncoder();
  const aux = encoder.encode("\\relax\n\\newlabel{a}{{1}{1}}\n");
  const toc = encoder.encode("\\contentsline {section}{\\numberline {1}A}{1}{}%\n");
  const plainDisk = () => new Map([
    ["/disk/project/main.tex", encoder.encode("\\documentclass{article}\n\\begin{document}\\tableofcontents\\section{A}\\end{document}\n")]
  ]);
  const compileOnce = async (compiler, respond) => {
    FakeWorker.respond = respond;
    const emulator = fakeEmulator();
    const result = await compiler.compile(memoryGuest(plainDisk(), emulator), emulator, { job: "main" });
    FakeWorker.respond = null;
    return { result, request: FakeWorker.last.posted.filter((m) => m.main_tex_path).at(-1) };
  };
  const good = () => ({
    pdf: new Uint8Array([37, 80, 68, 70]), log: "Output written on main.pdf (1 page, 4 bytes).", exit_code: 0,
    generated: { "main.aux": aux, "main.toc": toc }, fixed_point: true
  });
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null) });
  const first = await compileOnce(compiler, good);
  check("a first compile hands no .aux to the engine", !first.request.files.some((f) => f.path === "main.aux"));
  const second = await compileOnce(compiler, good);
  const handed = (request, path) => request.files.find((f) => f.path === path);
  check("the next is handed the .aux and .toc the last one wrote, byte for byte",
    handed(second.request, "main.aux") && Buffer.from(handed(second.request, "main.aux").contents).equals(Buffer.from(aux)) &&
    handed(second.request, "main.toc") && Buffer.from(handed(second.request, "main.toc").contents).equals(Buffer.from(toc)));
  // A failure's .aux can be what fails the next compile: that one starts over.
  await compileOnce(compiler, () => ({ log: "! Undefined control sequence.\nl.2 \\x\n", exit_code: 1, generated: { "main.aux": aux } }));
  const afterFailure = await compileOnce(compiler, good);
  check("after a compile that failed, the next starts from scratch", !handed(afterFailure.request, "main.aux"));
  const again = await compileOnce(compiler, good);
  check("and the one after it is handed the good one's files again", !!handed(again.request, "main.aux"));
  compiler.forget("main");
  const forgotten = await compileOnce(compiler, good);
  check("Clean's forget() sends the next compile from scratch", !handed(forgotten.request, "main.aux"));
  // Per engine: XeTeX's .aux is not pdfTeX's.
  const xe = await (async () => {
    FakeWorker.respond = good;
    const emulator = fakeEmulator();
    await compiler.compile(memoryGuest(plainDisk(), emulator), emulator, { job: "main", compiler: "xelatex" });
    FakeWorker.respond = null;
    return FakeWorker.last.posted.filter((m) => m.main_tex_path).at(-1);
  })();
  check("and another engine's compile is handed nothing of pdfTeX's", !handed(xe, "main.aux"));
  compiler.stop();
}
{
  // A biblatex document recompiled unchanged: the first compile's one run
  // typesets the carried .bbl and writes back what it read, biber makes the
  // same .bbl, and the second compile would only repeat the first.
  const encoder = new TextEncoder();
  const disk = () => new Map([
    ["/disk/project/main.tex", encoder.encode(
      "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n" +
      "\\begin{document}\\cite{x}\\printbibliography\\end{document}\n")],
    ["/disk/project/refs.bib", encoder.encode("@misc{x, title={X}}\n")]
  ]);
  const bbl = encoder.encode("\\refsection{0}\\entry{x}{misc}{}\\endentry\\endrefsection\n");
  let next = bbl;
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null) });
  FakeWorker.project = new Map([["main.bcf", "<bcf/>"]]);
  FakeWorker.respond = () => ({
    pdf: new Uint8Array([37, 80, 68, 70]), log: "Output written on main.pdf (1 page, 4 bytes).", exit_code: 0,
    generated: { "main.aux": encoder.encode("\\relax\n") }, fixed_point: true
  });
  const biber = { run: async () => ({ bbl: next, output: "" }) };
  const requestsOf = async () => {
    const emulator = fakeEmulator();
    const before = FakeWorker.last ? FakeWorker.last.posted.length : 0;
    const worker = FakeWorker.last;
    const result = await compiler.compile(memoryGuest(disk(), emulator), emulator, { job: "main", biber });
    const posted = FakeWorker.last === worker ? FakeWorker.last.posted.slice(before) : FakeWorker.last.posted;
    return { result, requests: posted.filter((m) => m.main_tex_path) };
  };
  const first = await requestsOf();
  eq("a first biblatex compile: the run for the .bcf, biber, then the whole compile", first.requests.length, 2);
  const second = await requestsOf();
  eq("recompiled unchanged, the first compile's run is the compile", second.requests.length, 1);
  check("having typeset the carried .bbl", second.requests[0].files.some((f) => f.path === "main.bbl"));
  check("with its PDF the answer", !!second.result.pdf);
  next = encoder.encode("\\refsection{0}\\entry{x}{misc}{}\\field{title}{Y}\\endentry\\endrefsection\n");
  const changed = await requestsOf();
  eq("a .bib edit that moves the .bbl still gets the second compile", changed.requests.length, 2);
  compiler.stop();
  FakeWorker.respond = null;
  FakeWorker.project = null;
}
{
  // The worker's side: what a compile's runs wrote that the next would read.
  const fs = (() => {
    let clock = 1;
    const nodes = new Map();
    return {
      nodes,
      readdir: (dir) => [".", "..", ...new Set([...nodes.keys()].filter((p) => p.startsWith(`${dir}/`))
        .map((p) => p.slice(dir.length + 1).split("/")[0]))],
      stat: (path) => nodes.has(path)
        ? { mode: 1, size: nodes.get(path).bytes.length, mtime: new Date(nodes.get(path).mtime) }
        : { mode: 2, size: 0, mtime: new Date(0) },
      isDir: (mode) => mode === 2, isFile: (mode) => mode === 1,
      readFile: (path, options) => options && options.encoding === "utf8"
        ? new TextDecoder().decode(nodes.get(path).bytes) : nodes.get(path).bytes.slice(),
      writeFile: (path, data) => nodes.set(path, { bytes: typeof data === "string" ? new TextEncoder().encode(data) : data, mtime: ++clock })
    };
  })();
  fs.writeFile("/p/main.tex", "\\documentclass{article}");
  const pipeline = {
    project_dir: "/p", print() {},
    _run_cmd(Module, FS, cmd, errors, verbose, logPath, blgPath, auxPath, bblPath, memHeader, logs) {
      FS.writeFile("/p/main.aux", "\\relax\n");
      FS.writeFile("/p/chapters/one.aux", "\\relax\n");
      FS.writeFile("/p/main.bcf", "<bcf/>");
      FS.writeFile("/p/main.log", "log");
      FS.writeFile("/p/main.pdf", "%PDF");
      logs.push({ cmd: cmd.join(" "), log: "log" });
      return { exit_code: 0, log: "log" };
    },
    async compile(files) {
      const logs = [];
      this._run_cmd(null, fs, ["pdflatex", "main.tex"], [], "silent", "/p/main.log", "", "/p/main.aux", "", null, logs);
      return { exit_code: 0, log: "log" };
    }
  };
  shapeRuns(pipeline);
  const result = await pipeline.compile([{ path: "main.tex", contents: "x" }]);
  eq("the compile reports what its runs wrote that a pass reads back, by project path",
     Object.keys(result.generated).sort(), ["chapters/one.aux", "main.aux"]);
  eq("not its inputs, its artifact, its transcript, nor the .bcf every run writes anew",
     ["main.tex", "main.pdf", "main.log", "main.bcf"].filter((p) => p in result.generated), []);
  eq("and whether its last run wrote back what it read", result.fixed_point, false);
  eq("as bytes", result.generated["main.aux"] instanceof Uint8Array, true);
}

{
  // A biblatex run handed the last compile's .aux writes it back as it was,
  // and a .bcf it was not handed: biber's to read, no run's. That run wrote
  // back what it read -- the fixed point the page's shortcut waits for.
  let clock = 1;
  const nodes = new Map();
  const fs = {
    readdir: (dir) => [".", "..", ...new Set([...nodes.keys()].filter((p) => p.startsWith(`${dir}/`))
      .map((p) => p.slice(dir.length + 1).split("/")[0]))],
    stat: (path) => nodes.has(path)
      ? { mode: 1, size: nodes.get(path).bytes.length, mtime: new Date(nodes.get(path).mtime) }
      : { mode: 2, size: 0, mtime: new Date(0) },
    isDir: (mode) => mode === 2, isFile: (mode) => mode === 1,
    readFile: (path, options) => options && options.encoding === "utf8"
      ? new TextDecoder().decode(nodes.get(path).bytes) : nodes.get(path).bytes.slice(),
    writeFile: (path, data) => nodes.set(path, { bytes: typeof data === "string" ? new TextEncoder().encode(data) : data, mtime: ++clock })
  };
  fs.writeFile("/p/main.tex", "\\documentclass{article}");
  fs.writeFile("/p/main.aux", "\\relax\n\\abx@aux@cite{0}{x}\n");
  const pipeline = {
    project_dir: "/p", print() {},
    _run_cmd(Module, FS, cmd, errors, verbose, logPath, blgPath, auxPath, bblPath, memHeader, logs) {
      FS.writeFile("/p/main.aux", "\\relax\n\\abx@aux@cite{0}{x}\n");
      FS.writeFile("/p/main.bcf", "<bcf/>");
      FS.writeFile("/p/main.run.xml", "<requests/>");
      FS.writeFile("/p/main.log", "log");
      logs.push({ cmd: cmd.join(" "), log: "log" });
      return { exit_code: 0, log: "log" };
    },
    async compile() {
      this._run_cmd(null, fs, ["pdflatex", "main.tex"], [], "silent", "/p/main.log", "", "/p/main.aux", "", null, []);
      return { exit_code: 0, log: "log" };
    }
  };
  shapeRuns(pipeline);
  const result = await pipeline.compile([{ path: "main.tex", contents: "x" }, { path: "main.aux", contents: "x" }]);
  eq("a run that wrote back the .aux it was handed is a fixed point, its new .bcf and .run.xml aside",
     result.fixed_point, true);
  eq("and carries nothing it was handed", Object.keys(result.generated), []);
}

{
  // A machine compile leaves its .lof on the disk; the engine's own carried
  // copy is the one its next compile reads.
  const encoder = new TextEncoder();
  const engineLof = encoder.encode("\\contentsline {figure}{\\numberline {1}{\\ignorespaces Engine}}{3}{}%\n");
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: packFetch(null) });
  const disk = () => new Map([
    ["/disk/project/main.tex", encoder.encode("\\documentclass{article}\n\\begin{document}\\listoffigures\\end{document}\n")],
    ["/disk/project/main.lof", encoder.encode("% the machine lane's older list\n")]
  ]);
  FakeWorker.respond = () => ({
    pdf: new Uint8Array([37, 80, 68, 70]), log: "Output written on main.pdf (1 page, 4 bytes).", exit_code: 0,
    generated: { "main.lof": engineLof }, fixed_point: true
  });
  for (let i = 0; i < 2; i++) {
    const emulator = fakeEmulator();
    await compiler.compile(memoryGuest(disk(), emulator), emulator, { job: "main" });
  }
  const sent = FakeWorker.last.posted.filter((m) => m.main_tex_path).at(-1).files.filter((f) => f.path === "main.lof");
  check("the engine's carried .lof wins over the machine lane's on the disk, once",
    sent.length === 1 && Buffer.from(sent[0].contents).equals(Buffer.from(engineLof)), JSON.stringify(sent.map((f) => String(f.contents).slice(0, 30))));
  compiler.stop();
  FakeWorker.respond = null;
}

console.log("\na compile with nothing changed runs no engine, in this session or the next");
{
  const enc = new TextEncoder();
  const release = `BusyTeX, SHA-256 ${"a".repeat(64)}\n`;
  // SOURCE.txt names the build; the packs' list as everywhere here.
  const fetchWith = (source) => async (url) => /SOURCE\.txt$/.test(String(url))
    ? { ok: source !== null, text: async () => source } : packFetch(null)(url);
  const pdf = (n) => new Uint8Array([37, 80, 68, 70, n]);
  let compiles = 0;
  let answer = {};
  const respond = () => ({
    pdf: pdf(++compiles), log: "Output written on main.pdf (1 page, 5 bytes).", exit_code: 0, fixed_point: true,
    generated: { "main.aux": enc.encode("\\relax\n") }, ...answer
  });
  const project = new Map([
    ["main.tex", enc.encode("\\documentclass{book}\n\\begin{document}\\include{one}\\end{document}\n")],
    ["one.tex", enc.encode("One.\n")], ["refs.bib", enc.encode("@misc{x, title={X}}\n")]
  ]);
  // A branch session's project: no machine, no share.
  const source = {
    read: async ({ skip }) => {
      const paths = [...project.keys()].filter((path) => !skip(path)).sort();
      return { paths, files: new Map(paths.map((path) => [path, project.get(path)])) };
    },
    write: async () => {}
  };
  const store = memoryResultStore();
  const session = ({ from = store, build = release } = {}) => {
    const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl: fetchWith(build) });
    compiler.results = new KeptResults(from, { delayMs: 0 });
    return compiler;
  };
  const steps = [];
  let stamp = "mirror 1";
  const compile = async (compiler, options = {}) => {
    FakeWorker.respond = respond;
    steps.length = 0;
    const result = await compiler.compile(null, null, {
      job: "main", source, keep: { scope: "host/o/r#b", stamp: async () => stamp }, onStep: (e) => steps.push(e), ...options
    });
    FakeWorker.respond = null;
    await compiler.results.flush();
    return result;
  };
  const ran = async (compiler, options) => {
    const before = compiles;
    const result = await compile(compiler, options);
    return { runs: compiles - before, result };
  };

  const one = session();
  const first = await ran(one);
  eq("the first compile runs the engine", [first.runs, !!first.result.upToDate], [1, false]);
  const second = await ran(one);
  eq("the same sources again run none", [second.runs, second.result.upToDate, second.result.earlier], [0, true, false]);
  eq("and answer with the PDF that compile wrote", [...second.result.pdf], [...first.result.pdf]);
  eq("its log parsed, as a compile's", second.result.log.pages, 1);
  eq("the status bar says so", passSummary(second.result).label, "up to date");
  one.stop();

  const worker = FakeWorker.last;
  const two = session();
  const reopened = await ran(two);
  eq("a new session answers from this browser's copy", [reopened.runs, reopened.result.upToDate, reopened.result.earlier], [0, true, true]);
  check("without loading the engine", FakeWorker.last === worker && !two.started);
  eq("the same PDF", [...reopened.result.pdf], [...first.result.pdf]);

  project.set("one.tex", enc.encode("Two.\n"));
  const edited = await ran(two);
  const sent = () => FakeWorker.last.posted.filter((m) => m.main_tex_path).at(-1);
  eq("an edit, of the same length, runs it", [edited.runs, !!edited.result.upToDate], [1, false]);
  check("from the .aux the earlier session left", sent().files.some((f) => f.path === "main.aux") &&
    steps.some((e) => e.type === "kept" && e.files === 1));
  project.set("one.tex", enc.encode("One.\n"));
  eq("and so does undoing it: only the last compile's answer is kept", (await ran(two)).runs, 1);
  eq("which is then the answer", (await ran(two)).runs, 0);

  // What else decides the output.
  stamp = "mirror 2";
  eq("another TeX tree is another compile", (await ran(two)).runs, 1);
  stamp = null;
  eq("a tree that cannot be told apart is one every time", [(await ran(two)).runs, (await ran(two)).runs], [1, 1]);
  stamp = "mirror 2";
  await ran(two);
  eq("another engine is another compile", (await ran(two, { compiler: "xelatex" })).runs, 1);
  eq("a build output of this job in the project is not a source", (project.set("main.out", enc.encode("x")), (await ran(two)).runs), 0);
  project.delete("main.out");
  const chapter = await ran(two, { onlyPath: "one.tex" });
  eq("one chapter alone is never answered from the whole document's", [chapter.runs, chapter.result.only], [1, "one"]);
  await ran(two);
  const kept = await ran(session());
  eq("nor kept as it", [kept.runs, kept.result.only], [0, null]);

  two.forget("main");
  const clean = await ran(two);
  eq("Clean compiles", clean.runs, 1);
  check("from scratch", !sent().files.some((f) => f.path === "main.aux"));
  const cleaned = session();
  cleaned.forget("main");
  eq("in a new session too, whose copy is not read", [(await ran(cleaned)).runs, sent().files.some((f) => f.path === "main.aux")], [1, false]);

  // Compiles that owe something are not answers.
  const owing = async (name, change, options = {}) => {
    answer = change;
    project.set("one.tex", enc.encode(`${name}\n`));
    const compiler = session();
    await ran(compiler, options);
    const again = await ran(compiler, options);
    answer = {};
    return again.runs;
  };
  eq("a run that moved what it read is owed another", await owing("moved", { fixed_point: false }), 1);
  eq("a document with an error compiles again", await owing("error", { log: "! Undefined control sequence.\nl.2 \\x\nOutput written on main.pdf (1 page, 5 bytes)." }), 1);
  eq("so does one whose mirror did not answer", await owing("incomplete", {}, {
    tree: { incomplete: true, find: async () => new Map(), fonts: async () => new Map() } }), 1);
  answer = { exit_code: 1, log: "! Emergency stop.\n", pdf: null };
  project.set("one.tex", enc.encode("fatal\n"));
  await ran(session());
  answer = {};
  eq("a failed compile leaves nothing kept", store.map.size && [...store.map.keys()].some((key) => key.endsWith("pdftex_bibtex8")), false);

  // Whose results they are.
  const here = session();
  await ran(here);
  eq("another branch's are its own", (await ran(session(), { keep: { scope: "host/o/r#other", stamp: async () => stamp } })).runs, 1);
  const switched = await ran(here, { keep: { scope: "host/o/r#third", stamp: async () => stamp } });
  check("a branch switched to in one session starts from none of the last one's",
    switched.runs === 1 && !sent().files.some((f) => f.path === "main.aux"));
  const upgraded = await ran(session({ build: `SHA-256 ${"b".repeat(64)}` }));
  check("another build of the engine takes neither the answer nor the .aux",
    upgraded.runs === 1 && !sent().files.some((f) => f.path === "main.aux"));
  const broken = { get: async () => { throw new Error("blocked"); }, put: async () => { throw new Error("quota"); }, delete: async () => { throw new Error("blocked"); } };
  eq("a store that fails is a compile, not a failure", (await ran(session({ from: broken }))).runs, 1);

  // Stopped while the project is read, before the engine is loaded.
  const stopping = session();
  let stopped = null;
  const slow = { ...source, read: async (options) => { stopping.stop(); return source.read(options); } };
  project.set("one.tex", enc.encode("stopped\n"));
  await compile(stopping, { source: slow }).catch((err) => { stopped = err; });
  check("a Stop during the check stops the compile", !!stopped && stopped.cancelled === true && !stopping.started);
}
{
  // biber's .bcf is no TeX run's to read, so the runs' fixed point does not
  // speak for it: one the last run changed owes another compile.
  const enc = new TextEncoder();
  const project = new Map([["main.tex", enc.encode("\\documentclass{article}\n\\usepackage{biblatex}\n\\begin{document}\\cite{x}\\end{document}\n")],
    ["refs.bib", enc.encode("@misc{x, title={X}}\n")]]);
  const source = { read: async () => ({ paths: [...project.keys()], files: new Map(project) }), write: async () => {} };
  const fetchImpl = async (url) => /SOURCE\.txt$/.test(String(url)) ? { ok: true, text: async () => `SHA-256 ${"a".repeat(64)}` } : packFetch(null)(url);
  const trial = async (bcf, biber) => {
    let compiles = 0;
    FakeWorker.respond = () => {
      compiles++;
      FakeWorker.project = new Map([["main.bcf", bcf(compiles)]]);
      return { pdf: new Uint8Array([37]), log: "Output written on main.pdf (1 page, 1 bytes).", exit_code: 0, fixed_point: true,
        generated: { "main.aux": enc.encode("\\relax\n") } };
    };
    const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl });
    const options = { job: "main", source, biber: { run: biber }, keep: { scope: "s", stamp: async () => "t" } };
    await compiler.compile(null, null, options);
    const before = compiles;
    const result = await compiler.compile(null, null, options);
    FakeWorker.respond = null;
    FakeWorker.project = null;
    compiler.stop();
    return [compiles - before, !!result.upToDate];
  };
  const bbl = async () => ({ bbl: enc.encode("\\entry{x}\n"), output: "" });
  eq("a biblatex document whose .bcf settled is answered", await trial(() => enc.encode("<bcf/>"), bbl), [0, true]);
  eq("one whose .bcf still moves is not", (await trial((n) => enc.encode(`<bcf n="${n}"/>`), bbl))[1], false);
  eq("nor one whose biber failed", (await trial(() => enc.encode("<bcf/>"), async () => { throw new Error("no biber"); }))[1], false);
}
{
  // On the machine the outputs are files too: put back only when others are there.
  const enc = new TextEncoder();
  const disk = new Map([["/disk/project/main.tex", enc.encode("\\documentclass{article}\n\\begin{document}x\\end{document}\n")]]);
  const emulator = fakeEmulator();
  const guest = memoryGuest(disk, emulator);
  const fetchImpl = async (url) => /SOURCE\.txt$/.test(String(url)) ? { ok: true, text: async () => `SHA-256 ${"a".repeat(64)}` } : packFetch(null)(url);
  const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base, fetchImpl });
  FakeWorker.respond = () => ({ pdf: new Uint8Array([37, 1]), log: "Output written on main.pdf (1 page, 2 bytes).", exit_code: 0, fixed_point: true, generated: {} });
  const options = { job: "main", keep: { scope: "s", stamp: async () => "t" } };
  await compiler.compile(guest, emulator, options);
  const same = await compiler.compile(guest, emulator, options);
  eq("the disk that holds the PDF is not written", [same.upToDate, same.wrote], [true, false]);
  disk.set("/disk/project/main.pdf", new Uint8Array([37, 9]));
  const other = await compiler.compile(guest, emulator, options);
  eq("another engine's PDF there is replaced by the one shown", [other.upToDate, other.wrote, [...disk.get("/disk/project/main.pdf")]], [true, true, [37, 1]]);
  FakeWorker.respond = null;
  compiler.stop();
  eq("the machine's tree is known by its package databases",
     await treeStamp(async (command) => `${command}\ntree:120-17 688-18 \nrc=0`), "120-17 688-18");
  eq("and not at all when they cannot be read",
     await treeStamp(async (command) => `${command}\ntree:stat: can't stat '/x' \nrc=0`), null);
}
{
  const bytes = (...list) => new Uint8Array(list);
  const sign = (entries, context = {}) => sourcesSignature(new Map(entries), context);
  check("a signature is the files' and the context's",
    await sign([["a", bytes(1)], ["b", bytes(2)]]) === await sign([["b", bytes(2)], ["a", bytes(1)]]) &&
    await sign([["a", bytes(1)]]) !== await sign([["a", bytes(2)]]) &&
    await sign([["a", bytes(1)]]) !== await sign([["b", bytes(1)]]) &&
    await sign([["a", bytes(1)]]) !== await sign([["a", bytes(1)]], { engine: 1 }));
  eq("room is made for the newest, by count and by size", [
    overLimits([1, 2, 3].map((n) => ({ key: n, bytes: 1, savedAt: n })), { records: 2, bytes: 9 }),
    overLimits([1, 2, 3].map((n) => ({ key: n, bytes: 4, savedAt: n })), { records: 9, bytes: 9 })
  ], [[1], [1]]);
  const store = memoryResultStore();
  const results = new KeptResults(store, { delayMs: 60000 });
  const files = new Map([["main.aux", new Uint8Array([0, 1, 2, 3]).subarray(1, 3)]]);
  const answer = { pdf: new Uint8Array(ANSWER_BYTES + 1), synctex: null, logText: "", rawLog: "" };
  results.put("k", { files, project: new Map(), release: "r", signature: "s", answer });
  check("a compile while a write waits reads what is waiting", (await results.get("k")).files.size === 1 && !store.map.size);
  await results.flush();
  const written = store.map.get("k");
  check("a PDF too large to keep leaves the files alone", written.answer === null && written.signature === null && written.files.size === 1);
  eq("a file that was a view is kept without the buffer behind it", written.files.get("main.aux").buffer.byteLength, 2);
  results.put("k", { files, project: new Map() });
  await results.delete("k");
  await results.flush();
  eq("a removal takes the write that waited with it", store.map.size, 0);
}

console.log("\nstop on first error in the tab");
{
  // The pipeline runs pdfTeX with --halt-on-error and XeTeX without; with
  // `halt` on the runs' handle (set by the worker per compile), XeTeX's runs
  // get it too, and nothing else changes.
  const fs = {
    readdir: () => [".", ".."], stat: () => { throw new Error("none"); },
    isDir: () => false, isFile: () => false, readFile: () => { throw new Error("none"); }
  };
  const seen = [];
  const pipeline = {
    project_dir: "/p",
    _run_cmd(Module, FS, cmd) { seen.push(cmd.join(" ")); return { exit_code: 0, log: "" }; }
  };
  const runs = shapeRuns(pipeline);
  const run = (cmd) => pipeline._run_cmd(null, fs, cmd, [], "silent", "/p/main.log", "", "/p/main.aux", "", null, []);
  run(["xelatex", "-synctex=1", "--interaction=batchmode", "--no-pdf", "main.tex"]);
  runs.halt = true;
  run(["xelatex", "-synctex=1", "--interaction=batchmode", "--no-pdf", "main.tex"]);
  run(["pdflatex", "-synctex=1", "--interaction=batchmode", "--halt-on-error", "main.tex"]);
  run(["bibtex8", "--8bit", "main.aux"]);
  run(["xdvipdfmx", "-o", "main.pdf", "main.xdv"]);
  eq("off, XeTeX runs as the pipeline asks; on, it halts; pdfTeX is not given it twice; the tools are left alone", seen, [
    "xelatex -synctex=1 --interaction=batchmode --no-pdf main.tex",
    "xelatex --halt-on-error -synctex=1 --interaction=batchmode --no-pdf main.tex",
    "pdflatex -synctex=1 --interaction=batchmode --halt-on-error main.tex",
    "bibtex8 --8bit main.aux",
    "xdvipdfmx -o main.pdf main.xdv"
  ]);
  runs.reset();
  check("a compile's reset leaves the setting to the worker", runs.halt === true);

  // Off, pdfTeX and LuaHBTeX lose the pipeline's flag: with it, one error in
  // a pdfLaTeX document gave no PDF in the tab where XeLaTeX gave its pages.
  seen.length = 0;
  runs.halt = false;
  run(["pdflatex", "-synctex=1", "--interaction=batchmode", "--halt-on-error", "main.tex"]);
  run(["luahblatex", "-synctex=1", "--interaction=nonstopmode", "--halt-on-error", "--fmt", "x.fmt", "--nosocket", "main.tex"]);
  eq("off, pdfTeX and LuaHBTeX go on past an error as the machine's passes do", seen, [
    "pdflatex -synctex=1 --interaction=batchmode main.tex",
    "luahblatex -synctex=1 --interaction=nonstopmode --fmt x.fmt --nosocket main.tex"
  ]);
}

{
  // And a run that wrote its pages is not the compile's end. The pipeline
  // takes an error named on the terminal for a failure, and LuaHBTeX runs in
  // nonstopmode on every pass: one undefined command lost a PDF its log said
  // was written (measured in Chrome, 2 pages).
  const fs = {
    readdir: () => [".", ".."], stat: () => { throw new Error("none"); },
    isDir: () => false, isFile: () => false, readFile: () => { throw new Error("none"); }
  };
  const wrote = "! Undefined control sequence.\nl.4 \\nosuch\n\nOutput written on main.pdf (2 pages, 4927 bytes).\n";
  const fatal = "! Emergency stop.\n!  ==> Fatal error occurred, no output PDF file produced!\n";
  const answers = [wrote, fatal, wrote];
  const pipeline = { project_dir: "/p", _run_cmd: () => ({ exit_code: 1, log: answers.shift() }) };
  const runs = shapeRuns(pipeline);
  // Each run its own job, or the second would read what the first wrote
  // back and be left out as a repeat.
  let job = 0;
  const run = () => pipeline._run_cmd(null, fs, ["luahblatex", `--jobname=j${job++}`, "main.tex"], [], "silent", "/p/main.log", "", "/p/main.aux", "", null, []).exit_code;
  const off = [run(), run()];
  runs.halt = true;
  eq("off, a run that wrote pages goes on and one that wrote none fails; on, the error ends it",
     [...off, run()], [0, 1, 1]);
  check("pages are what a log says it wrote", wrotePages("Output written on \"my doc.pdf\" (1 page, 12 bytes).") &&
    !wrotePages("No pages of output.") && !wrotePages(""));
}

{
  // The page's request carries it to the worker, and a nested compile asks the same.
  const source = readFileSync(new URL("./tex/busytex.js", import.meta.url), "utf8");
  check("the request names halt_on_error from the compile's option", /halt_on_error: !!haltOnError/.test(source));
  check("and the other document of a cross-reference pair is compiled the same way",
        /this\.compile\(run, emulator, \{ job: dep, compiler, tree, biber, source, haltOnError, keep \}\)/.test(source));
  const worker = readFileSync(new URL("./tex/busytex-worker.js", import.meta.url), "utf8");
  check("the worker sets it on the runs per compile", /runs\.halt = !!data\.halt_on_error/.test(worker));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join(", ")); process.exit(1); }
