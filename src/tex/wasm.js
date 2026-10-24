// Compiling in the tab, with Tectonic compiled to WebAssembly.
//
// The second engine behind the compiler menu: instead of driving pdflatex
// inside the guest over the serial line, this loads the WASM TeX engine once
// per session and hands it the project files the machine already holds on its
// disk. The machine still owns the files -- they arrive through the 9p share,
// exactly as src/tex/compile.js reads a log -- so the viewer, the autosave and
// the sync lanes keep working on the same artifacts. What is skipped is the
// guest: no chroot, no pass commands, no serial bandwidth, and a paper that
// takes half a minute on the machine compiles in a few seconds here.
//
// The assets in vendor/tex-wasm/ are the whole distribution, so the engine is
// offline like the machine. Three measured behaviours of the engine shape the
// loading order:
//
//   - It reads pdftex.map and resolves a font through it, but a map line that
//     names an .enc file fails fatally -- not as a warning -- when the file is
//     absent ("Cannot proceed without .vf or \"physical\" font"). The bundle's
//     own entries point at physical fonts directly for Latin Modern; the T1
//     psnfss names (ptmr8t and friends) resolve only through the extra map in
//     map-extra.map, which is appended to the bundle's map, with the encoding
//     files and URW fonts shipped in addons.tar.gz. VF chaining is not what
//     this engine does; the map does.
//   - The addons must not overwrite the bundle: an extracted l3backend from a
//     newer TeX Live defined expl3 internals the bundle's kernel already has,
//     and the load died with "already defined". First file wins, and the
//     project's own files are added last so a user's package beats all of it.
//   - A failed compile poisons the reused engine: adding an optional package
//     pack afterwards and retrying once trapped the WASM runtime
//     ("unreachable"). Loading every pack before the first compile is what
//     made the corpus run, so packs are loaded up front, before any failure
//     can happen.
//
// The engine also strips a jobname at the last dot (`Resume v0.17` became
// `Resume v0` in its outputs), so the jobname is sanitized: dots become
// underscores, and the outputs are written back under the name the project
// uses. Output files land on the disk through the same share helpers the VM
// chain uses, so nothing downstream knows which engine ran.
//
// What the namespace lacks comes from the machine's TeX tree, as for BusyTeX
// (src/tex/busytex.js; `tree`, machineTree() in the page): the packages,
// classes and styles the sources ask for that neither the namespace nor the
// project carries, what those load in turn, and what the log names missing
// after a compile, which then runs again. Only names the namespace lacks are
// added -- the rule the addons already follow, since the bundle is an older
// TeX Live than the machine's -- and a retry after a compile that failed runs
// on a fresh engine, for the poisoning above. A list of files kept in the
// addons used to be all there was: a paper beyond it stopped at its first
// \usepackage the list lacked.
//
// And fonts by family. Tectonic's fontconfig cannot see the namespace, so
// \setmainfont{Inria Sans} finds nothing however many of its files are there.
// The addons' fontspec.cfg mapped one family, Lato, to its files; now every
// family a source names is mapped, by fontspec's own per-family defaults file
// (InriaSans.fontspec), from what the font files say they are -- family,
// weight, italic, in their own tables (src/tex/opentype.js) -- whether the
// files are the namespace's or the machine's. The Lato alias is cut out of the
// cfg, so Lato goes the same way as the rest. Measured in the engine: Lato,
// Inria Sans and Fira Mono each loaded their regular, bold, italic and bold
// italic files, through \setmainfont, \setmonofont and \newfontfamily alike.
//
// The cross-document machinery (src/tex/xref.js) is VM-only for now: the
// engine's internal aux files are not exposed, so \Sref/\Mref documents print
// ?? under this engine. The console says so when the project mentions xref.

import { TexEngine, EnginePoisonedError, parsePackIndex, defaultPacks } from "../../vendor/tex-wasm/dist/index.js";
import { gunzip, untar } from "./archive.js";
import { readProject, apply } from "./files.js";
import { parse as parseLog } from "./log.js";
import { parseBytes as parseSynctex } from "./synctex.js";
import { texNeeds } from "./busytex.js";
import { texFonts } from "./packages.js";
import { fontFace, familyFaces, fontspecFile, fontspecName } from "./opentype.js";

export { untar };

/** Where the vendored assets live, relative to this module. */
export const ASSETS = new URL("../../vendor/tex-wasm/", import.meta.url);

/** Extensions a previous compile of the same job wrote; never inputs. */
const JOB_OUTPUTS = /\.(?:pdf|log|xdv|synctex\.gz|fls|fdb_latexmk|aux|out|toc)$/i;

