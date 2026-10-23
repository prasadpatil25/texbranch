// Compiling in the tab with pdfLaTeX, through BusyTeX.
//
// Tectonic and the machine's pdfLaTeX disagreed on fqdoa's page 13 because
// microtype's automatic font expansion is a pdfTeX feature: Tectonic is XeTeX,
// and microtype-xetex.def says "Font expansion does not work with xetex"
// before it ignores the setup. BusyTeX is pdfTeX compiled to WebAssembly, so
// the document keeps the expansion. Measured on fqdoa against the machine's
// TeX Live 2024 PDF (pdfTeX 1.40.26), the BusyTeX build (TeX Live 2026,
// pdfTeX 1.40.29) writes the same 13 pages: every page's extracted text is
// identical, every sampled page's glyph positions agree to 0.00 pt, and the
// line counts and column bounds match on all 13. That is why this lane exists
// beside Tectonic rather than replacing it -- Tectonic still runs XeLaTeX.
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
// the app gives it the project through the same 9p helpers src/tex/wasm.js
// uses and writes the PDF, log and synctex back through them.
//
// The TL2026 packs omit collection-publishers and collection-science, and they
// do not carry Lato from collection-fontsextra. IEEEtran.cls and algorithm2e.sty
// are the two files fqdoa needs that the packs do not carry; lato.sty (with its
// fonts and maps) is the resume's. They are layered in from
// spikes/tex/busytex-extra/ and a tar built by spikes/tex/busytex.mjs from the
// tracked TeX image APKs. The packs do carry Font Awesome 5, but the tar pins
// the TL2024 copy so the resume matches the machine. A project's own file of
// that name wins. A document needing another package outside the packs and the
// extras still fails as it would under Tectonic, which is why the machine
// remains the complete engine.
//
// The cross-document machinery is VM-only for now, as it is under Tectonic:
// BusyTeX's worker can return the project's files after a compile, but the app
// has not wired xref generation to this lane, so \Sref/\Mref print ?? here.

import { gunzip, untar } from "./archive.js";
import { readProject, write } from "./files.js";
import { parse as parseLog } from "./log.js";
import { parseBytes as parseSynctex } from "./synctex.js";

/** Where spikes/tex/busytex.mjs puts the engine and packs. */
export const ASSETS = new URL("../../spikes/tex/image/busytex/", import.meta.url);

/** The support files the packs omit; spikes/tex/busytex.mjs builds this directory. */
export const EXTRA_ASSETS = new URL("extra/", ASSETS);

/** The packed font files (Lato and Font Awesome 5) built from the image APKs. */
export const EXTRA_PACK = "texmf.tar.gz";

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
export const DRIVERS = { pdflatex: "pdftex_bibtex8" };

/** Files the data packs omit; the project's copy wins if it has one. */
export const EXTRA_FILES = ["IEEEtran.cls", "algorithm2e.sty"];

/** Build artifacts from this job never travel back into the engine. */
const JOB_OUTPUTS = /\.(?:pdf|log|xdv|synctex\.gz|fls|fdb_latexmk|aux|out|toc)$/i;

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
  return new URL("busytex_worker.js", assets).href;
}

export function extraUrl(name, assets = EXTRA_ASSETS) {
  return new URL(name, assets).href;
}

export function extraPackUrl(assets = EXTRA_ASSETS) {
  return extraUrl(EXTRA_PACK, assets);
}

export function isTextPath(path) {
  return TEXT.test(path);
}

