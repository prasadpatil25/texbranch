// The preamble's format in the tab: when it is made, when it is trusted.
//
// A format is a copy of what the preamble left in TeX's memory, and not all
// of a preamble is in TeX's memory. The journal sample's fails every run
// that loads it, the thesis's sets another number of pages without a word,
// one that puts a form in the PDF crashes the engine. So busytex-format.js uses none it has not
// checked on the very document, and this suite plays both sides over a fake
// filesystem: formats that are used, and every way one must not be.
//
//   node src/test-tex-busytex-format.mjs

import { deflateSync } from "node:zlib";
import { TabFormats, samePdf, pdfObjects, FORMAT_FOLDER } from "./tex/busytex-format.js";
import { HOLD } from "./tex/preamble.js";
import { shapeRuns } from "./tex/busytex-runs.js";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail ? `   [${detail}]` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const E = new TextEncoder();
const D = { decode: (bytes) => Buffer.from(bytes).toString("latin1") };
const latin = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

// -- PDFs as pdfTeX writes them ------------------------------------------------

function pdf({ label = "45", colour = 1, date = "20261222", text = "Hello", extra = "", font = "\x80\x81binary /F9 endobj" } = {}) {
  const stream = (head, body, flate = true) => {
    const bytes = flate ? D.decode(deflateSync(latin(body))) : body;
    return `<<\n${head}/Length ${bytes.length}      \n${flate ? "/Filter /FlateDecode\n" : ""}>>\nstream\n${bytes}\nendstream`;
  };
  const content = `${"0 g 0 G\n".repeat(colour)}BT\n/F${label} 10 Tf 1 2 Td [(${text})]TJ\nET\n`;
  const parts = [`<< /Type /Page /Contents 5 0 R /Resources 4 0 R >>\n`, `<< /Font << /F${label} 6 0 R >> >>\n`];
  const index = `3 0 4 ${parts[0].length} `;
  return latin("%PDF-1.5\n" + [
    `5 0 obj\n${stream("", content)}\nendobj`,
    `6 0 obj\n${stream("/Length1 9\n", font)}\nendobj`,
    ...(extra ? [`9 0 obj\n${extra}\nendobj`] : []),
    `7 0 obj\n${stream(`/Type /ObjStm\n/N 2\n/First ${index.length}\n`, index + parts.join(""))}\nendobj`,
    `8 0 obj\n<< /Producer (pdfTeX) /CreationDate (D:${date}) /ModDate (D:${date}) >>\nendobj`,
    `10 0 obj\n${stream("/Type /XRef\n", `${date}${label}`)}\nendobj`
  ].join("\n") + "\nstartxref\n");
}

console.log("two PDFs are the same document when their objects are");
eq("objects are found, in object streams too, whatever a font's bytes spell", [...(await pdfObjects(pdf())).keys()].sort(), [3, 4, 5, 6, 8]);
check("the same but for the date, the font labels and a colour set twice", await samePdf(pdf(), pdf({ label: "72", colour: 3, date: "20270101" })));
check("a letter of difference is another document", !(await samePdf(pdf(), pdf({ text: "Hallo" }))));
check("so is an object the other lacks: what a preamble wrote into the PDF", !(await samePdf(pdf({ extra: "<< /Type /XObject >>" }), pdf())));
check("and a font's own bytes", !(await samePdf(pdf(), pdf({ font: "other" }))));
check("no PDF is like no other", !(await samePdf(new Uint8Array(), new Uint8Array())) && !(await samePdf(pdf(), null)) && !(await samePdf(latin("junk"), latin("junk"))));

// -- an engine over a fake filesystem ------------------------------------------

