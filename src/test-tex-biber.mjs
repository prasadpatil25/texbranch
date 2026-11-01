// Tests for the machine compile's browser biber.
//
// The worker itself owns the WASM and is exercised by the smoke test; this
// suite pins the main thread's contract: where the assets and worker are
// found, that the .bcf and every .bib travel as bytes with their relative
// paths (a flattened name misses \addbibresource{bib-database/x.bib}), that
// output and errors come back, and that Stop terminates the worker instead of
// leaving the compile waiting on a synchronous WASM call. Where BusyTeX's
// assets are beside the image, the worker script also runs once on the real
// biber, for a citation key outside ASCII (the last block says why).
//
// Run with: node src/test-tex-biber.mjs

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BiberRunner, biberAssetUrls, biberWorkerUrl } from "./tex/biber.js";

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
const bytes = (text) => new TextEncoder().encode(text);
const text = (value) => new TextDecoder().decode(value);

class FakeWorker {
  static last = null;
  static respond = null;
  constructor(url) {
    this.url = url;
    this.posted = [];
    this.terminated = false;
    FakeWorker.last = this;
  }
  postMessage(data) {
    this.posted.push(data);
    if (FakeWorker.respond) setTimeout(() => FakeWorker.respond(this, data), 0);
  }
  terminate() {
    this.terminated = true;
  }
}

console.log("\nwhere the worker and its assets live");
{
  eq("the worker sits beside src/tex/biber.js", biberWorkerUrl().endsWith("/src/tex/biber-worker.js"), true);
  eq("and the assets are BusyTeX's, beside the TeX image", biberAssetUrls(base), {
    biber_js: "https://example.test/busytex/biber.js",
    biber_wasm: "https://example.test/busytex/biber.wasm",
    biber_data: "https://example.test/busytex/biber.data"
  });
}

console.log("\na run carries the control file and every .bib byte");
{
  FakeWorker.last = null;
  const bcf = bytes("<?xml version=\"1.0\"?><bcf:controlfile/>");
  const bib = bytes("@book{knuth, title={The TeXbook}}");
  let printed = "";
  FakeWorker.respond = (worker, request) => {
    worker.onmessage({ data: { print: "" } });
    worker.onmessage({ data: { print: "$ biber --output-format=bbl main.bcf" } });
    worker.onmessage({ data: { id: request.id, bbl: bytes("\\entry{knuth}"), output: "$ biber\n" } });
  };
  const runner = new BiberRunner({ assets: base, WorkerImpl: FakeWorker });
  const result = await runner.run({
    job: "main",
    bcf,
    files: [{ path: "bib-database/references.bib", contents: bib }],
    onOutput: (line) => { printed += line; }
  });
  const worker = FakeWorker.last;
  eq("the worker is created from that URL", worker.url, biberWorkerUrl());
  eq("one request was posted", worker.posted.length, 1);
  const request = worker.posted[0];
  eq("with the job", request.job, "main");
  eq("the .bcf bytes", [...request.bcf], [...bcf]);
  eq("the .bib path is not flattened", request.files.map((file) => file.path), ["bib-database/references.bib"]);
  eq("nor are its bytes", [...request.files[0].contents], [...bib]);
  eq("the assets travel with the request", [request.biber_js, request.biber_wasm, request.biber_data],
     ["https://example.test/busytex/biber.js", "https://example.test/busytex/biber.wasm",
      "https://example.test/busytex/biber.data"]);
  eq("the .bbl comes back", text(result.bbl), "\\entry{knuth}");
  eq("and the worker's output does", result.output, "$ biber\n");
  eq("the prints were forwarded", printed, "$ biber --output-format=bbl main.bcf");
  runner.stop();
}

console.log("\na control file whose citation keys carry a caret escape reaches biber decoded");
{
  FakeWorker.last = null;
  const escaped = bytes("\\citation{s^^c3^^bcnkel2025}");
  FakeWorker.respond = (worker, request) => {
    worker.onmessage({ data: { print: "" } });
    worker.onmessage({ data: { print: "$ biber --output-format=bbl main.bcf" } });
    worker.onmessage({ data: { id: request.id, bbl: bytes("\\entry{knuth}"), output: "$ biber\n" } });
  };
  const runner = new BiberRunner({ assets: base, WorkerImpl: FakeWorker });
  const result = await runner.run({ job: "main", bcf: escaped, files: [] });
  eq("the escape is decoded to the key's own bytes",
     [...FakeWorker.last.posted[0].bcf], [...bytes("\\citation{s\u00fcnkel2025}")]);
  eq("the .bbl still comes back", text(result.bbl), "\\entry{knuth}");
  eq("and the runner remembers the run it just made", text(runner.last.bcf), "\\citation{s\u00fcnkel2025}");
  eq("with the job and the .bbl beside it",
     [runner.last.job, text(runner.last.bbl)], ["main", "\\entry{knuth}"]);
  runner.stop();
}