export function isJobOutput(path, job) {
  return JOB_OUTPUTS.test(path) && path.startsWith(`${job}.`);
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
    extra = EXTRA_ASSETS,
    WorkerImpl = globalThis.Worker,
    fetchImpl = globalThis.fetch
  } = {}) {
    this.assets = assets instanceof URL ? assets : new URL(assets, import.meta.url);
    this.extra = extra instanceof URL ? extra : new URL(extra, import.meta.url);
    this.WorkerImpl = WorkerImpl;
    this.fetch = fetchImpl ? fetchImpl.bind(globalThis) : null;
    this._worker = null;
    this._ready = null;
    this._rejectLoad = null;
    this._pending = null;
    this._extras = new Map();
    this._extraPack = null;
    this._prints = [];
    this._lastPercent = -1;
    this._generation = 0;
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
        if (data.initialized) {
          settled = true;
          clearTimeout(idle);
          this._rejectLoad = null;
          worker.onmessage = null;
          resolve(worker);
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

  /** Download progress from the pack loader's ("Preparing data... (x/y)"). */
  _progress(message, onStep) {
    const match = /\((\d+)\/(\d+)\)/.exec(String(message));
    if (!match) return;
    const loaded = Number(match[1]);
    const total = Number(match[2]);
    // The same print is used for "n of 3 packs" while the module starts; the
    // byte totals are far larger, and only those mean anything to the user.
    if (!total || total < 10000) return;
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
      const alive = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          worker.terminate();
          if (this._worker === worker) this._worker = null;
          this._ready = null;
          fail(new Error("BusyTeX stopped answering during the compile"));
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
        fail(new Error("the BusyTeX worker crashed during the compile"));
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
          fail(new Error(message));
          return;
        }
        if ("pdf" in data || "exit_code" in data || "log" in data) finish(resolve, data);
      };
      worker.postMessage(request);
    });
  }

  async _extraFile(name) {
    if (!this._extras.has(name)) {
      const pending = (async () => {
        if (!this.fetch) throw new Error("BusyTeX extras need fetch");
        const response = await this.fetch(extraUrl(name, this.extra));
        if (!response.ok) throw new Error(
          `could not fetch ${name} (HTTP ${response.status}); run node spikes/tex/busytex.mjs`
        );
        return new Uint8Array(await response.arrayBuffer());
      })();
      this._extras.set(name, pending);
      // A dropped connection should not make every later compile fail from a
      // cached rejection; the next compile tries the fetch again.
      pending.catch(() => {
        if (this._extras.get(name) === pending) this._extras.delete(name);
      });
    }
    return this._extras.get(name);
  }

  /**
   * The font pack, if this asset directory has one.
   *
   * It is optional so a checkout built before the pack existed still compiles
   * documents that do not need Lato or Font Awesome. A 404 is cached as an
   * empty list; a network or decode failure is dropped from the cache so the
   * next compile can retry it.
   */
  async _packedExtras() {
    if (!this._extraPack) {
      const pending = (async () => {
        if (!this.fetch) return [];
        const response = await this.fetch(extraPackUrl(this.extra));
        if (!response.ok) return [];
        const bytes = new Uint8Array(await response.arrayBuffer());
        return [...untar(await gunzip(bytes))].map(([path, contents]) => ({ path, contents }));
      })();
      this._extraPack = pending;
      pending.catch(() => {
        if (this._extraPack === pending) this._extraPack = null;
      });
    }
    return this._extraPack;
  }

  /**
   * Compile the project the machine holds and write the artifacts back.
   *
   * Same contract as src/tex/wasm.js where the app touches it: a result with
   * the parsed log, the PDF bytes, the parsed synctex, and pass fields the
   * panel reads. BusyTeX runs its own passes and bibtex internally, so the
   * panel shows one row for the whole run.
   */
  async compile(run, emulator, { job, compiler = "pdflatex", onStep = () => {} } = {}) {
    if (!job) throw new Error("a job name is required");
    const driver = driverFor(compiler);
    if (!driver) {
      throw new Error(`BusyTeX does not run ${JSON.stringify(compiler)}; it runs ${Object.keys(DRIVERS).join(", ")}`);
    }
    const worker = await this.load(onStep);
    const started = Date.now();
    const generation = this._generation;
    this._lastPercent = -1;

    // Only what changed since the last compile crosses the share (readProject).
    const { paths, files: project } = await readProject(run, emulator, {
      skip: (path) => isJobOutput(path, job)
    });
    onStep({ type: "engine", engine: "busytex", driver, files: paths.length });
    if (!paths.includes(`${job}.tex`)) {
      throw new Error(`${job}.tex is not in the project.`);
    }
    const files = [];
    for (const [path, bytes] of project) {
      files.push({ path, contents: isTextPath(path) ? new TextDecoder().decode(bytes) : bytes });
    }
    const injected = [];
    const present = new Set(paths);
    const addExtra = (path, bytes) => {
      if (present.has(path)) return;
      files.push({ path, contents: isTextPath(path) ? new TextDecoder().decode(bytes) : bytes });
      present.add(path);
      injected.push(path);
    };
    for (const name of EXTRA_FILES) {
      if (!present.has(name)) addExtra(name, await this._extraFile(name));
    }
    const packed = await this._packedExtras();
    for (const file of packed) addExtra(file.path, file.contents);
    if (injected.length) {
      onStep({
        type: "extras", files: injected,
        packages: [...EXTRA_FILES, ...(packed.length ? ["lato", "fontawesome5"] : [])]
      });
    }
    if (this._generation !== generation) {
      const err = new Error("compile cancelled");
      err.cancelled = true;
      throw err;
    }

    this._prints = [];
    const result = await this._compile(worker, {
      files,
      main_tex_path: `${job}.tex`,
      // null lets BusyTeX decide from the source's \bibliography, the same
      // way the machine lane does; a lone .bib file is not a citation.
      bibtex: null,
      biber: false,
      makeindex: null,
      rerun: true,
      verbose: "info",
      driver,
      data_packages_js: packUrls(this.assets)
    }, onStep);

    const bytesOf = (value) => {
      if (value instanceof Uint8Array) return value;
      if (typeof value === "string") return new TextEncoder().encode(value);
      return value ? new Uint8Array(value) : null;
    };
    const pdf = bytesOf(result.pdf);
    const synctexBytes = bytesOf(result.synctex);
    const logText = typeof result.log === "string" ? result.log : "";
    const ms = Date.now() - started;

    if (pdf) await write(run, emulator, { path: `${job}.pdf`, bytes: pdf });
    if (logText) await write(run, emulator, { path: `${job}.log`, bytes: new TextEncoder().encode(logText) });
    if (synctexBytes) await write(run, emulator, { path: `${job}.synctex.gz`, bytes: synctexBytes });

    const log = parseLog(logText);
    if (result.exit_code !== 0 && !log.errors.length) {
      log.errors.push({
        message: `BusyTeX exited with code ${result.exit_code}; the log has the first failure.`,
        file: null, line: null, context: ""
      });
    }
    const code = result.exit_code === 0 ? 0 : 1;
    onStep({ type: "pass", pass: 1, ms, code, errors: log.errors.length, attempts: 1 });
    onStep({ type: "done", totalMs: ms, pages: log.pages, errors: log.errors.length });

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
      passes: [{ pass: 1, ms, code, attempts: 1 }],
      bibtex: null,
      convert: null,
      installs: [],
      xrefs: [],
      tools: [],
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
export const busytexCompiler = new BusytexCompiler();