/** How many rounds a compile follows what fetched files load, and retries what its log says is missing. */
const TREE_ROUNDS = 8;
const MISSING_ROUNDS = 3;

/** Files whose text is read for what they load and the families they name. */
const SOURCE = /\.(?:tex|sty|cls|ltx|def|cfg|clo)$/i;

/** Files whose tables say which face of which family they are. */
const FACE_FILE = /\.(?:otf|ttf)$/i;

/** A font named as a file, which fontspec loads by its name; a family is anything else. */
const FONT_FILE = /\.(?:otf|ttf|ttc|dfont|pfb|pfa|afm)$/i;

/**
 * The addons' fontspec.cfg without its own alias section, which mapped the
 * Lato family alone to its files: every family is mapped by its files now
 * (header), and the alias would stand in front of that for one of them.
 */
export function stockFontspecCfg(text) {
  const at = text.indexOf("%%% WASM FONT ALIASES %%%");
  return at < 0 ? text : text.slice(0, at);
}

/**
 * A file the engine stopped on, from its own message: TeX's \input primitive
 * finding nothing ends the run as `failed to open input file "x"`, which no
 * log line says -- the libraries a package \inputs by name (tcolorbox's
 * tcbraster.code.tex) stop it there.
 */
export function messageMissing(result) {
  const match = /failed to open input file "([^"]+)"/.exec(String((result && result.message) || ""));
  return match ? [match[1]] : [];
}

/**
 * The name a log's missing-file entry leaves: a XeTeX font spec is quoted
 * (`"[Foo-Regular.otf]/OT"` is the file, `"Lato/B:mapping=tex-text"` the
 * family), and anything else is a file or a family as it stands.
 */
export function missingName(raw) {
  const text = String(raw);
  if (!/^".*"$/.test(text)) return text;
  const bare = text.slice(1, -1);
  const file = bare.match(/^\[([^\]]+)\]/);
  return file ? file[1] : bare.replace(/[/:].*$/, "");
}

