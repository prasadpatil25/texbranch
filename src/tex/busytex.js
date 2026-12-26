// Compiling in the tab with pdfLaTeX, XeLaTeX and LuaLaTeX, through BusyTeX.
//
// Tectonic and the machine's pdfLaTeX disagreed on fqdoa's page 13 because
// microtype's automatic font expansion is a pdfTeX feature: Tectonic is XeTeX,
// and microtype-xetex.def says "Font expansion does not work with xetex"
// before it ignores the setup. BusyTeX is pdfTeX compiled to WebAssembly, so
// the document keeps the expansion. Measured on fqdoa against the machine's
// TeX Live 2024 PDF (pdfTeX 1.40.26), the BusyTeX build (TeX Live 2026,
// pdfTeX 1.40.29) writes the same 13 pages: every page's extracted text is
// identical, every sampled page's glyph positions agree to 0.00 pt, and the
// line counts and column bounds match on all 13.
//
// XeLaTeX runs here too (DRIVERS), where it ran on Tectonic. Compared in one
// headless Chrome on the same documents: Tectonic was 10-20 times faster on
// small ones (0.15-0.6 s against 2.7-3 s) and a 41 MB download against this
// release's pack, which the pdfLaTeX lane loads anyway; but its
// \XeTeXglyphname traps the engine, so fontawesome7 -- which reads every
// glyph's name as it loads -- crashed it, and the Inria poster with it, where
// BusyTeX's XeTeX compiled both (the poster in 22.6 s, no errors). And
// BusyTeX is TeX Live 2026, the machine's release, where Tectonic's bundle,
// addons and packs were older releases of their own: a pack's tcolorbox
// 6.10.0 refused the machine's 6.9.0 libraries. Its fontconfig finds a family
// its packs carry (TeX Gyre Termes, Latin Modern) by name; one whose files
// come from the project or the machine it does not see, and that family gets
// fontspec's per-family defaults file naming them (src/tex/opentype.js), as
// the Tectonic lane wrote them.
//
// LuaLaTeX runs here too: the release's engine has LuaHBTeX, and the pack
// the page loads carries its format (luahblatex.fmt) and luaotfload's font
// name database, built when the pack was (texmf-var/luatex-cache; neither is
// in texlive-extra.txt, which lists 7 of the pack's 23,883 files short).
// Measured in headless Chrome on the release: a plain document 1.7-2.0 s, a
// fontspec family found by name (TeX Gyre Termes) 2.1-2.8 s, and 2.9 s as a
// new session's first compile, so a session does not scan the fonts; two
// engine runs a compile, busytex-runs.js leaving the third out. A family
// from the project or the machine gets the same defaults file as under
// XeLaTeX: luaotfload's database does not know it either. The pipeline runs
// LuaHBTeX with --halt-on-error always, as it runs pdfTeX.
//
// The engine is not in this repository. The data packs are 636 MB unpacked
// (498 MB as the release tarball) and the wasm is another 32 MB; they live
// beside the TeX image, which is gitignored for the same reason. The page
// loads one of the three packs (PACKS below), 341 MB.
// `node spikes/tex/busytex.mjs` downloads and unpacks them; this module only
// knows where they are.
//
// The compile runs in BusyTeX's own worker. The engine is a synchronous WASM
// call that cannot be interrupted, and a 20-second compile on the page's
// thread would freeze the editor. The worker's protocol is the upstream one;
// the app gives it the project through the 9p helpers (src/tex/files.js)
// and writes the PDF, log and synctex back through them.
//
// A biblatex project whose first pass writes a .bcf is finished by the page's
// biber (src/tex/biber.js), as the machine lane is, not by BusyTeX's built-in
// biber: that one flattens a nested .bib path to its basename and leaves its
// working directory changed. The upstream worker reads only the whole
// project, so `busytex-worker.js` wraps it and adds a single-file read for the
// .bcf. Its .bbl is handed to a second compile with both bibtex and biber off;
// `biber: false` keeps the first pass from guessing at all.
//
// The TL2026 packs omit collection-publishers and collection-science, and they
// do not carry Lato from collection-fontsextra. What a document needs from
// those comes from the machine's own TeX tree (files.js treeFiles()), which is
// the same TeX Live release: before the compile, every package, class,
// bibliography style and database the project's sources ask for, and what
// those ask for in turn, that neither the packs (their own file list, beside
// them) nor the project carries; after it, any file the log still names as
// missing, and the compile again. A file the machine does not have yet its
// installer puts there, from its mirror, as a machine compile would; and a
// file of a font package brings the whole package, since its .fd files,
// metrics and fonts are named by no source (the page's tree, app/tex.js
// machineTree()). Lists kept in the repository did this first -- copies of
// IEEEtran.cls and the algorithm styles, and a tar of Lato and Font Awesome
// 5 from tracked APKs -- and each paper beyond them stopped at its first
// \usepackage they lacked. A project's own file of a name wins.
//
// Cross-document pointers (\Sref/\Mref): compile({ xref }) compiles the
// document whose labels this one reads first and hands its labels as the
// xref file (src/tex/xref.js plan()), as the machine's chain makes them.

import { readProject, readMany, apply } from "./files.js";
import { parse as parseLog, missingName } from "./log.js";
import { parseBytes as parseSynctex } from "./synctex.js";
import { texImports, texBiblatexStyles, texBabelLanguages, texFonts, familyFiles } from "./packages.js";
import { fontFace, familyFaces, fontspecFile, fontspecName } from "./opentype.js";
import { TEX_PROGRAMS } from "./busytex-runs.js";
import { keepStorage, prunePreloadCache, describeLoad, cacheNameFor } from "./busytex-cache.js";
import { sourcesSignature, RESULTS_VERSION } from "./busytex-results.js";
import { asset } from "./assets.js";
import { labelsFromAux, xrefFile } from "./xref.js";
import { chapterName, onlyChapter } from "./maindoc.js";

/**
 * Where spikes/tex/busytex.mjs puts the engine and packs: beside the app, or
 * on the asset host assets.json names (src/tex/assets.js).
 */
export const ASSETS = new URL(asset("../spikes/tex/image/busytex/"));

/**
 * The packs to preload and to offer to BusyTeX's package resolver.
 *
 * Only texlive-extra. The release's three packs are tiers, not parts: every
 * path in texlive-basic (7,185 files) and texlive-recommended (13,236) is
 * also in texlive-extra, so preloading all three held 635 MB for extra's
 * 341 MB of files -- downloaded, stored in IndexedDB by the packs' own
 * preload cache, and read back into the worker in every session. Of the
 * shared paths, only each tier's generated files differ even in size (ls-R,
 * the updmap maps, the formats: 13 in basic, 27 in recommended), and extra's
 * are the complete ones. Which copy a compile saw was a race: LZ4's
 * createNode heads the name's hash chain, so the pack whose data landed last
 * won, which with extra the largest was nearly always extra -- now always.
 * src/test-tex-busytex.mjs checks the containment against the unpacked
 * release when it is present.
 */
export const PACKS = ["texlive-extra.js"];

/** Compiler names this lane runs, and the BusyTeX driver each selects. */
export const DRIVERS = { pdflatex: "pdftex_bibtex8", xelatex: "xetex_bibtex8_dvipdfmx", lualatex: "luahbtex_bibtex8" };

