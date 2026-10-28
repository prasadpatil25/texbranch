// Tests for the machine compile's browser biber.
//
// The worker itself owns the WASM and is exercised by the smoke test; this
// suite pins the main thread's contract: where the assets and worker are
// found, that the .bcf and every .bib travel as bytes with their relative
// paths (a flattened name misses \addbibresource{bib-database/x.bib}), that
// output and errors come back, and that Stop terminates the worker instead of
// leaving the compile waiting on a synchronous WASM call.
//
// Run with: node src/test-tex-biber.mjs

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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failures: " + failures.join(", "));
  process.exit(1);
}
