// A classic worker around BusyTeX's upstream worker.
//
// The upstream worker owns the project files inside its MEMFS but exposes
// only read_project_files, which walks and copies the whole project. The page
// needs one file -- the .bcf a biblatex pass writes -- to hand to biber. This
// wrapper keeps the upstream message handler and answers
// { read_project_file } from the same pipeline's FS. It also shapes the
// pipeline's runs (busytex-runs.js): an engine run that would only repeat
// the one before is left out, and pdfTeX's ^^xx .aux escapes are decoded
// before BibTeX8 reads them (bibtex8.js). The generated asset is unchanged,
// so `node spikes/tex/busytex.mjs` still builds it.
//
// The upstream worker cannot simply be importScripts()ed: its own
// importScripts('busytex_biber.js') resolves against this wrapper's directory,
// not the asset's, and the worker dies before the page can send its first
// message. Fetch the source, rewrite its importScripts() arguments to absolute
// URLs, and run it here. Messages that arrive while the fetch is in flight are
// held until the upstream handler exists; they are then delivered in order,
// through this wrapper like any later one.

"use strict";

const asset = new URL(self.location.href).searchParams.get("worker");
if (!asset) throw new Error("busytex-worker.js needs the upstream worker's URL");
const base = new URL(".", asset);
const queued = [];
let inner = null;

function fail(request, err) {
  self.postMessage({
    request_id: request,
    error: err && err.message ? err.message : String(err)
  });
}

self.onmessage = (event) => {
  if (inner) inner(event);
  else queued.push(event);
};

(async () => {
  const response = await fetch(asset);
  if (!response.ok) {
    throw new Error(`could not fetch the BusyTeX worker (HTTP ${response.status})`);
  }
  const source = await response.text();
  const [{ decodeCaretEscapes }, { shapeRuns }] = await Promise.all([
    import(new URL("bibtex8.js", self.location.href).href),
    import(new URL("busytex-runs.js", self.location.href).href)
  ]);
  const patched = source.replace(
    /\bimportScripts\s*\(\s*(["'])(.*?)\1\s*\)/g,
    (_, _quote, path) => `importScripts(${JSON.stringify(new URL(path, base).href)})`
  );
  new Function(patched)();
  if (typeof self.onmessage !== "function") {
    throw new Error("the BusyTeX worker installed no message handler");
  }
  inner = self.onmessage;
  const outer = (event) => {
    const data = event && event.data;
    if (!data || !Object.prototype.hasOwnProperty.call(data, "read_project_file")) {
      // A compile: the pipeline exists once the page's first message has
      // been handled, and is shaped once (shapeRuns() keeps to itself after).
      if (data && data.files && self.pipeline) shapeRuns(self.pipeline, { decodeCaretEscapes });
      return inner(event);
    }
    readProjectFile(data);
  };
  self.onmessage = outer;
  for (const event of queued.splice(0)) outer(event);
})().catch((err) => {
  self.postMessage({
    exception: `could not load the BusyTeX worker: ${err && err.message ? err.message : err}`
  });
});

/** One project file out of the pipeline's MEMFS, or null when it is not there. */
async function readProjectFile(data) {
  const id = data.request_id;
  try {
    const pipeline = self.pipeline;
    if (!pipeline) throw new Error("BusyTeX has not initialized its pipeline");
    const Module = await pipeline.Module;
    if (!Module) throw new Error("BusyTeX has no module to read from");
    const path = String(data.read_project_file).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!path || path.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error(`invalid project path: ${data.read_project_file}`);
    }
    const full = Module.PATH.join(pipeline.project_dir, path);
    const found = Module.FS.analyzePath(full);
    if (!found.exists || Module.FS.isDir(found.object.mode)) {
      self.postMessage({ request_id: id, contents: null });
      return;
    }
    self.postMessage({
      request_id: id,
      contents: Module.FS.readFile(full, { encoding: "utf8" })
    });
  } catch (err) {
    fail(id, err);
  }
}