const ROOT = "/project";
class FakeFs {
  constructor() { this.files = new Map(); this.dirs = new Set(["/", ROOT, "/tmp"]); }
  analyzePath(p) { return { exists: this.files.has(p) || this.dirs.has(p) }; }
  readFile(p, o) { if (!this.files.has(p)) throw new Error(`no ${p}`); const b = this.files.get(p); return o?.encoding === "utf8" ? new TextDecoder().decode(b) : b.slice(); }
  writeFile(p, b) { this.files.set(p, typeof b === "string" ? E.encode(b) : b.slice()); }
  unlink(p) { this.files.delete(p); }
  mkdir(p) { this.dirs.add(p); }
  readdir(d) {
    const at = d === "/" ? "/" : `${d}/`;
    return [".", "..", ...new Set([...this.files.keys(), ...this.dirs].filter((p) => p.startsWith(at) && p !== d).map((p) => p.slice(at.length).split("/")[0]))];
  }
  stat(p) { return { mode: this.dirs.has(p) ? 1 : 0, size: this.files.get(p)?.length ?? 0, mtime: new Date(0) }; }
  isDir(mode) { return mode === 1; }
  isFile(mode) { return mode === 0; }
}

const STOCK = "/texlive/pdflatex.fmt";
const COMMAND = ["pdflatex", "-synctex=1", "--interaction=nonstopmode", "--fmt", STOCK, "main.tex"];

/** An engine: each run takes time on `clock`, the preamble 1000 ms of it when it is read. */
function engine({ runMs = 200, preambleMs = 1000, dumps = true, broken = () => "", other = false, crashes = () => false } = {}) {
  const FS = new FakeFs();
  let Module = { FS, HEAPU8: new Uint8Array(16) };
  const e = { FS, clock: 0, ran: [] };
  const pipeline = {
    project_dir: ROOT, mem_header_size: 8, Module: Promise.resolve(Module), error_messages_fatal: [],
    _run_cmd(M, fs, cmd, errors, verbose, logPath, blg, auxPath, bbl, header, logs) {
      const fmt = cmd[cmd.indexOf("--fmt") + 1];
      if (cmd.includes("-ini")) {
        e.dumped = { cmd: cmd.join(" "), hold: fs.readFile(`${FORMAT_FOLDER}/hold.tex`, { encoding: "utf8" }) };
        e.ran.push("dump"); e.clock += preambleMs;
        if (dumps) fs.writeFile(`${FORMAT_FOLDER}/main.fmt`, "format");
        fs.writeFile(`${FORMAT_FOLDER}/main.fls`, `INPUT ${ROOT}/main.tex\nINPUT ${ROOT}/macros.sty\nINPUT /texlive/article.cls\n`);
        return { exit_code: 0, log: "" };
      }
      const loaded = fmt !== STOCK;
      // An engine that has crashed fails its next run too, whatever it is.
      if (M.dead || crashes(loaded, fs.readFile(`${ROOT}/main.tex`, { encoding: "utf8" }))) {
        e.ran.push(M.dead ? "dead" : "crash"); M.dead = true;
        throw new Error("memory access out of bounds");
      }
      e.ran.push(loaded ? "format" : "stock"); e.clock += runMs + (loaded ? 0 : preambleMs);
      const source = fs.readFile(`${ROOT}/main.tex`, { encoding: "utf8" });
      const error = source.includes("\\oops") ? "! Undefined control sequence.\n" : loaded ? broken(source) : "";
      fs.writeFile(`${ROOT}/main.aux`, `\\relax ${source.length}`);
      fs.writeFile(`${ROOT}/main.pdf`, pdf({ text: loaded && other ? "Other" : "Hello", label: loaded ? "72" : "45", date: String(e.clock) }));
      const log = `${error}Output written on main.pdf (1 page, 10 bytes).`;
      logs.push({ cmd: cmd.join(" "), log });
      return { exit_code: 0, log };
    },
    preload_data_packages_js: ["texlive-extra.js"], env: { A: 1 },
    async reload_module(env, dir, packs) { e.ran.push(`new engine: ${env.A} ${dir} ${packs}`); return (Module = { FS, HEAPU8: new Uint8Array(16) }); },
    // The pipeline's own: the sources written, the engine run until it settles.
    async compile(files) {
      const M = await this.Module;
      for (const file of files) FS.writeFile(`${ROOT}/${file.path}`, file.contents);
      for (let i = 0; i < 2; i++) this._run_cmd(M, FS, COMMAND, [], "silent", "main.log", "main.blg", "main.aux", "main.bbl", new Uint8Array(8), e.logs);
      return { pdf: FS.readFile(`${ROOT}/main.pdf`), exit_code: 0 };
    }
  };
  e.pipeline = pipeline;
  const formats = new TabFormats({ now: () => e.clock });
  const real = globalThis.performance.now;
  const runs = shapeRuns(pipeline, { formats });
  const names = () => new Set(["main.tex", "macros.sty"]);
  e.formats = formats;
  e.write = (body, preamble = "\\documentclass{article}\\usepackage{macros}") => FS.writeFile(`${ROOT}/main.tex`, `${preamble}\n\\begin{document}\n${body}\n\\end{document}`);
  FS.writeFile(`${ROOT}/macros.sty`, "one");
  e.logs = [];
  e.run = (cmd = COMMAND) => {
    performance.now = () => e.clock;
    try { runs.inputs = e.names || names(); return pipeline._run_cmd(Module, FS, cmd, [], "silent", "main.log", "main.blg", "main.aux", "main.bbl", new Uint8Array(8), e.logs); } finally { performance.now = real; }
  };
  // A compile: the sources as they are, run until it settles.
  e.compile = (...text) => { e.write(...text); e.ran.length = 0; runs.reset(); e.run(); e.run(); return e.ran.join(" "); };
  e.prepare = () => { e.ran.length = 0; performance.now = () => e.clock; return runs.prepare().finally(() => { performance.now = real; }); };
  e.runs = runs;
  // A whole compile, as the worker is asked for one.
  e.whole = (files) => { performance.now = () => e.clock; return pipeline.compile(files).finally(() => { performance.now = real; }); };
  return e;
}