/** Files whose tables say which face of which family they are. */
const FACE_FILE = /\.(?:otf|ttf)$/i;

/** A font named as a file, which fontspec loads by its name; a family is anything else. */
const FONT_FILE = /\.(?:otf|ttf|ttc|dfont|pfb|pfa|afm)$/i;

/**
 * The file list of a pack, as the release ships it beside the pack
 * (texlive-extra.txt: one path a line). What a pack carries is what a
 * compile does not ask the machine for.
 */
export function packListUrl(pack, assets = ASSETS) {
  return new URL(pack.replace(/\.js$/, ".txt"), assets).href;
}

/** How many rounds a compile follows what fetched files load, and retries what its log says is missing. */
const TREE_ROUNDS = 8;
const MISSING_ROUNDS = 3;

/**
 * What a source asks TeX to load, as the files that would satisfy each ask:
 * a package or class (texImports(): `name.sty` or `name.cls`, whichever
 * exists), a \LoadClass, the style a \bibliographystyle names, the
 * databases a \bibliography names, the .bbx/.cbx of a biblatex style its
 * options name (texBiblatexStyles()), and a TikZ library as its code file.
 * A line with \IfFileExists is left out --
 * its load is the source's own fallback, altacv.cls's simpleicons -- and so
 * is one that defines a macro, whose loads run only when the macro does
 * (IEEEtran's newtxmath, for its comsoc option alone). Asking for too much
 * costs a lookup; what this misses the log names, and the compile asks then.
 *
 * @param {string} text a .tex, .sty or .cls source
 * @returns {string[][]} each ask's acceptable files, e.g. [["algorithm.sty", "algorithm.cls"]]
 */
export function texNeeds(text) {
  const lines = String(text).split("\n")
    .filter((line) => !/\\IfFileExists|\\def\b|\\(?:re)?newcommand|\\providecommand|\\DeclareRobustCommand/.test(line));
  const code = lines.join("\n").replace(/(^|[^\\])%.*$/gm, "$1");
  const needs = texImports(code).map((name) => [`${name}.sty`, `${name}.cls`]);
  for (const m of code.matchAll(/\\LoadClass(?:WithOptions)?\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g)) needs.push([`${m[1].trim()}.cls`]);
  for (const m of code.matchAll(/\\bibliographystyle\s*\{([^}]+)\}/g)) needs.push([`${m[1].trim()}.bst`]);
  for (const m of code.matchAll(/\\bibliography\s*\{([^}]+)\}/g)) {
    for (const name of m[1].split(",")) if (name.trim()) needs.push([`${name.trim().replace(/\.bib$/i, "")}.bib`]);
  }
  // A biblatex style's files, from its options (texBiblatexStyles()).
  for (const file of texBiblatexStyles(code)) needs.push([file]);
  // A babel language's definition file (texBabelLanguages()): spanish.ldf.
  for (const file of texBabelLanguages(code)) needs.push([file]);
  // A TikZ library is its code file, and a package may load one itself:
  // quantikz.sty asks for quantikz2, whose file no source names. The page
  // fetched the package but not the library, and the compile stopped with
  // "I did not find the tikz library 'quantikz2'" and no PDF.
  for (const m of code.matchAll(/\\usetikzlibrary\s*\{([^}]+)\}/g)) {
    for (const name of m[1].split(",")) {
      const library = name.trim();
      if (library) needs.push([`tikzlibrary${library}.code.tex`, `pgflibrary${library}.code.tex`,
        `tikzlibrary${library}.tex`]);
    }
  }
  // A name made by a macro (\bibliography{\jobname}, the benchmark's
  // filecontents database) is no file a lookup can find.
  return needs.filter((files) => !files.some((file) => file.includes("\\")));
}

/** Build artifacts from this job never travel back into the engine. */
const JOB_OUTPUTS = /\.(?:pdf|log|xdv|synctex\.gz|fls|fdb_latexmk|aux|out|toc|bcf)$/i;

/**
 * Source-like files travel as strings, because BusyTeX reads the main file as
 * text to find \usepackage names; everything else travels as bytes, so a
 * figure or a font is never re-encoded.
 */
const TEXT = /\.(?:tex|sty|cls|bib|bbl|bst|dat|cfg|def|clo|fd|map|enc|aux|toc|out|ltx|txt|md|json|csv|tsv|py|sh|xml|xmpi)$/i;

export function driverFor(compiler) {
  return DRIVERS[compiler] ?? null;
}

export function packUrls(assets = ASSETS) {
  return PACKS.map((name) => new URL(name, assets).href);
}

export function workerUrl(assets = ASSETS) {
  // The page's worker is a thin wrapper (busytex-worker.js): it loads the
  // upstream worker from the assets and adds a single-file read, so the .bcf
  // can go to biber without copying the whole project out of the engine.
  const upstream = new URL("busytex_worker.js", assets).href;
  const wrapper = new URL("busytex-worker.js", import.meta.url).href;
  return `${wrapper}?worker=${encodeURIComponent(upstream)}`;
}

export function isTextPath(path) {
  return TEXT.test(path);
}

/**
 * A digest of a project's files but those `leave` names: path and bytes,
 * FNV-1a over both. It tells "the same sources as last time" apart, no more.
 */
export function projectSignature(project, leave = () => false) {
  let hash = 0x811c9dc5;
  let count = 0;
  const mix = (byte) => { hash ^= byte; hash = Math.imul(hash, 0x01000193) >>> 0; };
  const encoder = new TextEncoder();
  for (const path of [...project.keys()].sort()) {
    if (leave(path)) continue;
    count++;
    for (const byte of encoder.encode(path)) mix(byte);
    mix(0);
    const bytes = project.get(path);
    for (let i = 0; i < bytes.length; i++) mix(bytes[i]);
    mix(0xff);
  }
  return `${count}:${hash.toString(16)}`;
}

export function isJobOutput(path, job) {
  return JOB_OUTPUTS.test(path) && path.startsWith(`${job}.`);
}

/**
 * The TeX log in what BusyTeX hands back: the LOG of the last engine run.
 *
 * BusyTeX's `log` is every run's record in a row -- `$ <command>`, its exit
 * code, then TEXMFLOG, MISSFONTLOG, LOG, STDOUT and STDERR sections, `==`
 * between them and `======` after -- and the transcript was in it twice:
 * pdfTeX's last pass runs in nonstopmode, whose terminal output is the log
 * again, and xdvipdfmx's record reads the TeX log as its own. Parsed whole,
 * every error, warning and undefined citation counted twice in the panel
 * and the status line. The engine's own LOG is the transcript the machine
 * lane reads; a run that wrote none gives its STDOUT. Text that is not
 * BusyTeX's record is taken as it is.
 *
 * @param {string} text BusyTeX's `log`
 * @returns {string}
 */
export function texLogOf(text) {
  const all = String(text ?? "");
  let found = null;
  for (const entry of all.split(/\n======(?:\n|$)/)) {
    const record = entry.replace(/^\s+/, "");
    const command = record.match(/^\$ (\S+)/);
    if (!command || !TEX_PROGRAMS.has(command[1])) continue;
    const log = logSection(record, "LOG");
    found = log.trim() ? log : logSection(record, "STDOUT");
  }
  return found === null ? all : found;
}

