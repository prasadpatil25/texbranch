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

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  driverFor, packUrls, workerUrl, extraUrl, extraPackUrl, isTextPath, isJobOutput,
  BusytexCompiler, ASSETS, EXTRA_FILES, EXTRA_PACK
} from "./tex/busytex.js";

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
eq("XeLaTeX is not a BusyTeX driver in this lane", driverFor("xelatex"), null);
eq("LuaLaTeX is not exposed here", driverFor("lualatex"), null);
eq("three packs are preloaded and catalogued", packs.length, 3);
check("the pack URLs are absolute .js files", packs.every((url) => url.startsWith("https://example.test/busytex/") && url.endsWith(".js")));
check("the worker lives beside the packs", workerUrl(base) === "https://example.test/busytex/busytex_worker.js");
check("the extras are served from extra/", extraUrl("IEEEtran.cls", new URL("extra/", base)) === "https://example.test/busytex/extra/IEEEtran.cls");
check("the font pack is served from extra/", extraPackUrl(new URL("extra/", base)) === `https://example.test/busytex/extra/${EXTRA_PACK}`);
check("the served assets end where profile/README say", ASSETS.href.endsWith("/spikes/tex/image/busytex/"));

eq("source files travel as text", isTextPath("main.tex"), true);
eq("font encodings travel as text", isTextPath("lato.enc"), true);
eq("a figure travels as bytes", isTextPath("images/jvt.jpg"), false);
eq("this job's aux is not an input", isJobOutput("main.aux", "main"), true);
eq("another document's aux is an input", isJobOutput("chapter.aux", "main"), false);
eq("the bibliography is an input", isJobOutput("main.bib", "main"), false);

check("both LPPL extras are tracked", EXTRA_FILES.every((name) =>
  existsSync(fileURLToPath(new URL(`../spikes/tex/busytex-extra/${name}`, import.meta.url)))));
const ieee = readFileSync(fileURLToPath(new URL("../spikes/tex/busytex-extra/IEEEtran.cls", import.meta.url)), "utf8");
check("the IEEE class is the measured 1.8b", ieee.includes("IEEEtran.cls 2015/08/26 version V1.8b"));
const algo = readFileSync(fileURLToPath(new URL("../spikes/tex/busytex-extra/algorithm2e.sty", import.meta.url)), "utf8");
check("the algorithm package is the image's 5.2", algo.includes("\\ProvidesPackage{algorithm2e}[2017/07/18 v5.2"));

/** A Worker that answers the init and compile messages without the engine. */
class FakeWorker {
  static last = null;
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
    queueMicrotask(() => this.onmessage?.({ data: {
      pdf: new Uint8Array([37, 80, 68, 70]),
      synctex: new Uint8Array([1, 2, 3]),
      log: "Output written on main.pdf (1 page, 4 bytes).",
      exit_code: 0,
      logs: []
    } }));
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

/** The command shapes src/tex/files.js builds, over an in-memory disk. */
function memoryGuest(disk, emulator) {
  const quoted = (command) => [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  return async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    const paths = quoted(bare);
    const reply = (code) => `${bare}\nrc=${code}`;
    if (/^find '.*' -type f > '\/mnt\//.test(bare)) {
      const [root, target] = paths;
      const listing = [...disk.keys()].filter((file) => file.startsWith(`${root}/`)).sort().join("\n");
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
}

const compiler = new BusytexCompiler({ WorkerImpl: FakeWorker, assets: base });
const worker = await compiler.load();
const init = FakeWorker.last.posted[0];
check("the worker is created beside the packs", FakeWorker.last.url === "https://example.test/busytex/busytex_worker.js");
eq("the init preloads all three packs", init.preload_data_packages_js, packs);
eq("the catalogue is the same three packs", init.data_packages_js, packs);
eq("no texmf layer is mounted", init.texmf_local, []);
check("the engine and wasm are named", init.busytex_js.endsWith("/busytex.js") && init.busytex_wasm.endsWith("/busytex.wasm"));
check("the worker resolves after initialized", worker === FakeWorker.last);
compiler.stop();
check("stop terminates the worker", FakeWorker.last.terminated === true);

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
    if (url.endsWith(`/${EXTRA_PACK}`)) return { ok: false, status: 404 };
    return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  };
  const compiler = new BusytexCompiler({
    WorkerImpl: FakeWorker, assets: base, extra: new URL("extra/", base), fetchImpl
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
  eq("the catalog travels with the compile", request.data_packages_js.length, 3);
  eq("the driver is pdftex+bibtex8", request.driver, "pdftex_bibtex8");
  eq("this job's PDF is not an input", names, ["IEEEtran.cls", "algorithm2e.sty", "fig.png", "main.tex"]);
  check("source travels as text and the figure as bytes",
    typeof request.files.find((file) => file.path === "main.tex").contents === "string" &&
    request.files.find((file) => file.path === "fig.png").contents instanceof Uint8Array);
  eq("the extras and the optional font pack are fetched from extra/", fetched.map((url) => url.split("/").pop()).sort(),
    ["IEEEtran.cls", "algorithm2e.sty", EXTRA_PACK].sort());
  check("the result is the WASM pdfLaTeX lane",
    result.backend === "busytex" && result.compiler === "wasm" && result.engine === "pdflatex");
  eq("the log parses one page with no errors", [result.log.pages, result.log.errors.length], [1, 0]);
  eq("the pass panel gets one row", result.passes.length, 1);
  check("the PDF and log are written back",
    disk.get("/disk/project/main.pdf")?.length === 4 && disk.has("/disk/project/main.log"));
  check("the extras, engine and pass were reported",
    ["extras", "engine", "pass"].every((type) => steps.some((step) => step.type === type)));
  compiler.stop();
  check("stop terminates the compile worker", FakeWorker.last.terminated === true);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join(", ")); process.exit(1); }