/** Default asset reader: fetch beside the page. */
async function fetchBytes(path) {
  const response = await fetch(new URL(path, ASSETS));
  if (!response.ok) throw new Error(`could not fetch ${path} (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/** The jobname the engine accepts: it truncates at the last dot. */
export function engineJob(job) {
  return job.replace(/\./g, "_");
}

/** Concatenate the bundle's pdftex.map with the extra entries. */
export function mergeMap(bundleMap, extra) {
  return new Uint8Array([...bundleMap, ...new TextEncoder().encode("\n"), ...extra]);
}

/**
 * One engine per session, loaded on the first WASM compile.
 *
 * The class exists (rather than module state) so the tests can point a reader
 * at the vendored directory on disk; the app uses the shared instance below.
 */
export class WasmCompiler {
  /**
   * @param {Object} [options]
   * @param {(path: string) => Promise<Uint8Array>} [options.read] asset reader
   */
  constructor({ read = fetchBytes } = {}) {
    this.read = read;
    this._ready = null;
    this._engine = null;
    this._files = 0;
    // What the namespace carries by name, and the faces among its font files;
    // the files this session took from the machine (and their faces) and the
    // .fontspec files written for families, kept for the session and given
    // again to an engine reloaded after a failure or a crash.
    this._names = new Set();
    this._faces = [];
    this._tree = new Map();
    this._treeFaces = [];
    this._written = new Map();
    // The engine's pdftex.map as loaded (the bundle's and map-extra.map), and
    // the map fragments of font packages taken from the machine, folded in.
    this._mapBase = null;
    this._fragments = new Map();
  }

  /** The pdftex.map the engine reads: the loaded one, then each fragment taken from the machine. */
  _mapFile() {
    let map = this._mapBase;
    for (const [name, bytes] of this._fragments) {
      map = mergeMap(map, new Uint8Array([...new TextEncoder().encode(`% from the machine: ${name}\n`), ...bytes]));
    }
    return map;
  }

  /** The cached load, or a fresh one after a poisoned engine was dropped. */
  load() {
    return (this._ready ??= this._load());
  }

  async _load() {
    const [wasm, bundleGz, addonsGz, mapExtra, indexText] = await Promise.all([
      this.read("tectonic_wasm.wasm"),
      this.read("tectonic-bundle.tar.gz"),
      this.read("addons.tar.gz"),
      this.read("map-extra.map"),
      this.read("packs/packs-index.json")
    ]);
    const engine = await TexEngine.load(wasm);
    this._engine = engine;

    const added = new Set();
    const faces = [];
    let fontspecCfg = null;
    const add = (name, bytes) => {
      if (added.has(name)) return;
      added.add(name);
      engine.addFile(name, bytes);
      if (FACE_FILE.test(name)) {
        const face = fontFace(bytes);
        if (face) faces.push({ file: name, ...face });
      }
      if (name === "fontspec.cfg") fontspecCfg = bytes;
    };
    const bundle = untar(await gunzip(bundleGz));
    for (const [name, bytes] of bundle) add(name, bytes);
    for (const [name, bytes] of untar(await gunzip(addonsGz))) add(name, bytes);
    // Before any compile: the T1 entries and the encoding files they name.
    this._mapBase = mergeMap(bundle.get("pdftex.map"), mapExtra);
    engine.addFile("pdftex.map", this._mapFile());
    // And every pack, for the reason in the header: a pack added after a
    // failed compile traps the runtime.
    const index = parsePackIndex(JSON.parse(new TextDecoder().decode(indexText)));
    for (const pack of defaultPacks(index)) {
      const gz = await this.read(`packs/pack-${pack.id}.tar.gz`);
      for (const [name, bytes] of untar(await gunzip(gz))) add(name, bytes);
    }
    if (fontspecCfg) engine.addFile("fontspec.cfg", stockFontspecCfg(new TextDecoder().decode(fontspecCfg)));
    this._names = added;
    this._faces = faces;
    // What earlier compiles took from the machine, over the namespace's copies
    // as when it was taken, and the families written.
    for (const [name, bytes] of this._tree) engine.addFile(name, bytes);
    for (const [name, text] of this._written) engine.addFile(name, text);
    this._files = engine.fileCount;
    return engine;
  }

  /** A fresh engine: the previous one is dropped, and load() builds another. */
  async _reload() {
    this._ready = null;
    this._engine = null;
    return this.load();
  }

  /**
   * Compile the project the machine holds and write the artifacts back.
   *
   * Same contract as src/tex/compile.js where the app touches it: a result
   * with the parsed log, the PDF bytes, the parsed synctex, and pass/bibtex/
   * tool/convert fields the pass panel reads. The engine runs its own passes
   * (and bibtex) internally, so the panel shows one row for the whole run.
   *
   * `tree` is the machine, `{ find(names), fonts(families) }` -> Map<name,
   * bytes> (machineTree() in the page), for what the namespace lacks
   * (header); without one, a document needing such a file or family fails
   * on it, as it always did.
   *
   * @param {Function} run the guest runner
   * @param {{create_file: Function, read_file: Function}} emulator the 9p side
   * @param {Object} options
   * @param {string} options.job the main file's name, without .tex
   * @param {number} [options.maxPasses] ceiling the engine honors internally
   * @param {(event: Object) => void} [options.onStep]
   * @param {{find: Function, fonts: Function}|null} [options.tree]
   */
  async compile(run, emulator, { job, maxPasses = 4, onStep = () => {}, tree = null } = {}) {
    if (!job) throw new Error("a job name is required");
    await this.load();
    const started = Date.now();
    onStep({ type: "engine", engine: "wasm", files: this._files });

    // A previous compile's own outputs are not inputs; anything else the
    // project holds (figures, generated files, included sources) is. Only
    // what changed since the last compile crosses the share (readProject).
    const { paths, files } = await readProject(run, emulator, {
      skip: (path) => JOB_OUTPUTS.test(path) && path.startsWith(`${job}.`)
    });
    if (!paths.includes(`${job}.tex`)) {
      throw new Error(`${job}.tex is not in the project.`);
    }

    // What the namespace lacks, from the machine (header): the names the
    // sources ask for that neither the namespace nor the project carries,
    // then what those files ask for, round by round; then the families the
    // sources name. A name is asked once a compile.
    const own = new Set(paths.map((path) => path.split("/").pop()));
    const carried = (name) => own.has(name) || this._names.has(name) || this._tree.has(name);
    const latin1 = new TextDecoder("latin1");
    const fromTree = [];
    const texts = [...files].filter(([path]) => SOURCE.test(path)).map(([, bytes]) => latin1.decode(bytes));
    // A font package's map fragment, taken from the machine, joins the
    // engine's pdftex.map, as the machine's installer appends it to the
    // machine's (alpine.js registerMapFiles()): without MnSymbol's lines,
    // xdvipdfmx had its metrics and no physical font for the PDF.
    const fragments = tree && tree.maps ? await tree.maps() : new Set();
    let mapMoved = false;
    // The machine sends a package whole (treeFiles() `packages`). What the
    // scan of the sources asks for only fills names the namespace lacks: the
    // scan guesses, and a package's documentation naming ltxdoc.cls brought
    // the kernel's own tex/latex/base, whose 48 files over the namespace's
    // crashed the engine. A file the compile stopped on is no guess, so its
    // package `replace`s the namespace's copy: the namespace's part of it is
    // what was incomplete -- a vendored pack's tcolorbox.sty 6.10.0 beside the
    // machine's 6.9.0 libraries was refused by tcolorbox's own version check.
    // The project's own file always wins.
    const inject = (name, bytes, next, replace = false) => {
      if (own.has(name) || this._tree.has(name) || (!replace && this._names.has(name))) return;
      this._tree.set(name, bytes);
      this._engine.addFile(name, bytes);
      fromTree.push(name);
      if (fragments.has(name) && !this._fragments.has(name)) {
        this._fragments.set(name, bytes);
        mapMoved = true;
      }
      if (FACE_FILE.test(name)) {
        const face = fontFace(bytes);
        if (face) this._treeFaces.push({ file: name, ...face });
      }
      if (SOURCE.test(name)) {
        const text = latin1.decode(bytes);
        next.push(text);
        texts.push(text);
      }
    };
    const tried = new Set();
    const take = async (queue, names = [], { replace = false } = {}) => {
      let ask = new Set(names.filter((name) => !carried(name) && !tried.has(name)));
      for (let round = 0; round < TREE_ROUNDS; round++) {
        const next = [];
        for (const text of queue) {
          for (const choices of texNeeds(text)) {
            if (choices.some(carried)) continue;
            for (const name of choices) if (!tried.has(name)) ask.add(name);
          }
        }
        if (ask.size) {
          // The files the compile stopped on and their packages replace; what
          // those load, in later rounds, is a scan's guess again.
          for (const name of ask) tried.add(name);
          for (const [name, bytes] of await tree.find([...ask])) inject(name, bytes, next, replace && round === 0);
          ask = new Set();
        }
        if (!next.length) return;
        queue = next;
      }
    };
    // A family the files of which the namespace or the machine has gets its
    // .fontspec; a project's own file of that name wins.
    const mapped = [];
    const askedFonts = new Set();
    const families = async (names) => {
      const wanted = [...new Set(names)].filter((family) =>
        !FONT_FILE.test(family) && !/[*/\\]/.test(family) && !own.has(fontspecName(family)) &&
        !mapped.some((m) => m.family === family));
      const faces = () => [...this._faces, ...this._treeFaces];
      const unknown = wanted.filter((family) => !familyFaces(faces(), family) && !askedFonts.has(family));
      if (unknown.length && tree && tree.fonts) {
        for (const family of unknown) askedFonts.add(family);
        for (const [name, bytes] of await tree.fonts(unknown)) inject(name, bytes, []);
      }
      const added = [];
      for (const family of wanted) {
        const picked = familyFaces(faces(), family);
        if (!picked) continue;
        const { name, text } = fontspecFile(family, picked);
        this._written.set(name, text);
        this._engine.addFile(name, text);
        const entry = { family, files: [picked.upright, picked.bold, picked.italic, picked.boldItalic]
          .filter(Boolean).map((stem) => stem + picked.extension) };
        mapped.push(entry);
        added.push(entry);
      }
      return added;
    };
    if (tree) await take(texts.slice());
    const named = await families(texts.flatMap((text) => texFonts(text)));
    if (fromTree.length) onStep({ type: "tree", files: [...fromTree] });
    if (named.length) onStep({ type: "fonts", families: named });

    // The compile, and again for each round of files or families its log
    // names missing that the machine has. A compile that failed leaves the
    // engine unsafe to reuse (header), so the retry after one runs on a
    // fresh engine; one with errors only, on the same.
    const compileNow = () => {
      if (mapMoved) this._engine.addFile("pdftex.map", this._mapFile());
      mapMoved = false;
      return this._compileOnce(files, job, maxPasses);
    };
    // This job's outputs, by their names. The engine keeps every job's outputs
    // between compiles and lists them all, and its log() defaults to whichever
    // job's came first: a session that compiled the starter document and then
    // the Inria poster read the starter's clean log as the poster's -- no
    // missing file, so no retry -- and could hand the viewer its PDF too.
    const ownOutput = (kind) => result.outputs.find((o) => o.kind === kind && o.name === `${engineJob(job)}.${kind === "synctex" ? "synctex.gz" : kind}`);
    const logText = () => {
      const output = ownOutput("log");
      return output ? new TextDecoder().decode(this._engine.output(output.name)) : "";
    };
    let result = await compileNow();
    let attempts = 1;
    for (let round = 0; tree && round < MISSING_ROUNDS; round++) {
      const missing = [...new Set([...parseLog(logText()).missingFiles.map(missingName), ...messageMissing(result)])];
      if (!missing.length) break;
      const before = fromTree.length;
      // A font named without an extension is a family, or a TeX font whose
      // metric is missing: `Font U/lasy/m/n/10=lasy10 at 10pt not loadable:
      // Metric (TFM) file or installed font not found` -- latexsym's lasy10,
      // whose Type 1 file and map line the namespace has, and whose .tfm not.
      const bare = missing.filter((name) => !/\.[A-Za-z0-9]+$/.test(name));
      await take([], [
        ...missing.filter((name) => /\.[A-Za-z0-9]+$/.test(name)),
        ...bare.filter((name) => /^[A-Za-z0-9_-]+$/.test(name)).map((name) => `${name}.tfm`)
      ], { replace: true });
      const more = await families(bare);
      if (fromTree.length === before && !more.length) break;
      onStep({ type: "tree", files: fromTree.slice(before), missing, families: more });
      if (result.status === "failed") await this._reload();
      result = await compileNow();
      attempts++;
    }
    const engine = this._engine;

    // One archive and one guest command for all of them (files.js apply()).
    const outputs = [];
    for (const kind of ["pdf", "log", "synctex"]) {
      const output = ownOutput(kind);
      if (output) outputs.push({ path: `${job}.${kind === "synctex" ? "synctex.gz" : kind}`, bytes: engine.output(output.name) });
    }
    await apply(run, emulator, { writes: outputs });

    const ms = Date.now() - started;
    const log = parseLog(logText());
    // The engine reports a fatal PDF-conversion failure in `message`, not in
    // the log the parser reads (a missing font is the measured case); without
    // this the panel said "0 errors" beside a missing PDF.
    if (result.status === "failed" && result.message) {
      log.errors.push({ message: result.message, file: null, line: null, context: "" });
    }
    // What the log still names missing: neither the namespace nor the
    // machine had it. The engine's own `missingFiles` is every name kpathsea
    // tried along the way (main.aux.cls, a font's /rsrc forks), not what was
    // missing, so it is not what is reported.
    const still = [...new Set([...log.missingFiles.map(missingName), ...messageMissing(result)])];
    if (still.length) onStep({ type: "engine-missing", files: still });
    const pdfOutput = ownOutput("pdf");
    const synctexOutput = ownOutput("synctex");
    const pdf = pdfOutput ? engine.output(pdfOutput.name) : null;
    const synctex = synctexOutput ? await parseSynctex(engine.output(synctexOutput.name)) : null;
    const code = result.status === "failed" || result.status === "errors" ? 1 : 0;

    onStep({ type: "pass", pass: 1, ms, code, errors: log.errors.length, attempts });
    onStep({ type: "done", totalMs: ms, pages: log.pages, errors: log.errors.length });
    return {
      job,
      compiler: "wasm",
      passes: [{ pass: 1, ms, code, attempts }],
      // The files this compile took from the machine, and the families mapped to their files.
      fromTree,
      fonts: mapped,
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
      converged: result.status !== "failed" && log.errors.length === 0,
      totalMs: ms
    };
  }

  /**
   * One engine run over the project: its files added last, so a project's
   * own copy of a name beats the namespace's. A trapped module cannot be
   * used again; the next compile reloads it.
   */
  async _compileOnce(files, job, maxPasses) {
    const engine = this._engine;
    for (const [path, bytes] of files) engine.addFile(path, bytes);
    try {
      return engine.compile({ entry: `${job}.tex`, jobname: engineJob(job), synctex: true, maxPasses });
    } catch (err) {
      // Any trap counts: "unreachable" was the one seen first, "memory access
      // out of bounds" another, and neither leaves the module usable.
      if (err instanceof EnginePoisonedError || err instanceof WebAssembly.RuntimeError ||
          /unreachable|poisoned/i.test(String(err && err.message))) {
        this._ready = null;
        this._engine = null;
        // Marked, so the page can tell the engine's fault from the document's
        // and compile on the machine instead.
        const crash = new Error(`the WASM engine crashed and will be reloaded on the next compile (${err.message})`);
        crash.engineCrashed = true;
        crash.reason = err.message;
        throw crash;
      }
      throw err;
    }
  }
}

/** The app's engine: one per tab, loaded on the first WASM compile. */
export const wasmCompiler = new WasmCompiler();