console.log("a format is made after a compile, checked, and loaded by the next one");
{
  const e = engine();
  eq("the first compile reads the preamble", e.compile("one").includes("format"), false);
  const made = await e.prepare();
  eq("the preamble is dumped and the last run made again with it", [made.state, e.ran.join(" "), made.saves], ["ready", "dump format", 1000]);
  check("after what a format cannot keep has been held back", e.dumped.hold === HOLD &&
    e.dumped.cmd.includes(`&${STOCK.replace(".fmt", "")} \\input ${FORMAT_FOLDER}/hold.tex \\input mylatexformat.ltx main.tex`), e.dumped.cmd);
  eq("the PDF the compile left is left as it was", D.decode(e.FS.readFile(`${ROOT}/main.pdf`)).includes("/F72"), false);
  check("an edit of the body compiles with it", /^format( format)?$/.test(e.compile("two")), e.ran.join(" "));
  eq("made once: the next idle moment has nothing to do", [(await e.prepare()).state, e.ran.length], ["skipped", 0]);
  e.compile("two", "\\documentclass{article}\\usepackage{macros,tikz}");
  check("an edit of the preamble does not", !e.ran.includes("format"), e.ran.join(" "));
  eq("until its own is made", (await e.prepare()).state, "ready");
  e.FS.writeFile(`${ROOT}/macros.sty`, "two");
  e.compile("three", "\\documentclass{article}\\usepackage{macros,tikz}");
  check("nor does an edit of a file the preamble reads", !e.ran.includes("format"), e.ran.join(" "));
  await e.prepare();
  e.names = new Set(["main.tex", "macros.sty", "local.cfg"]);
  e.compile("four", "\\documentclass{article}\\usepackage{macros,tikz}");
  check("nor a file added to the project, which the preamble may ask after", !e.ran.includes("format"), e.ran.join(" "));
  e.names = null;
}
{
  const e = engine();
  e.compile("one"); await e.prepare();
  e.write("two"); e.ran.length = 0; e.runs.reset(); e.runs.clean = true; e.run();
  eq("a compile from scratch reads the preamble", e.ran, ["stock"]);
  e.runs.clean = false;
}

