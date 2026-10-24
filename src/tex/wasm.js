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
// The cross-document machinery (src/tex/xref.js) is VM-only for now: the
// engine's internal aux files are not exposed, so \Sref/\Mref documents print
// ?? under this engine. The console says so when the project mentions xref.

import { TexEngine, EnginePoisonedError, parsePackIndex, defaultPacks } from "../../vendor/tex-wasm/dist/index.js";
import { gunzip, untar } from "./archive.js";
import { readProject, apply } from "./files.js";
import { parse as parseLog } from "./log.js";
import { parseBytes as parseSynctex } from "./synctex.js";

export { untar };

/** Where the vendored assets live, relative to this module. */
export const ASSETS = new URL("../../vendor/tex-wasm/", import.meta.url);

/** Extensions a previous compile of the same job wrote; never inputs. */
const JOB_OUTPUTS = /\.(?:pdf|log|xdv|synctex\.gz|fls|fdb_latexmk|aux|out|toc)$/i;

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
    const add = (name, bytes) => {
      if (added.has(name)) return;
      added.add(name);
      engine.addFile(name, bytes);
    };
    const bundle = untar(await gunzip(bundleGz));
    for (const [name, bytes] of bundle) add(name, bytes);
    for (const [name, bytes] of untar(await gunzip(addonsGz))) add(name, bytes);
    // Before any compile: the T1 entries and the encoding files they name.
    engine.addFile("pdftex.map", mergeMap(bundle.get("pdftex.map"), mapExtra));
    // And every pack, for the reason in the header: a pack added after a
    // failed compile traps the runtime.
    const index = parsePackIndex(JSON.parse(new TextDecoder().decode(indexText)));
    for (const pack of defaultPacks(index)) {
      const gz = await this.read(`packs/pack-${pack.id}.tar.gz`);
      for (const [name, bytes] of untar(await gunzip(gz))) add(name, bytes);
    }
    this._files = engine.fileCount;
    return engine;
  }

  /**
   * Compile the project the machine holds and write the artifacts back.
   *
   * Same contract as src/tex/compile.js where the app touches it: a result
   * with the parsed log, the PDF bytes, the parsed synctex, and pass/bibtex/
   * tool/convert fields the pass panel reads. The engine runs its own passes
   * (and bibtex) internally, so the panel shows one row for the whole run.
   *
   * @param {Function} run the guest runner
   * @param {{create_file: Function, read_file: Function}} emulator the 9p side
   * @param {Object} options
   * @param {string} options.job the main file's name, without .tex
   * @param {number} [options.maxPasses] ceiling the engine honors internally
   * @param {(event: Object) => void} [options.onStep]
   */
  async compile(run, emulator, { job, maxPasses = 4, onStep = () => {} } = {}) {
    if (!job) throw new Error("a job name is required");
    const engine = await this.load();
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
    for (const [path, bytes] of files) add(engine, path, bytes);

    let result;
    try {
      result = engine.compile({
        entry: `${job}.tex`, jobname: engineJob(job), synctex: true, maxPasses
      });
    } catch (err) {
      // A trapped module cannot be used again; the next compile reloads.
      if (err instanceof EnginePoisonedError || /unreachable|poisoned/i.test(String(err && err.message))) {
        this._ready = null;
        this._engine = null;
        throw new Error(`the WASM engine crashed and will be reloaded on the next compile (${err.message})`);
      }
      throw err;
    }

    // One archive and one guest command for all of them (files.js apply()).
    const outputs = [];
    for (const output of result.outputs) {
      if (output.kind !== "pdf" && output.kind !== "log" && output.kind !== "synctex") continue;
      const ext = output.kind === "synctex" ? "synctex.gz" : output.kind;
      outputs.push({ path: `${job}.${ext}`, bytes: engine.output(output.name) });
    }
    await apply(run, emulator, { writes: outputs });

    const ms = Date.now() - started;
    const log = parseLog(engine.log());
    // The engine reports a fatal PDF-conversion failure in `message`, not in
    // the log the parser reads (a missing font is the measured case); without
    // this the panel said "0 errors" beside a missing PDF.
    if (result.status === "failed" && result.message) {
      log.errors.push({ message: result.message, file: null, line: null, context: "" });
    }
    if (result.status === "failed" && result.missingFiles.length) {
      onStep({ type: "engine-missing", files: result.missingFiles });
    }
    const pdfOutput = result.outputs.find((o) => o.kind === "pdf");
    const synctexOutput = result.outputs.find((o) => o.kind === "synctex");
    const pdf = pdfOutput ? engine.output(pdfOutput.name) : null;
    const synctex = synctexOutput ? await parseSynctex(engine.output(synctexOutput.name)) : null;
    const code = result.status === "failed" || result.status === "errors" ? 1 : 0;

    onStep({ type: "pass", pass: 1, ms, code, errors: log.errors.length, attempts: 1 });
    onStep({ type: "done", totalMs: ms, pages: log.pages, errors: log.errors.length });
    return {
      job,
      compiler: "wasm",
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
      converged: result.status !== "failed" && log.errors.length === 0,
      totalMs: ms
    };
  }
}

/** Add a file the engine has not seen (no overwrite, either direction). */
function add(engine, name, bytes) {
  engine.addFile(name, bytes);
}

/** The app's engine: one per tab, loaded on the first WASM compile. */
export const wasmCompiler = new WasmCompiler();
