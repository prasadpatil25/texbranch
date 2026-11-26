// Running biber for either compile lane, in the tab.
//
// The TeX image has no biber: its Alpine package drags a Perl XS stack the
// image does not carry, and adding it would rebuild the image and change the
// identity every branch's manifest names. BusyTeX ships a standalone biber
// WASM build and its Perl tree beside the TeX image (biber.js 1.0 MB,
// biber.wasm 9.2 MB, biber.data 20.1 MB). A compile that reaches a .bcf can
// hand that .bcf and the project's .bib files to this runner, take the .bbl
// back, and let the next pass typeset the citations -- the machine lane's next
// guest pass, or BusyTeX pdfLaTeX's second compile. Nothing is installed and
// the image does not move.
//
// The worker is ours, not BusyTeX's pipeline: the pipeline preloads the 341 MB
// TeX packs, which a 24 KB .bcf does not need. What it does need is the same
// standalone module the pipeline uses, loaded lazily on the first .bcf run.
//
// This is a worker because biber is one synchronous WASM call on a Perl
// interpreter; running it on the page's thread would freeze the editor for
// the length of the bibliography. The assets are fetched and compiled once
// per worker, and Emscripten's preload cache keeps biber.data in IndexedDB
// for later sessions.

import { ASSETS } from "./busytex.js";
import { decodeCaretEscapes } from "./bibtex8.js";

/** Where spikes/tex/busytex.mjs puts biber and the Perl tree it runs on. */
export function biberAssetUrls(assets = ASSETS) {
  const base = assets instanceof URL ? assets : new URL(assets, import.meta.url);
  return {
    biber_js: new URL("biber.js", base).href,
    biber_wasm: new URL("biber.wasm", base).href,
    biber_data: new URL("biber.data", base).href
  };
}

/** The worker script itself, which lives beside this module, not in the assets. */
export function biberWorkerUrl() {
  return new URL("biber-worker.js", import.meta.url).href;
}

function bytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new TextEncoder().encode(String(value ?? ""));
}

/**
 * One biber worker per tab, created on the first fallback and kept for later
 * compiles -- the module's compiled wasm and the browser's cache are the
 * expensive parts. A failure discards it, so a half-initialized interpreter
 * cannot poison the next run (biber itself exits per run).
 */
export class BiberRunner {
  constructor({
    assets = ASSETS,
    WorkerImpl = globalThis.Worker,
    timeoutMs = 600000
  } = {}) {
    this.assets = assets instanceof URL ? assets : new URL(assets, import.meta.url);
    this.WorkerImpl = WorkerImpl;
    this.timeoutMs = timeoutMs;
    this._worker = null;
    this._pending = null;
    this._id = 0;
    // A compile calls this once, but a second compile can arrive while the
    // first is still running. Queue instead of sharing one pending answer.
    this._tail = Promise.resolve();
  }

  /**
   * Run biber on one job. `bcf` is the control file's bytes, `files` are the
   * project's `.bib` files with the paths their \addbibresource lines name;
   * the control file's citation keys come back with TeX's ^^xx escapes
   * resolved (sünkel's key as its own bytes), which is what biber looks up the
   * .bib by.
   * Resolves `{ bbl: Uint8Array, output: string }`; rejects with `cancelled`
   * on stop() and with the worker's message on failure.
   */
  run({ job, bcf, files = [], onOutput = () => {} } = {}) {
    const request = () => this._run({ job, bcf, files, onOutput });
    const result = this._tail.then(request, request);
    this._tail = result.catch(() => {});
    return result;
  }

  _run({ job, bcf, files, onOutput }) {
    if (!job) return Promise.reject(new Error("biber needs a job name"));
    if (!this.WorkerImpl) {
      return Promise.reject(new Error("biber needs a Web Worker, which this environment does not have"));
    }
    const worker = this._worker ?? this._start();
    const id = ++this._id;
    // The control file's citation keys were written by TeX, which renders a
    // key's high bytes as a ^^xx caret escape (sünkel as s^^c3^^bcnkel) -- and
    // biber reads the control file as bytes, so it looks for the literal
    // "s^^c3^^bcnkel" and finds nothing. Decode before the run, as the chain
    // does for the .aux before bibtex8 (bibtex8.js).
    const bcfBytes = bytes(bcf);
    const control = decodeCaretEscapes(bcfBytes) ?? bcfBytes;
    const request = {
      id,
      job,
      bcf: control,
      files: files.map(({ path, contents }) => ({ path, contents: bytes(contents) })),
      ...biberAssetUrls(this.assets)
    };
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._pending?.id === id) this._pending = null;
        fn(value);
      };
      const pending = {
        id,
        job,
        bcf: control,
        onOutput,
        reject: (err) => finish(reject, err),
        resolve: (value) => finish(resolve, value)
      };
      this._pending = pending;
      timer = setTimeout(() => {
        this._discard();
        const err = new Error(`biber stopped answering after ${Math.round(this.timeoutMs / 1000)} s`);
        err.output = "";
        finish(reject, err);
      }, this.timeoutMs);
      try {
        worker.postMessage(request);
      } catch (err) {
        this._discard();
        finish(reject, err);
      }
    });
  }

  _start() {
    const worker = new this.WorkerImpl(biberWorkerUrl());
    this._worker = worker;
    worker.onerror = (event) => {
      event?.preventDefault?.();
      const err = new Error(`the biber worker could not run: ${(event && event.message) || "worker error"}`);
      this._discard();
      this._pending?.reject(err);
    };
    worker.onmessage = ({ data }) => {
      if (!data || typeof data !== "object") return;
      if (Object.prototype.hasOwnProperty.call(data, "print")) {
        this._pending?.onOutput(String(data.print));
        return;
      }
      const pending = this._pending;
      if (!pending || data.id !== pending.id) return;
      if (data.error) {
        const err = new Error(String(data.error));
        err.output = String(data.output || "");
        pending.reject(err);
        return;
      }
      if (!data.bbl) {
        pending.reject(new Error("biber returned no .bbl"));
        return;
      }
      const bbl = data.bbl instanceof Uint8Array ? data.bbl : new Uint8Array(data.bbl);
      // What the last run was handed and got back. Reachable from the smoke
      // test only (window.__smoke names the runner): its biber assertions
      // read the decoded control file and the .bbl, which live inside the
      // worker's request and no compile result.
      this.last = { job: pending.job, bcf: pending.bcf, bbl, output: String(data.output || "") };
      pending.resolve({ bbl, output: String(data.output || "") });
    };
    return worker;
  }

  _discard() {
    if (this._worker) this._worker.terminate();
    this._worker = null;
  }

  /** Stop a compile that is waiting on biber; the next run starts a new worker. */
  stop() {
    const pending = this._pending;
    this._pending = null;
    this._discard();
    if (pending) {
      const err = new Error("biber was stopped");
      err.cancelled = true;
      pending.reject(err);
    }
  }
}
