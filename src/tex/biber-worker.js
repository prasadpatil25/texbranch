// The worker behind src/tex/biber.js: BusyTeX's standalone biber, run for a
// machine compile's .bcf.
//
// biber.js is an Emscripten classic script, not a module, so this worker is
// classic too and importScripts() loads it on first use. The Perl tree rides
// biber.data, preloaded into the module's own filesystem; the compiled wasm
// is kept for the next run, but the module itself is fresh every time because
// Perl tears down its interpreter on exit (busytex_biber.js's rule).
//
// Project files keep their relative paths. BusyTeX's loader flattens them,
// which is wrong for \addbibresource{bib-database/references.bib}: biber
// resolves the .bcf's paths from the working directory, and a basename there
// would not find the file. The .bcf and every .bib are written first, then
// biber runs in that directory.

"use strict";

let loaded = null;

self.onmessage = async ({ data }) => {
  if (!data || typeof data !== "object" || !data.id) return;
  try {
    const result = await run(data);
    self.postMessage({ id: data.id, bbl: result.bbl, output: result.output });
  } catch (err) {
    self.postMessage({
      id: data.id,
      error: err && err.message ? err.message : String(err),
      output: (err && err.output) || ""
    });
  }
};

function assets(data) {
  if (!loaded) {
    const promise = (async () => {
      importScripts(data.biber_js);
      const factory = self.biber;
      if (typeof factory !== "function") throw new Error("biber.js did not define biber()");
      const response = await fetch(data.biber_wasm);
      if (!response.ok) throw new Error(`biber.wasm answered HTTP ${response.status}`);
      const compiled = await WebAssembly.compile(await response.arrayBuffer());
      return { factory, compiled, wasm: data.biber_wasm, data: data.biber_data };
    })();
    loaded = promise;
    promise.catch(() => { if (loaded === promise) loaded = null; });
  }
  return loaded;
}

function tail(text, length = 4000) {
  const value = String(text);
  return value.length > length ? value.slice(-length) : value;
}

async function run(data) {
  const { factory, compiled, wasm, data: dataUrl } = await assets(data);
  let output = "";
  const print = (text) => {
    const line = String(text);
    output += line + "\n";
    self.postMessage({ id: data.id, print: line });
  };
  const Module = {
    noInitialRun: true,
    locateFile: (path) =>
      path.endsWith(".wasm") ? wasm : path.endsWith(".data") ? dataUrl : path,
    instantiateWasm(imports, success) {
      WebAssembly.instantiate(compiled, imports)
        .then((instance) => success(instance))
        .catch((err) => { throw new Error("biber.wasm could not start: " + err); });
      return {};
    },
    print,
    printErr: print
  };
  const module = await factory(Module);
  const FS = module.FS;
  const work = "/home/web_user/biber";
  if (!FS.analyzePath(work).exists) FS.mkdirTree(work);
  FS.chdir(work);

  const write = (path, contents) => {
    const clean = String(path).replace(/^\.?\//, "");
    if (!clean || clean.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error(`refusing the path ${JSON.stringify(path)}`);
    }
    const target = `${work}/${clean}`;
    const dir = target.slice(0, target.lastIndexOf("/"));
    if (!FS.analyzePath(dir).exists) FS.mkdirTree(dir);
    FS.writeFile(target, contents instanceof Uint8Array ? contents : new TextEncoder().encode(String(contents)));
  };

  for (const file of data.files || []) write(file.path, file.contents);
  const bcf = `${data.job}.bcf`;
  const bbl = `${data.job}.bbl`;
  write(bcf, data.bcf);

  const argv = ["/opt/perl-wasm/bin/biber", "--output-format=bbl", `--outfile=${bbl}`, "--nolog", bcf];
  print("$ biber " + argv.slice(1).join(" "));
  let code = 0;
  try {
    code = module.callMain(argv);
  } catch (err) {
    code = err && typeof err.status === "number" ? err.status : 1;
    if (err && err.message) print(err.message);
  }
  if (code !== 0) {
    const err = new Error(`biber exited ${code}`);
    err.output = tail(output);
    throw err;
  }
  const target = `${work}/${bbl}`;
  if (!FS.analyzePath(target).exists) {
    const err = new Error("biber wrote no .bbl");
    err.output = tail(output);
    throw err;
  }
  return { bbl: FS.readFile(target), output: tail(output) };
}