console.log("one that would change the document is refused, for good");
for (const [name, options] of [
  ["another PDF", { other: true }],
  ["an error the document has not", { broken: () => "! pdfTeX error (unknown color stack number 1).\n" }],
  ["no format at all", { dumps: false }],
  ["one that saves nothing", { preambleMs: 1 }]
]) {
  const e = engine(options);
  e.compile("one");
  const got = await e.prepare();
  e.compile("two");
  const again = await e.prepare();
  eq(name, [got.state, !!got.reason, e.formats.current, again.state, e.ran.length], ["refused", true, null, "skipped", 0]);
}
{
  const e = engine({ broken: (source) => (source.includes("later") ? "! Something only the format breaks.\n" : "") });
  e.compile("one"); await e.prepare();
  e.write("later"); e.ran.length = 0; e.logs.length = 0; e.runs.reset();
  const result = e.run();
  eq("an error in a run that loaded it is asked of the sources before it is shown", [e.ran, /^!/m.test(result.log), e.logs.length], [["format", "stock"], false, 1]);
  eq("and the format, being the cause, is dropped", e.formats.current, null);
}
{
  const e = engine();
  e.compile("one"); await e.prepare();
  e.write("\\oops"); e.ran.length = 0; e.runs.reset();
  const result = e.run();
  check("an error of the document's own is shown, and the format kept", /^! Undefined/m.test(result.log) && e.formats.current !== null, e.ran.join(" "));
}

console.log("an engine that crashes on what a format lost is replaced, and nobody sees it");
{
  // The live site's: the trial crashed, the preamble was not refused, and the
  // compile after it ran on the crashed engine and failed.
  const e = engine({ crashes: (loaded) => loaded });
  e.compile("one");
  const got = await e.prepare();
  eq("a trial that crashes refuses the preamble and takes a new engine", [got.state, got.crashed, e.ran],
     ["refused", true, ["dump", "crash", "new engine: 1 /project texlive-extra.js"]]);
  const M = await e.pipeline.Module;
  check("which the next compile runs on", !M.dead);
  e.compile("two");
  eq("and the preamble is not tried again", [(await e.prepare()).state, e.ran.length], ["skipped", 0]);
}
const source = (body) => [{ path: "main.tex", contents: `\\documentclass{article}\\usepackage{macros}\n\\begin{document}\n${body}\n\\end{document}` },
                          { path: "macros.sty", contents: "one" }];
{
  const e = engine({ crashes: (loaded, text) => loaded && text.includes("shading") });
  await e.whole(source("one"));
  eq("a format that worked on one body", (await e.prepare()).state, "ready");
  e.ran.length = 0;
  const result = await e.whole(source("a shading"));
  eq("and crashes on the next: the same compile again, on a new engine, from the sources", e.ran.slice(0, 3),
     ["crash", "new engine: 1 /project texlive-extra.js", "stock"]);
  eq("whose answer is the compile's, knowing its own files from what it wrote", [!!result.pdf, Object.keys(result.generated)], [true, ["main.aux"]]);
  eq("and the format is dropped", e.formats.current, null);
}
{
  const e = engine({ crashes: (loaded, text) => text.includes("bad") });
  let error = null;
  try { await e.whole(source("bad")); } catch (err) { error = err; }
  eq("a crash with no format loaded is the engine's own, and is said", [error && error.message, e.ran], ["memory access out of bounds", ["crash"]]);
}

console.log("and none is made where it would not help");
{
  const long = engine({ runMs: 9000 });
  long.compile("one");
  eq("a document whose runs are long", (await long.prepare()).reason, "its runs are long");
  const wrong = engine();
  wrong.compile("\\oops");
  eq("one with errors", (await wrong.prepare()).reason, "the document has errors");
  const none = engine();
  eq("before any compile", (await none.prepare()).state, "skipped");
  const xe = engine();
  xe.write("one"); xe.run(["xelatex", "--fmt", STOCK, "main.tex"]); xe.run(["xelatex", "--fmt", STOCK, "main.tex"]);
  eq("XeLaTeX, whose fonts a format cannot hold", (await xe.prepare()).state, "skipped");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