/** Whether two byte arrays hold the same bytes. */
function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A compile's outputs, as the project holds them. */
function outputsOf(job, { pdf, logText, synctex }) {
  const outputs = [];
  if (pdf) outputs.push({ path: `${job}.pdf`, bytes: pdf });
  if (logText) outputs.push({ path: `${job}.log`, bytes: new TextEncoder().encode(logText) });
  if (synctex) outputs.push({ path: `${job}.synctex.gz`, bytes: synctex });
  return outputs;
}

/** One section of a run's record in BusyTeX's `log`, or "". */
function logSection(record, name) {
  const at = record.indexOf(`\n${name}:\n`);
  if (at < 0) return "";
  const from = at + name.length + 3;
  const end = record.indexOf("\n==\n", from);
  return record.slice(from, end < 0 ? undefined : end);
}

/**
 * One BusyTeX worker per tab, started on the first pdfLaTeX compile.
 *
 * The class exists (rather than module state) so the tests can exercise the
 * URL and file rules without a browser; the app uses the shared instance.
 */
export class BusytexCompiler {
  constructor({
    assets = ASSETS,
    WorkerImpl = globalThis.Worker,
    fetchImpl = globalThis.fetch,
    formatDelayMs = null
  } = {}) {
    this.assets = assets instanceof URL ? assets : new URL(assets, import.meta.url);
    this.WorkerImpl = WorkerImpl;
    this.fetch = fetchImpl ? fetchImpl.bind(globalThis) : null;
    this._worker = null;
    this._ready = null;
    this._rejectLoad = null;
    this._pending = null;
    // What the packs carry, by file name (packNames()), and the files this
    // session took from the machine's tree, by name -- a font package's
    // metrics and fonts among them, which no source names, so every compile
    // is handed them all again. The tree does not change under a session
    // but for an install, which adds names.
    this._packNames = null;
    this._tree = new Map();
    this._prints = [];
    this._lastPercent = -1;
    this._generation = 0;
    this._readId = 0;
    // What each job's last good compile wrote that a pass reads back, per
    // engine: handed to its next compile (compile()).
    this._carried = new Map();
    // And its answer, when it owed nothing: the signature of what it read and
    // its outputs, the same for the same sources (busytex-results.js). The
    // page's store of both for later sessions is `results`, or null.
    this._answers = new Map();
    this.results = null;
    this._scope = null;
    this._release = null;
    this._stops = 0;
    // How long after a compile its preamble is made a format for the next
    // (busytex-format.js), or null for never; and the jobs forget() named,
    // whose next compile reads everything.
    this._formatDelay = formatDelayMs;
    this._formatTimer = null;
    this._scratch = new Set();
    // Each document compiled for another's pointers: the signature of the
    // sources it was compiled from, and its labels (compile()'s `xref`).
    this._xref = new Map();
    // The service worker's endpoint for mid-run requests (remote.js), set by
    // the page once registerRemote() answers; null sends none.
    this.remoteEndpoint = null;
  }

  /** Forget what a job's last compiles left to carry (Clean: from scratch). */
  forget(job) {
    this._xref.clear();
    this._scratch.add(job);
    for (const kept of [this._carried, this._answers]) {
      for (const key of [...kept.keys()]) if (key.startsWith(`${job}\n`)) kept.delete(key);
    }
  }

  /** The assets' build, by SOURCE.txt's digest, once a session; null when it cannot be read. */
  async _assetRelease() {
    if (!this._release && this.fetch) {
      this._release = await this.fetch(new URL("SOURCE.txt", this.assets).href, { cache: "no-cache" })
        .then(async (response) => response.ok ? cacheNameFor(await response.text()) : null, () => null);
    }
    return this._release;
  }

  /**
   * The signature of what a compile would read (busytex-results.js), or null
   * when it cannot be told: the project's files but this job's outputs and
   * what is made here for its pointers (each other document's outputs, the
   * xref files), the engine and its release, and the TeX tree as `keep.stamp`
   * says it is.
   */
  async _signature(project, { job, driver, xref, keep }) {
    try {
      const [release, stamp] = await Promise.all([this._assetRelease(), keep.stamp()]);
      if (!release || !stamp) return null;
      const made = new Set(xref.map((entry) => entry.file));
      const jobs = [job, ...new Set(xref.map((entry) => entry.job))];
      return await sourcesSignature(project, { version: RESULTS_VERSION, release, stamp, job, driver, xref, remote: !!this.remoteEndpoint },
        (path) => made.has(path) || jobs.some((name) => isJobOutput(path, name)));
    } catch (err) {
      if (err.cancelled) throw err;
      return null;
    }
  }

  /**
   * A kept answer as compile()'s result. The machine's disk is given the
   * outputs when it holds others: another engine's, or an older compile's.
   */
  async _answer(run, emulator, { job, compiler, answer, source, earlier, started }) {
    const outputs = outputsOf(job, answer);
    let wrote = false;
    if (!source) {
      const disk = await readMany(run, emulator, [`${job}.pdf`]);
      if (!sameBytes(disk.get(`${job}.pdf`), answer.pdf)) {
        await apply(run, emulator, { writes: outputs });
        wrote = true;
      }
    }
    return {
      job, compiler: "wasm", backend: "busytex", engine: compiler, passes: [],
      rawLog: answer.rawLog, fromTree: answer.fromTree, fonts: answer.fonts, only: null,
      bibtex: null, convert: null, installs: [], xrefs: [], tools: [],
      log: parseLog(answer.logText), pdf: answer.pdf, dvi: null,
      synctex: answer.synctex ? await parseSynctex(answer.synctex).catch(() => null) : null,
      stale: false, converged: true, upToDate: true,
      // From a session before this one, and whether the disk was written.
      earlier, wrote, totalMs: Date.now() - started
    };
  }

  /** Whether the packs are loaded or loading: a load() now would start nothing. */
  get started() {
    return this._ready !== null;
  }

  load(onStep = () => {}) {
    if (!this._ready) {
      const ready = this._start(onStep);
      this._ready = ready;
      ready.catch(() => {
        if (this._ready === ready) this._ready = null;
      });
    }
    return this._ready;
  }

