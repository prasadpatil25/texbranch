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
//
// Every file the upstream code takes from the assets folder goes through
// Cache Storage (busytex-cache.js): fetch() is answered from the cache, and
// the scripts it loads with importScripts() -- which cannot wait -- are
// fetched ahead through it and handed over as blob URLs. The .data packs are
// left to their loaders' own IndexedDB copy. The cache's counts go to the
// page just before BusyTeX says it is initialized.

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
  const [{ decodeCaretEscapes }, { shapeRuns }, { TabFormats }, { AssetCache }, { remoteAnswers }] = await Promise.all([
    import(new URL("bibtex8.js", self.location.href).href),
    import(new URL("busytex-runs.js", self.location.href).href),
    import(new URL("busytex-format.js", self.location.href).href),
    import(new URL("busytex-cache.js", self.location.href).href),
    import(new URL("remote.js", self.location.href).href)
  ]);
  const plainFetch = self.fetch.bind(self);
  // Whether the service worker answers the engine's mid-run requests for
  // this worker (remote.js): asked once an endpoint, and a compile is handed
  // the endpoint only when it does. This worker's controller never changes.
  const answers = new Map();
  const remoteFor = (endpoint) => {
    if (!answers.has(endpoint)) answers.set(endpoint, remoteAnswers(endpoint, plainFetch));
    return answers.get(endpoint);
  };
  const cache = await AssetCache.open({ base: base.href, caches: self.caches, fetch: plainFetch });
  // The upstream code calls fetch and importScripts as globals; these own
  // properties of the worker's global answer for them.
  self.fetch = (input, init) => cache.fetch(input, init);
  const blobs = new Map();
  const plainImport = self.importScripts.bind(self);
  self.importScripts = (...urls) => plainImport(...urls.map((u) => blobs.get(new URL(String(u), base).href) ?? u));
  const ahead = async (urls) => {
    await Promise.all(urls.filter(Boolean).map(async (u) => {
      const href = new URL(String(u), base).href;
      if (!blobs.has(href)) blobs.set(href, await cache.scriptUrl(href));
    }));
  };
  // The page hears what the cache did just before it hears BusyTeX is ready.
  const plainPost = self.postMessage.bind(self);
  self.postMessage = (message, ...rest) => {
    if (message && message.initialized) {
      plainPost({ asset_cache: { ...cache.stats } });
      cache.dropOthers().catch(() => {});
    }
    return plainPost(message, ...rest);
  };

  const response = await cache.fetch(asset);
  if (!response.ok) {
    throw new Error(`could not fetch the BusyTeX worker (HTTP ${response.status})`);
  }
  const source = await response.text();
  const imported = [];
  const patched = source.replace(
    /\bimportScripts\s*\(\s*(["'])(.*?)\1\s*\)/g,
    (_, _quote, path) => {
      const href = new URL(path, base).href;
      imported.push(href);
      return `importScripts(${JSON.stringify(href)})`;
    }
  );
  await ahead(imported);
  new Function(patched)();
  if (typeof self.onmessage !== "function") {
    throw new Error("the BusyTeX worker installed no message handler");
  }
  inner = self.onmessage;
  const formats = new TabFormats();
  let runs = null;
  let preparing = null;
  const handle = (event) => {
    // A format is being made and checked: one engine, one job at a time.
    if (preparing) { preparing.then(() => handle(event)); return; }
    const data = event && event.data;
    // Between compiles: the last document's preamble as a format, for its
    // next one (busytex-format.js). A compile asked for meanwhile waits for it.
    if (data && data.prepare_format) {
      preparing = (runs ? runs.prepare() : Promise.resolve({ state: "skipped", ms: 0 })).then(
        (format) => self.postMessage({ request_id: data.request_id, format }),
        (err) => { formats.refuse(); self.postMessage({ request_id: data.request_id, format: { state: "refused", reason: String(err && err.message || err), ms: 0 } }); }).then(() => { preparing = null; });
      return;
    }
    if (!data || !Object.prototype.hasOwnProperty.call(data, "read_project_file")) {
      // A compile: the pipeline exists once the page's first message has
      // been handled, and is shaped once (shapeRuns() keeps to itself after).
      if (data && data.files && self.pipeline) {
        runs = shapeRuns(self.pipeline, { decodeCaretEscapes, formats });
        // Stop on first error, for this compile's engine runs.
        if (runs) runs.halt = !!data.halt_on_error;
        // The files among this compile's that its last one wrote (busytex.js).
        if (runs) runs.carried = data.carried_files || null;
        // From scratch: the preamble too is read, not loaded.
        if (runs) runs.clean = !!data.from_scratch;
      }
      return inner(event);
    }
    readProjectFile(data);
  };
  // The first message names the engine's script and the packs' loaders,
  // which the pipeline loads with importScripts(): they are fetched through
  // the cache first. Messages keep their order behind it; each is handed
  // over once those before it were, not once they finished, as before.
  let turn = Promise.resolve();
  const outer = (event) => {
    const data = event && event.data;
    turn = turn.then(async () => {
      if (data && data.busytex_js) {
        await ahead([data.busytex_js, ...(data.preload_data_packages_js || []), ...(data.data_packages_js || [])]);
      }
      if (data && data.files && data.remote_endpoint && !(await remoteFor(data.remote_endpoint))) {
        delete data.remote_endpoint;
      }
      handle(event);
    }).catch((err) => self.postMessage({ exception: `BusyTeX could not handle a message: ${err && err.message ? err.message : err}` }));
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