console.log("\na worker failure rejects with its output");
{
  FakeWorker.last = null;
  FakeWorker.respond = (worker, request) => {
    worker.onmessage({ data: { id: request.id, error: "biber exited 2", output: "ERROR - Cannot find refs.bib" } });
  };
  const runner = new BiberRunner({ assets: base, WorkerImpl: FakeWorker });
  let caught = null;
  try {
    await runner.run({ job: "main", bcf: "not really a bcf", files: [] });
  } catch (err) {
    caught = err;
  }
  check("the error names the worker's message", caught && /biber exited 2/.test(caught.message), caught && caught.message);
  eq("and carries its output", caught && caught.output, "ERROR - Cannot find refs.bib");
  eq("a string .bcf reached the worker as bytes", text(FakeWorker.last.posted[0].bcf), "not really a bcf");
  runner.stop();
}

console.log("\nStop terminates the worker and rejects the wait");
{
  FakeWorker.last = null;
  FakeWorker.respond = null;
  const runner = new BiberRunner({ assets: base, WorkerImpl: FakeWorker });
  const waiting = runner.run({ job: "main", bcf: bytes("bcf"), files: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const worker = FakeWorker.last;
  check("the worker is running", worker && !worker.terminated);
  runner.stop();
  check("Stop terminated it", worker.terminated);
  let caught = null;
  try { await waiting; } catch (err) { caught = err; }
  check("the compile's wait is cancelled", caught && caught.cancelled === true, caught && caught.message);
  const next = runner.run({ job: "main", bcf: bytes("bcf"), files: [] });
  next.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  check("a second run starts a new worker", FakeWorker.last !== worker && !FakeWorker.last.terminated);
  runner.stop();
}

console.log("\nno Worker and no answer are errors, not silence");
{
  const runner = new BiberRunner({ WorkerImpl: null });
  let caught = null;
  try { await runner.run({ job: "main", bcf: bytes("bcf"), files: [] }); } catch (err) { caught = err; }
  check("a page without workers is told so", caught && /Web Worker/.test(caught.message), caught && caught.message);

  FakeWorker.last = null;
  FakeWorker.respond = null;
  const silent = new BiberRunner({ assets: base, WorkerImpl: FakeWorker, timeoutMs: 25 });
  let late = null;
  try { await silent.run({ job: "main", bcf: bytes("bcf"), files: [] }); } catch (err) { late = err; }
  check("a worker that never answers times out", late && /stopped answering/.test(late.message), late && late.message);
  check("and is terminated", FakeWorker.last.terminated);
}

// The worker script itself, on BusyTeX's real biber, where the assets are
// beside the image (node spikes/tex/busytex.mjs; gitignored). The build's
// XML::LibXML returns the .bcf's text as undecoded UTF-8 bytes, so a key
// outside ASCII never matched the .bib's (decoded) key: a user's
// \cite{sünkel2025...} came back \missing and printed undefined. The control
// file is the smallest biber 2.21 accepts; without the worker's UTF-8 module
// it gives `\missing{suÌnkel2025}` and no entry.
console.log("\nthe worker's biber finds a citation key outside ASCII");
{
  const assets = new URL("../spikes/tex/image/busytex/", import.meta.url);
  const asset = (name) => fileURLToPath(new URL(name, assets));
  if (!["biber.js", "biber.wasm", "biber.data"].every((name) => existsSync(asset(name)))) {
    console.log("  SKIP  BusyTeX's biber is not beside the image (node spikes/tex/busytex.mjs builds it)");
  } else {
    const bcf = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<bcf:controlfile version="3.11" bltxversion="3.21" xmlns:bcf="https://sourceforge.net/projects/biblatex">`,
      `  <bcf:options component="biblatex" type="global">`,
      `    <bcf:option type="singlevalued"><bcf:key>sortingtemplatename</bcf:key><bcf:value>nty</bcf:value></bcf:option>`,
      `  </bcf:options>`,
      `  <bcf:optionscope type="GLOBAL">`,
      `    <bcf:option datatype="xml">sortingtemplate</bcf:option>`,
      `    <bcf:option datatype="string">sortingtemplatename</bcf:option>`,
      `  </bcf:optionscope>`,
      `  <bcf:datafieldset name="setnames"><bcf:member datatype="name" fieldtype="list"/></bcf:datafieldset>`,
      `  <bcf:datafieldset name="settitles"><bcf:member field="title"/></bcf:datafieldset>`,
      `  <bcf:inheritance><bcf:defaults inherit_all="true" override_target="false"></bcf:defaults></bcf:inheritance>`,
      `  <bcf:uniquenametemplate name="global">`,
      `    <bcf:namepart order="1" base="1">family</bcf:namepart>`,
      `    <bcf:namepart order="2">given</bcf:namepart>`,
      `  </bcf:uniquenametemplate>`,
      `  <bcf:presort>mm</bcf:presort>`,
      `  <bcf:bibdata section="0">`,
      `    <bcf:datasource type="file" datatype="bibtex" glob="false">bib-database/refs.bib</bcf:datasource>`,
      `  </bcf:bibdata>`,
      `  <bcf:section number="0">`,
      `    <bcf:citekey order="1" intorder="1">s\u00fcnkel2025</bcf:citekey>`,
      `    <bcf:citekey order="2" intorder="1">plain2024</bcf:citekey>`,
      `  </bcf:section>`,
      `  <bcf:sortingtemplate name="nty">`,
      `    <bcf:sort order="1"><bcf:sortitem order="1">title</bcf:sortitem></bcf:sort>`,
      `  </bcf:sortingtemplate>`,
      `  <bcf:datalist section="0" name="nty/global//global/global/global" type="entry" sortingtemplatename="nty"`,
      `                sortingnamekeytemplatename="global" labelprefix="" uniquenametemplatename="global"`,
      `                labelalphanametemplatename="global" namehashtemplatename="global">`,
      `  </bcf:datalist>`,
      `</bcf:controlfile>`,
      ``
    ].join("\n");
    const bib = "@misc{s\u00fcnkel2025,\n  title = {Quantum Circuit Construction},\n" +
      "  author = {Leo S\u00fcnkel and Michael K\u00f6lle},\n  year = {2025},\n}\n" +
      "@misc{plain2024,\n  title = {Plain},\n  author = {Ann Author},\n  year = {2024},\n}\n";

    const answer = await realWorker({
      id: 1,
      job: "job",
      bcf: bytes(bcf),
      files: [{ path: "bib-database/refs.bib", contents: bytes(bib) }],
      biber_js: asset("biber.js"),
      biber_wasm: asset("biber.wasm"),
      biber_data: asset("biber.data")
    });
    const bbl = answer.bbl ? text(answer.bbl) : "";
    check("the worker answers with a .bbl", !answer.error && bbl.length > 0, answer.error || answer.output);
    check("the key outside ASCII is an entry, spelled as its own UTF-8",
      bbl.includes("\\entry{s\u00fcnkel2025}{misc}"), bbl.slice(0, 400));
    check("and nothing is missing", !bbl.includes("\\missing"), (bbl.match(/\\missing\{[^}]*\}/) || [""])[0]);
    check("the ASCII key beside it resolves too", bbl.includes("\\entry{plain2024}{misc}"));
    check("the console line reads as biber's command, not perl's",
      /^\$ biber --output-format=bbl /m.test(answer.output || "") && !/RRDBiberUTF8/.test(answer.output || ""),
      answer.output);
  }
}

/**
 * src/tex/biber-worker.js run as the page runs it, with Node standing in for
 * the worker's globals: importScripts evaluates biber.js (an Emscripten
 * script that also runs under Node), fetch reads the file. Emscripten's
 * preload cache complains on the console that IndexedDB is a browser's;
 * that is muted for the run.
 */
async function realWorker(request) {
  const source = readFileSync(new URL("./tex/biber-worker.js", import.meta.url), "utf8");
  const require = createRequire(import.meta.url);
  let answer;
  const done = new Promise((resolve) => { answer = resolve; });
  const self = {
    postMessage(data) {
      if (data && data.id === request.id && ("bbl" in data || "error" in data)) answer(data);
    }
  };
  const importScripts = (path) => {
    const code = readFileSync(path, "utf8");
    self.biber = new Function("require", "process", "__dirname", "__filename", `${code}\nreturn biber;`)(
      require, process, dirname(path), path);
  };
  const fetchFile = async (path) => new Response(readFileSync(path));
  new Function("self", "importScripts", "fetch", source)(self, importScripts, fetchFile);
  const quiet = { error: console.error, warn: console.warn };
  console.error = console.warn = () => {};
  try {
    self.onmessage({ data: request });
    return await done;
  } finally {
    console.error = quiet.error;
    console.warn = quiet.warn;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failures: " + failures.join(", "));
  process.exit(1);
}