  _start(onStep) {
    if (!this.WorkerImpl) {
      return Promise.reject(new Error("BusyTeX needs a Web Worker, which this environment does not have"));
    }
    this._lastPercent = -1;
    // What this load took from the network: the packs' bytes (their loader's
    // progress, which only a download prints) and the cache's counts for the
    // other files (the worker's asset_cache message).
    this._packBytes = 0;
    const startedAt = Date.now();
    let assets = null;
    const generation = ++this._generation;
    const worker = new this.WorkerImpl(workerUrl(this.assets));
    this._worker = worker;
    const packs = packUrls(this.assets);
    return new Promise((resolve, reject) => {
      let settled = false;
      let idle = null;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        this._rejectLoad = null;
        worker.terminate();
        if (this._worker === worker) this._worker = null;
        if (this._generation === generation) this._ready = null;
        reject(err);
      };
      const alive = () => {
        clearTimeout(idle);
        idle = setTimeout(() => fail(new Error(
          `BusyTeX stopped answering while loading its packs; are they in ${this.assets.href}? ` +
          "Run node spikes/tex/busytex.mjs and serve the page again."
        )), 120000);
      };
      alive();
      this._rejectLoad = fail;
      worker.onerror = (event) => {
        event?.preventDefault?.();
        fail(new Error(
          `the BusyTeX worker could not load; check ${this.assets.href} ` +
          "(node spikes/tex/busytex.mjs), then reload the page"
        ));
      };
      worker.onmessage = ({ data }) => {
        if (data.print) {
          alive();
          this._progress(data.print, onStep);
          return;
        }
        if (data.asset_cache) {
          assets = data.asset_cache;
          return;
        }
        if (data.initialized) {
          settled = true;
          clearTimeout(idle);
          this._rejectLoad = null;
          worker.onmessage = null;
          resolve(worker);
          this._settle({ ms: Date.now() - startedAt, packBytes: this._packBytes, assets }, onStep);
          return;
        }
        if (data.exception) fail(new Error(data.exception));
      };
      worker.postMessage({
        busytex_js: new URL("busytex.js", this.assets).href,
        busytex_wasm: new URL("busytex.wasm", this.assets).href,
        biber_js: new URL("biber.js", this.assets).href,
        biber_wasm: new URL("biber.wasm", this.assets).href,
        biber_data: new URL("biber.data", this.assets).href,
        preload_data_packages_js: packs,
        data_packages_js: packs,
        texmf_local: [],
        preload: true
      });
    });
  }

  /**
   * After a load: ask for storage the browser does not evict, remove stale
   * copies from the packs' IndexedDB (busytex-cache.js), and say where
   * BusyTeX came from. Behind the load, never in its way: `lastLoad` and a
   * "ready" step carry the answer.
   */
  async _settle(load, onStep) {
    if (typeof indexedDB !== "undefined") {
      const keep = [...PACKS.map((p) => p.replace(/\.js$/, ".data")), "biber.data"];
      load.pruned = (await prunePreloadCache({ keep })).packs;
    }
    load.persisted = typeof navigator !== "undefined" && navigator.storage ? await keepStorage(navigator.storage) : null;
    this.lastLoad = load;
    try { onStep({ type: "ready", load, summary: describeLoad(load) }); } catch { /* a listener's failure is its own */ }
  }

  /** Download progress from the pack loader's ("Preparing data... (x/y)"). */
  _progress(message, onStep) {
    const match = /\((\d+)\/(\d+)\)/.exec(String(message));
    if (!match) return;
    const loaded = Number(match[1]);
    const total = Number(match[2]);
    // The same print is used for "n of 3 packs" while the module starts; the
    // byte totals are far larger, and only those mean anything to the user.
    if (!total || total < 10000) return;
    // Only a download prints byte counts: a pack read from IndexedDB does not.
    this._packBytes = Math.max(this._packBytes, total);
    const percent = Math.floor((loaded / total) * 100);
    if (percent < this._lastPercent + 5 && percent !== 100) return;
    this._lastPercent = percent;
    onStep({ type: "asset", loaded, total, percent });
  }

  _compile(worker, request, onStep) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let idle = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        this._pending = null;
        worker.onmessage = null;
        worker.onerror = null;
        fn(value);
      };
      const fail = (err) => finish(reject, err);
      // The engine failing, not the document: marked, so the page compiles
      // the document on the machine instead (app/tex.js runCompile()).
      const crash = (message, reason) => {
        const err = new Error(message);
        err.engineCrashed = true;
        err.reason = reason;
        fail(err);
      };
      const alive = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          worker.terminate();
          if (this._worker === worker) this._worker = null;
          this._ready = null;
          crash("BusyTeX stopped answering during the compile", "no answer for ten minutes");
        }, 600000);
      };
      alive();
      this._pending = { reject: fail };
      const discard = () => {
        worker.terminate();
        if (this._worker === worker) this._worker = null;
        this._ready = null;
      };
      worker.onerror = (event) => {
        event?.preventDefault?.();
        discard();
        crash("the BusyTeX worker crashed during the compile", (event && event.message) || "the worker crashed");
      };
      worker.onmessage = ({ data }) => {
        if (data.print) {
          alive();
          this._prints.push(String(data.print));
          if (this._prints.length > 40) this._prints.shift();
          return;
        }
        if (data.exception) {
          const message = data.exception + (this._prints.length ? `\n${this._prints.slice(-8).join("\n")}` : "");
          // The pipeline catches its own errors, so the module may now hold a
          // half-written run; the next compile starts a clean worker instead.
          discard();
          crash(message, String(data.exception).split("\n")[0]);
          return;
        }
        if ("pdf" in data || "exit_code" in data || "log" in data) finish(resolve, data);
      };
      worker.postMessage(request);
    });
  }

  /** The preamble's format, once nobody has compiled for a moment. */
  _formatLater(compiler, onStep) {
    if (this._formatDelay === null || compiler !== "pdflatex") return;
    clearTimeout(this._formatTimer);
    this._formatTimer = setTimeout(() => {
      this._formatTimer = null;
      this._prepareFormat(onStep);
    }, this._formatDelay);
  }

  /**
   * Ask the worker for the last compile's preamble as a format, while no
   * compile runs. Its answer is only news: a compile started meanwhile takes
   * the worker's messages for itself, and the format is there all the same.
   */
  _prepareFormat(onStep) {
    const worker = this._worker;
    if (!worker || this._pending) return;
    const id = ++this._readId;
    worker.onmessage = ({ data }) => {
      if (!data || data.request_id !== id || !data.format) return;
      worker.onmessage = null;
      try { onStep({ type: "format", ...data.format }); } catch { /* a listener's failure is its own */ }
    };
    // A crash here is no compile's: the next one starts a fresh worker, and
    // does not ask for this again.
    worker.onerror = (event) => {
      event?.preventDefault?.();
      worker.terminate();
      this._formatDelay = null;
      if (this._worker === worker) { this._worker = null; this._ready = null; }
    };
    worker.postMessage({ prepare_format: true, request_id: id });
  }

  /**
   * One file from the worker's project filesystem, or null when it is not
   * there. The wrapper worker adds this single-file read; the upstream one
   * only exposes a walk of the whole project. A request the wrapper cannot
   * answer is an engine-level failure, so the page can fall back to the
   * machine rather than silently dropping a .bcf.
   */
  _readProjectFile(worker, path) {
    return new Promise((resolve, reject) => {
      const id = ++this._readId;
      let settled = false;
      let idle = null;
      const pending = { reject: (err) => finish(reject, err) };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(idle);
        if (this._pending === pending) this._pending = null;
        worker.onmessage = null;
        worker.onerror = null;
        fn(value);
      };
      const fail = (err) => finish(reject, err);
      const alive = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          worker.terminate();
          if (this._worker === worker) this._worker = null;
          this._ready = null;
          const err = new Error("BusyTeX stopped answering while returning its .bcf");
          err.engineCrashed = true;
          err.reason = "no answer for thirty seconds";
          fail(err);
        }, 30000);
      };
      worker.onerror = (event) => {
        event?.preventDefault?.();
        worker.terminate();
        if (this._worker === worker) this._worker = null;
        this._ready = null;
        const err = new Error("the BusyTeX worker crashed while returning its .bcf");
        err.engineCrashed = true;
        err.reason = (event && event.message) || "the worker crashed";
        fail(err);
      };
      worker.onmessage = ({ data }) => {
        if (!data || data.request_id !== id) return;
        if (data.error) {
          const err = new Error(data.error);
          err.engineCrashed = true;
          err.reason = data.error;
          fail(err);
          return;
        }
        finish(resolve, data.contents ?? null);
      };
      this._pending = pending;
      alive();
      worker.postMessage({ read_project_file: path, request_id: id });
    });
  }

  /**
   * Every file name the packs carry, from the lists the release ships beside
   * them, once a session; null when a list cannot be read, and then nothing
   * is asked of the machine before a compile -- only what the log names
   * after one. A failure is not kept, so the next compile tries again.
   */
  packNames() {
    if (!this._packNames) {
      const pending = (async () => {
        if (!this.fetch) return null;
        const names = new Set();
        for (const pack of PACKS) {
          const response = await this.fetch(packListUrl(pack, this.assets));
          if (!response.ok) return null;
          for (const line of (await response.text()).split(/\r?\n/)) {
            const name = line.slice(line.lastIndexOf("/") + 1).trim();
            if (name) names.add(name);
          }
        }
        return names;
      })();
      this._packNames = pending;
      pending.then((names) => { if (!names && this._packNames === pending) this._packNames = null; },
        () => { if (this._packNames === pending) this._packNames = null; });
    }
    return this._packNames;
  }

  /**
   * Files from the machine's tree (`tree.find`, files.js treeFiles() in the
   * page), kept for the session: a name found once is not asked again, and a
   * name not found is asked again next time -- an install may have put it
   * there since.
   */
  async _fromTree(names, tree) {
    const found = new Map();
    const ask = [];
    for (const name of names) {
      if (this._tree.has(name)) found.set(name, this._tree.get(name));
      else ask.push(name);
    }
    if (ask.length) {
      for (const [name, bytes] of await tree.find(ask)) {
        this._tree.set(name, bytes);
        found.set(name, bytes);
      }
    }
    return found;
  }

  /**
   * A family's font files from the machine (`tree.fonts`, the page's
   * familyFiles() over the owner map), kept for the session with the rest of
   * what the tree gave, so a later compile finds the family's faces among
   * them and asks nothing.
   */
  async _fontsFromTree(families, tree) {
    const found = await tree.fonts(families);
    for (const [name, bytes] of found) this._tree.set(name, bytes);
    return found;
  }

  /**
   * Compile the project the machine holds and write the artifacts back.
   *
   * The contract the app's compile lanes share: a result with
   * the parsed log, the PDF bytes, the parsed synctex, and pass fields the
   * panel reads. BusyTeX runs its own passes and bibtex internally, so the
   * panel shows one row for the whole run.
   *
   * `tree` is the machine's TeX tree, `{ find(names) -> Map<name, bytes> }`,
   * for the files the packs lack (header); without one, a document needing
   * such a file fails on it, as it always did.
   *
   * `biber` is the page's biber runner (src/tex/biber.js). A .bcf the first
   * compile writes -- not a source string that says backend=biber -- selects
   * it: the .bcf and the project's .bib files go to the runner, its .bbl joins
   * the next compile, and BusyTeX's own (path-flattening) biber stays off.
   * Without a .bcf the run is unchanged, so a classic \bibliography still
   * gets bibtex8 and a document without citations pays nothing.
   */
  //
  // `source` is where the project is read from and the outputs go: the
  // machine's /project by default (readProject(), apply()), or, with no
  // machine running, the page's copy of the branch's files
  // (`{ read({ skip }) -> { paths, files }, write(writes) }`, app/tex.js).
  //
  // `haltOnError`: stop each engine run at its first error. BusyTeX's
  // pipeline already runs pdfTeX and LuaHBTeX with --halt-on-error and XeTeX
  // without; this asks the worker to add it to XeTeX's (busytex-runs.js
  // shapeRuns()).
  //
  // `keep`: `{ scope, stamp() }`, for a compile whose results are kept
  // (busytex-results.js) -- the project they belong to, and what tells one
  // state of the TeX tree from another, null when that cannot be said. With
  // it, sources that are as the last good compile read them are answered
  // with that compile's outputs (`upToDate`), before the engine is loaded.
  async compile(run, emulator, { job, compiler = "pdflatex", onStep = () => {}, tree = null, biber = null, source = null, xref = [], haltOnError = false, onlyPath = null, keep = null } = {}) {
    if (!job) throw new Error("a job name is required");
    const driver = driverFor(compiler);
    if (!driver) {
      throw new Error(`BusyTeX does not run ${JSON.stringify(compiler)}; it runs ${Object.keys(DRIVERS).join(", ")}`);
    }
    const formatOwed = this._formatTimer !== null;
    clearTimeout(this._formatTimer);
    this._formatTimer = null;
    const fromScratch = this._scratch.delete(job);
    const asked = Date.now();
    const stops = this._stops;

    // Only what changed since the last compile crosses the share (readProject).
    const skip = (path) => isJobOutput(path, job);
    const { paths, files: project } = source ? await source.read({ skip }) : await readProject(run, emulator, { skip });

    // What was carried and answered belongs to one project: the classic page
    // can switch branches in a session.
    if (keep && keep.scope !== this._scope) {
      if (this._scope !== null) { this._carried.clear(); this._answers.clear(); this._xref.clear(); }
      this._scope = keep.scope;
    }
    const carryKey = `${job}\n${driver}`;
    const storeKey = keep && this.results ? `${keep.scope}\n${carryKey}` : null;
    // One chapter alone is no answer for the document, nor kept as one.
    const mainBytes = project.get(`${job}.tex`);
    const chapter = onlyPath && mainBytes ? chapterName(new TextDecoder().decode(mainBytes), onlyPath) : null;
    const signature = keep && mainBytes && !chapter
      ? await this._signature(project, { job, driver, xref, keep }) : null;
    if (storeKey && fromScratch) await this.results.delete(storeKey);
    else if (storeKey && !this._carried.has(carryKey)) {
      const record = await this.results.get(storeKey);
      // Another build's .aux is another LaTeX's.
      if (record && record.release && record.release === await this._assetRelease()) {
        this._carried.set(carryKey, { files: record.files, project: record.project, earlier: true });
        if (record.answer) this._answers.set(carryKey, { signature: record.signature, answer: record.answer, earlier: true });
      }
    }
    const kept = signature ? this._answers.get(carryKey) : null;
    if (kept && kept.signature === signature) {
      const result = await this._answer(run, emulator, { job, compiler, answer: kept.answer, source, earlier: !!kept.earlier, started: asked });
      // The format the last compile was owed, whose timer this one stopped.
      if (formatOwed) this._formatLater(compiler, onStep);
      return result;
    }

    if (this._stops !== stops) {
      const err = new Error("compile cancelled");
      err.cancelled = true;
      throw err;
    }
    const worker = await this.load(onStep);
    const started = Date.now();
    const generation = this._generation;
    this._lastPercent = -1;
    onStep({ type: "engine", engine: "busytex", driver, files: paths.length });
    if (!paths.includes(`${job}.tex`)) {
      throw new Error(`${job}.tex is not in the project.`);
    }
    const files = [];
    for (const [path, bytes] of project) {
      files.push({ path, contents: isTextPath(path) ? new TextDecoder().decode(bytes) : bytes });
    }
    const present = new Set(paths);
    // A file a TeX lookup by name finds: the project's at any depth, and
    // whatever is added below.
    const own = new Set(paths.map((path) => path.split("/").pop()));
    const addExtra = (path, bytes) => {
      if (present.has(path)) return false;
      files.push({ path, contents: isTextPath(path) ? new TextDecoder().decode(bytes) : bytes });
      present.add(path);
      own.add(path.split("/").pop());
      return true;
    };
    const cancelled = () => {
      if (this._generation === generation) return;
      const err = new Error("compile cancelled");
      err.cancelled = true;
      throw err;
    };

    // Cross-document pointers (\Sref, \Mref): each document whose labels
    // this one reads (`xref`, src/tex/xref.js plan()) is compiled first, and
    // its .aux becomes the xref file this compile is handed, over the
    // project's own copy, which a machine compile may have left stale. A
    // document whose sources are as they were at its last compile this
    // session is not compiled again (`_xref`); the compiled document's own
    // .tex and outputs, and the xref files, are not its sources. One level
    // deep, as the machine chain: its own pointers do not move its numbers.
    const xrefs = [];
    for (const dep of new Set(xref.map((entry) => entry.job))) {
      const signature = projectSignature(project, (path) =>
        path === `${job}.tex` || /^xref-/.test(path) || isJobOutput(path, dep) || isJobOutput(path, job));
      const key = `${dep}\n${driver}`;
      let known = this._xref.get(key);
      if (!known || known.signature !== signature) {
        const before = Date.now();
        const built = await this.compile(run, emulator, { job: dep, compiler, tree, biber, source, haltOnError, keep });
        cancelled();
        const aux = this._carried.get(key)?.files.get(`${dep}.aux`);
        known = { signature, labels: aux ? labelsFromAux(new TextDecoder().decode(aux)) : new Map() };
        this._xref.set(key, known);
        onStep({ type: "xref-build", job: dep, ms: Date.now() - before, errors: built.log.errors.length,
          labels: known.labels.size });
      }
      for (const entry of xref.filter((x) => x.job === dep)) {
        // No labels (a compile that failed) writes nothing, as the machine's chain.
        if (!known.labels.size) continue;
        const contents = xrefFile(known.labels, entry.prefix, `Generated from ${dep}.aux by the tab's compile`);
        const existing = files.find((file) => file.path === entry.file);
        if (existing) existing.contents = contents;
        else files.push({ path: entry.file, contents });
        present.add(entry.file);
        own.add(entry.file);
        xrefs.push({ file: entry.file, from: dep, labels: known.labels.size });
      }
    }

    // What the packs lack, from the machine's tree (header): the names the
    // sources ask for that neither the packs nor the project carry, then the
    // names those files ask for, round by round. A name is asked once a
    // compile; a file is read as text only to find what it loads.
    const packs = tree ? await this.packNames().catch(() => null) : null;
    const carried = (name) => own.has(name) || (packs ? packs.has(name) : true);
    const tried = new Set();
    const fromTree = [];
    const latin1 = new TextDecoder("latin1");
    // The faces among the font files this compile has -- the project's, and
    // the machine's as they arrive -- for the families fontconfig cannot see.
    const faces = [];
    const addFace = (file, bytes) => {
      if (!FACE_FILE.test(file)) return;
      const face = fontFace(bytes);
      if (face) faces.push({ file: file.split("/").pop(), ...face });
    };
    for (const [path, bytes] of project) addFace(path, bytes);
    const inject = (name, bytes, next) => {
      if (!addExtra(name, bytes)) return;
      fromTree.push(name);
      addFace(name, bytes);
      if (/\.(?:sty|cls|tex|ltx|def|cfg|clo)$/i.test(name)) next.push(latin1.decode(bytes));
    };
    // What this session already took from the tree, all of it: a font
    // package's .fd files, metrics and fonts are named by no source, so a
    // lookup by name would not bring them back.
    if (tree) for (const [name, bytes] of this._tree) inject(name, bytes, []);
    const take = async (texts, names = []) => {
      let queue = texts;
      let ask = new Set(names.filter((name) => !tried.has(name) && !own.has(name)));
      for (let round = 0; round < TREE_ROUNDS; round++) {
        const next = [];
        for (const text of queue) {
          for (const choices of texNeeds(text)) {
            if (choices.some(carried)) continue;
            // Found by an earlier compile this session: not asked again, and
            // nor is the other choice, which the machine did not have.
            const kept = choices.find((name) => this._tree.has(name));
            if (kept) { inject(kept, this._tree.get(kept), next); continue; }
            for (const name of choices) if (!tried.has(name)) ask.add(name);
          }
        }
        if (ask.size) {
          for (const name of ask) tried.add(name);
          for (const [name, bytes] of await this._fromTree([...ask], tree)) inject(name, bytes, next);
          ask = new Set();
        }
        if (!next.length) return;
        queue = next;
      }
    };
    if (tree && packs) {
      await take([...project].filter(([path]) => /\.(?:tex|sty|cls|ltx)$/i.test(path)).map(([, bytes]) => latin1.decode(bytes)));
      if (fromTree.length) onStep({ type: "tree", files: [...fromTree] });
    }
    cancelled();

    // XeLaTeX and LuaLaTeX: a family BusyTeX's fontconfig (or luaotfload's
    // database) cannot see -- its files the project's, or the machine's -- gets fontspec's defaults file naming
    // them (header). One the packs carry, by its files' names, is left to
    // fontconfig; one neither has is asked of the machine (`tree.fonts`), once
    // a compile. A project's own file of the name wins.
    const mapped = [];
    const askedFamilies = new Set();
    const packHas = (family) => packs && familyFiles(new Map([...packs].map((name) => [name, null])), family).length > 0;
    const families = async (names) => {
      if (compiler !== "xelatex" && compiler !== "lualatex") return [];
      const added = [];
      for (const family of new Set(names)) {
        if (FONT_FILE.test(family) || /[*/\\]/.test(family) || mapped.some((entry) => entry.family === family)) continue;
        const name = fontspecName(family);
        if (own.has(name)) continue;
        let picked = familyFaces(faces, family);
        if (!picked && tree && tree.fonts && !packHas(family) && !askedFamilies.has(family)) {
          askedFamilies.add(family);
          for (const [file, bytes] of await this._fontsFromTree([family], tree)) inject(file, bytes, []);
          picked = familyFaces(faces, family);
        }
        if (!picked) continue;
        files.push({ path: name, contents: fontspecFile(family, picked).text });
        own.add(name);
        present.add(name);
        const entry = { family, files: [picked.upright, picked.bold, picked.italic, picked.boldItalic]
          .filter(Boolean).map((stem) => stem + picked.extension) };
        mapped.push(entry);
        added.push(entry);
      }
      return added;
    };
    const named = await families([...project].filter(([path]) => /\.(?:tex|sty|cls|ltx)$/i.test(path))
      .flatMap(([, bytes]) => texFonts(latin1.decode(bytes))));
    if (named.length) onStep({ type: "fonts", families: named });
    cancelled();

    // What this job's last good compile with this engine wrote that a pass
    // reads back -- the .aux, the contents lists, hyperref's outline, the
    // .bbl -- handed back, so the first run starts where that compile ended.
    // Every compile began from an empty project directory, and an unchanged
    // recompile of the ETSII thesis ran its whole sequence again; started
    // from the last one's files, its first run writes back what it read and
    // busytex-runs.js leaves out the rest. These win over the disk's copies
    // of the same names, which the machine lane writes (a .lof, a .bbl): a
    // carried path is one the engine wrote and was not handed, never a
    // source, and a machine compile's older list read first would cost every
    // compile the fixed point. Bytes, as the runs wrote them, so the
    // comparison is exact. Unless the project's copy is not the one that
    // compile saw: a .bbl uploaded since, or a file of that name written in
    // the editor, is newer than what was carried, and is what is read.
    const last = this._carried.get(carryKey) || null;
    const handedBack = last ? new Map(last.files) : null;
    if (last && last.earlier) onStep({ type: "kept", files: last.files.size });
    if (handedBack) {
      for (const [path, bytes] of last.files) {
        const existing = files.find((file) => file.path === path);
        if (existing) {
          const now = project.get(path);
          const then = last.project.get(path);
          if (now && !(then && sameBytes(now, then))) handedBack.set(path, now);
          else existing.contents = bytes;
          continue;
        }
        files.push({ path, contents: bytes });
        present.add(path);
      }
    }

    // One chapter alone (maindoc.js chapterName()): the file the editor has
    // open, when the main document \include s it.
    const only = chapter;
    if (only) files.find((file) => file.path === `${job}.tex`).contents = onlyChapter(mainBytes, only);

    // The compile, and again for each round of files its log names missing
    // that the machine has: what the sources' text does not say -- a .def a
    // package loads, a file the scan above left to the log -- the log does.
    const request = (overrides = {}) => ({
      files,
      main_tex_path: `${job}.tex`,
      // null lets BusyTeX decide from the source's \bibliography, the same
      // way the machine lane does; a lone .bib file is not a citation.
      bibtex: null,
      // BusyTeX's biber flattens a .bib path to its basename and leaves the
      // working directory changed (header); the page's runner keeps paths.
      biber: false,
      makeindex: null,
      rerun: true,
      // Not "info": that runs every engine with -kpathsea-debug 32, a line
      // on stderr for every file a pass looks up, and every line a message
      // posted to the page -- thousands a pass, each resetting the idle
      // timer below -- and folds the lookups into the log the page parses.
      // The exit code and the engine's own log are the same either way.
      verbose: "silent",
      driver,
      // Read by the page's worker wrapper (busytex-worker.js), not BusyTeX.
      halt_on_error: !!haltOnError,
      // Which of the files are the last compile's own output, handed back:
      // the wrapper's to report again, as nothing else would be.
      carried_files: handedBack ? [...handedBack.keys()] : [],
      from_scratch: fromScratch,
      // Where the engine asks for a file it lacks while it runs (remote.js):
      // the page's service worker, when it registered one. The wrapper hands
      // it on only when that worker answers for it.
      ...(this.remoteEndpoint ? { remote_endpoint: this.remoteEndpoint } : {}),
      ...overrides,
      data_packages_js: packUrls(this.assets)
    });
    const bytesOf = (value) => {
      if (value instanceof Uint8Array) return value;
      if (typeof value === "string") return new TextEncoder().encode(value);
      return value ? new Uint8Array(value) : null;
    };
    const tools = [];
    let active = worker;
    // Engine runs made and left out over every BusyTeX compile this one
    // takes (busytex-runs.js); null while no worker has said.
    const counted = { runs: null, skipped: 0 };
    const count = (result) => {
      if (!Number.isInteger(result && result.tex_runs)) return result;
      counted.runs = (counted.runs ?? 0) + result.tex_runs;
      counted.skipped += Number.isInteger(result.tex_runs_skipped) ? result.tex_runs_skipped : 0;
      return result;
    };
    const compileRound = async (overrides = {}) => {
      this._prints = [];
      let result = count(await this._compile(active, request(overrides), onStep));
      let attempts = 1;
      for (let round = 0; tree && round < MISSING_ROUNDS; round++) {
        const missing = [...new Set(parseLog(texLogOf(typeof result.log === "string" ? result.log : "")).missingFiles.map(missingName))];
        if (!missing.length) break;
        const before = fromTree.length;
        // A font named without an extension is a family, or a TeX font whose
        // metric is missing (`Font U/lasy/m/n/10=lasy10 ... Metric (TFM) file`).
        const bare = missing.filter((name) => !/\.[A-Za-z0-9]+$/.test(name));
        await take([], [...missing.filter((name) => /\.[A-Za-z0-9]+$/.test(name)),
          ...bare.filter((name) => /^[A-Za-z0-9_-]+$/.test(name)).map((name) => `${name}.tfm`)]);
        // A family the log names (fontspec's "The font ... cannot be found").
        const more = await families(missing.filter((name) => !/\.[A-Za-z0-9]+$/.test(name)));
        if (fromTree.length === before && !more.length) break;
        onStep({ type: "tree", files: fromTree.slice(before), missing, families: more });
        cancelled();
        // A worker the last run discarded is started again (load()).
        active = await this.load(onStep);
        result = count(await this._compile(active, request(overrides), onStep));
        attempts++;
      }
      return { result, attempts };
    };

    // A document that loads biblatex writes a .bcf, and the page's biber
    // makes its .bbl (below), after which the compile starts over from an
    // empty project directory. So the first compile needs only the run that
    // writes the .bcf: run to its end, its passes typeset citations that
    // cannot resolve yet, and the ETSII template (biblatex, biber) was six
    // engine runs, three of them those. The sources only suggest it; without
    // a .bcf after that run, a run that worked is followed by the whole
    // compile, as before, and one that failed is the answer.
    const expectsBcf = !!biber && [...project].some(([path, bytes]) =>
      /\.(?:tex|ltx|sty|cls)$/i.test(path) && texImports(latin1.decode(bytes)).includes("biblatex"));
    let { result, attempts } = await compileRound(expectsBcf ? { rerun: false } : {});

    // The .bcf is the fact: biblatex writes it with any backend, including
    // the default and one set by a class or style, which a source scan would
    // miss. The page's biber runs outside the engine, so only its .bbl enters
    // the second compile; BusyTeX's own biber would flatten nested .bib paths.
    let biberBbl = null;
    // Whether biber, run again on what the last run left, would answer as it
    // did: its .bcf is no TeX run's to read, so no fixed point speaks for it.
    let biberSettled = true;
    if (biber) {
      const bcf = await this._readProjectFile(active, `${job}.bcf`);
      if (!bcf && expectsBcf && result.exit_code === 0) {
        cancelled();
        const whole = await compileRound();
        result = whole.result;
        attempts += whole.attempts;
      }
      if (bcf) {
        const startedBiber = Date.now();
        onStep({ type: "biber-browser", job });
        try {
          const sourceDir = job.includes("/") ? job.slice(0, job.lastIndexOf("/")) : "";
          const bibFiles = [];
          for (const [path, contents] of project) {
            if (!/\.bib$/i.test(path)) continue;
            bibFiles.push({ path, contents });
            // A main file below the project root runs with that directory as
            // cwd, so its .bcf names siblings without the prefix. Keep both
            // spellings: the root one for a root document, the bare one for a
            // nested main.
            if (sourceDir && path.startsWith(`${sourceDir}/`)) {
              bibFiles.push({ path: path.slice(sourceDir.length + 1), contents });
            }
          }
          const out = await biber.run({ job, bcf, files: bibFiles });
          const bbl = bytesOf(out && out.bbl);
          if (!bbl) throw new Error("biber returned no .bbl");
          biberBbl = bbl;
        } catch (err) {
          if (err.cancelled) throw err;
          const record = { tool: "biber", ran: false, code: 1, ms: Date.now() - startedBiber, browser: true };
          tools.push(record);
          biberSettled = false;
          onStep({ type: "biber-browser-failed", job, message: err.message, output: err.output || "" });
        }
        cancelled();
        // The compiles below are outside biber's try: an engine that crashes
        // in one is the engine's failure (engineCrashed, the page's fallback
        // to the machine), not biber's with the first run's PDF shown.
        if (biberBbl) {
          const bblPath = `${job}.bbl`;
          const record = { tool: "biber", ran: true, code: 0, ms: Date.now() - startedBiber, browser: true };
          tools.push(record);
          onStep({ type: "tool", ...record });
          // The first compile typeset this very bibliography -- the last
          // compile's, carried -- and its run wrote back what it read: its
          // PDF is the compile's, and a second compile would repeat it.
          const typeset = handedBack && handedBack.get(bblPath);
          if (typeset && sameBytes(typeset, biberBbl) && result.fixed_point === true && result.exit_code === 0) {
            onStep({ type: "tool-unchanged", tools: ["biber"], outputs: ["bbl"] });
          } else {
            const text = new TextDecoder().decode(biberBbl);
            const existing = files.find((file) => file.path === bblPath);
            if (existing) existing.contents = text;
            else files.push({ path: bblPath, contents: text });
            present.add(bblPath);
            const again = await compileRound({ bibtex: false, biber: false });
            result = again.result;
            attempts += again.attempts;
            if (signature && result.exit_code === 0) {
              biberSettled = sameBytes(await this._readProjectFile(active, `${job}.bcf`), bcf);
            }
          }
        } else if (expectsBcf) {
          // The first compile was its first run alone, for the .bcf, and
          // resolved no reference either: with no .bbl to follow it, the
          // whole compile is the answer, as it is without biber.
          const whole = await compileRound();
          result = whole.result;
          attempts += whole.attempts;
        }
      }
    }

    // pdfTeX and LuaTeX remove their PDF at a fatal error ("no output PDF
    // file produced"), and the pipeline still answers with the empty file:
    // shown, the viewer said only pdf.js's "The PDF file is empty", over the
    // compile's own errors. Empty is no PDF.
    const written = bytesOf(result.pdf);
    const pdf = written && written.length ? written : null;
    const synctexBytes = bytesOf(result.synctex);
    const rawLog = typeof result.log === "string" ? result.log : "";
    const logText = texLogOf(rawLog);
    const ms = Date.now() - started;
    const { runs, skipped } = counted;

    const log = parseLog(logText);
    if (result.exit_code !== 0 && !log.errors.length) {
      log.errors.push({
        message: `BusyTeX exited with code ${result.exit_code}; the log has the first failure.`,
        file: null, line: null, context: ""
      });
    }
    // Carried to this job's next compile: what the runs wrote that a pass
    // reads back, and the .bbl the page's biber made (above). Not after a
    // failure, whose .aux can be what fails the next compile: that one
    // starts from scratch.
    this._answers.delete(carryKey);
    if (result.exit_code === 0 && result.generated && typeof result.generated === "object") {
      const files = new Map();
      for (const [path, bytes] of Object.entries(result.generated)) {
        const data = bytesOf(bytes);
        if (data) files.set(path, data);
      }
      if (biberBbl) files.set(`${job}.bbl`, biberBbl);
      // With the project's copies of the same names as this compile saw them,
      // for the next to tell whether one has changed since.
      const seen = new Map([...files.keys()].filter((path) => project.has(path)).map((path) => [path, project.get(path)]));
      this._carried.set(carryKey, { files, project: seen });
      // The answer for these very sources, when another compile would print
      // the same: no error, the runs at their fixed point, biber's .bbl the
      // one they typeset, and nothing the tree was asked for left unread (a
      // mirror that did not answer is asked again).
      const answer = signature && pdf && result.fixed_point === true && biberSettled && !log.errors.length &&
        !log.missingFiles.length && !(tree && tree.incomplete)
        ? { pdf, synctex: synctexBytes, logText, rawLog, fromTree, fonts: mapped } : null;
      if (answer) this._answers.set(carryKey, { signature, answer });
      if (storeKey && !only) {
        this.results.put(storeKey, { files, project: seen, release: await this._assetRelease(), signature, answer });
      }
    } else {
      this._carried.delete(carryKey);
      if (storeKey) this.results.delete(storeKey);
    }

    // One archive and one guest command for all three (files.js apply()),
    // where a write() each was a command each. The .log is the engine's own,
    // as the machine lane leaves it, not BusyTeX's record of every run.
    const outputs = outputsOf(job, { pdf, logText, synctex: synctexBytes });
    if (source) await source.write(outputs);
    else await apply(run, emulator, { writes: outputs });

    const code = result.exit_code === 0 ? 0 : 1;
    onStep({ type: "pass", pass: 1, ms, code, errors: log.errors.length, attempts, runs, skipped });
    onStep({ type: "done", totalMs: ms, pages: log.pages, errors: log.errors.length });
    if (result.fixed_point === true && pdf && !log.errors.length) this._formatLater(compiler, onStep);

    // Synctex is a convenience: a file the parser does not understand must not
    // turn a successful compile into a failure.
    let synctex = null;
    if (synctexBytes) {
      try { synctex = await parseSynctex(synctexBytes); } catch { synctex = null; }
    }

    return {
      job,
      compiler: "wasm",
      backend: "busytex",
      engine: compiler,
      passes: [{ pass: 1, ms, code, attempts, runs, skipped }],
      // Every run's record as BusyTeX gave it, bibtex's and xdvipdfmx's
      // included, for the page's view of the log; `log` is the engine's.
      rawLog,
      // The files this compile took from the machine's tree, by name, and
      // the families mapped to their files (XeLaTeX, LuaLaTeX).
      fromTree,
      fonts: mapped,
      // The one chapter compiled, as \include names it; null for the whole document.
      only,
      bibtex: null,
      convert: null,
      installs: [],
      xrefs,
      tools,
      log,
      pdf,
      dvi: null,
      synctex,
      stale: false,
      converged: result.exit_code === 0 && log.errors.length === 0,
      totalMs: ms
    };
  }

  /** Stop the worker; the next compile starts a fresh one from the HTTP cache. */
  stop() {
    const err = new Error("compile cancelled");
    err.cancelled = true;
    this._generation++;
    this._stops++;
    const pending = this._pending;
    const rejectLoad = this._rejectLoad;
    this._pending = null;
    this._rejectLoad = null;
    pending?.reject(err);
    rejectLoad?.(err);
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
    this._ready = null;
  }
}

/** The app's engine: one per tab, started on the first pdfLaTeX compile. */
export const busytexCompiler = new BusytexCompiler({ formatDelayMs: 1000 });
