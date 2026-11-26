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

// The build's XML::LibXML hands every string back as its UTF-8 bytes, the
// utf8 flag off (libxml2 2.9.14 under Perl 5.38: `s\x{fc}n` parses to
// 73 c3 bc 6e, utf8=0), where the native module answers characters. biber
// reads the .bcf through XML::LibXML::Simple::XMLin and the .bib through
// btparse, which decodes, so a citation key outside ASCII came from the
// control file as bytes and from the database as characters, and never
// matched: sünkel's entry was "not found", and the .bbl's \missing{} named
// the bytes encoded a second time (su^^c3^^8c^^c2^^88nkel...). Escaping the
// key as &#252; does not help -- a character reference comes back as bytes
// too. So the worker loads a module of its own before biber (UTF8_FIX, by
// -M) that wraps XMLin and decodes every byte string in its answer that is
// valid UTF-8, which is what the native module returns; a string already
// decoded, or ASCII, is left alone, so a build that is fixed is unaffected.
const UTF8_FIX_DIR = "/home/web_user/rrd-perl";
const UTF8_FIX = String.raw`package RRDBiberUTF8;
use strict;
use warnings;
use XML::LibXML::Simple ();
my $xmlin = \&XML::LibXML::Simple::XMLin;
sub text {
  my ($s) = @_;
  return $s if !defined $s || ref $s || utf8::is_utf8($s) || $s !~ /[\x80-\xff]/;
  my $c = $s;
  return utf8::decode($c) ? $c : $s;
}
sub tree {
  my ($v) = @_;
  return { map { (text($_) => tree($v->{$_})) } keys %$v } if ref $v eq 'HASH';
  return [ map { tree($_) } @$v ] if ref $v eq 'ARRAY';
  return text($v);
}
{
  no warnings 'redefine';
  *XML::LibXML::Simple::XMLin = sub { tree($xmlin->(@_)) };
}
1;
`;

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

/**
 * biber.js and biber.wasm through this browser's copy (busytex-cache.js),
 * as BusyTeX's own worker takes its files; biber.data its loader keeps in
 * IndexedDB itself. Without Cache Storage -- the suite runs this script in
 * Node -- a plain fetch, as before.
 */
async function assetCache(scriptUrl) {
  const plain = { scriptUrl: async (u) => u, fetch: (u) => fetch(u) };
  if (!self.caches || !self.location) return plain;
  try {
    const { AssetCache } = await import(new URL("busytex-cache.js", self.location.href).href);
    return await AssetCache.open({ base: new URL(".", scriptUrl).href, caches: self.caches, fetch: (u, init) => fetch(u, init) });
  } catch {
    return plain;
  }
}

function assets(data) {
  if (!loaded) {
    const promise = (async () => {
      const cache = await assetCache(data.biber_js);
      importScripts(await cache.scriptUrl(data.biber_js));
      const factory = self.biber;
      if (typeof factory !== "function") throw new Error("biber.js did not define biber()");
      const response = await cache.fetch(data.biber_wasm);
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
  if (!FS.analyzePath(UTF8_FIX_DIR).exists) FS.mkdirTree(UTF8_FIX_DIR);
  FS.writeFile(`${UTF8_FIX_DIR}/RRDBiberUTF8.pm`, new TextEncoder().encode(UTF8_FIX));

  const perl = [`-I${UTF8_FIX_DIR}`, "-MRRDBiberUTF8"];
  const args = ["--output-format=bbl", `--outfile=${bbl}`, "--nolog", bcf];
  const argv = [...perl, "/opt/perl-wasm/bin/biber", ...args];
  print("$ biber " + args.join(" "));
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
