// Boot the TeX page in a real browser and use it, end to end.
//
// The suites run the engine in Node and the page's pure parts in Node; the
// browser checks so far loaded the page and drove pieces of it with a fake
// host poked into its state. Nothing booted a machine. That is how two bugs
// shipped that only a booted tab could show: the lease keeper called
// setTimeout off its window ("Illegal invocation", lease never renewed), and
// a token with a zero-width character made fetch refuse the header. This
// script is the missing run: headless Chrome, the real page, the real
// GitHubHost adapter, the local TeX image streamed by range requests, and a
// v86 machine booted from it -- then an edit, the autosave lanes, a compile,
// a sync and the history view, each checked against what the branch holds.
//
//   node tools/smoke-tex.mjs                 against an in-memory GitHub
//                                            (tools/fake-git-host.mjs)
//   node tools/smoke-tex.mjs --real          against github.com: GITHUB_TOKEN
//                                            and RRD_REPO (owner/repo) from
//                                            the environment; a throwaway
//                                            opencode-smoke-* branch, deleted
//                                            at the end with its -lease
//   node tools/smoke-tex.mjs --busytex       also compile the same project
//                                            in the tab, with BusyTeX's
//                                            XeLaTeX and pdfLaTeX; needs
//                                            spikes/tex/image/busytex/ from
//                                            node spikes/tex/busytex.mjs
//   node tools/smoke-tex.mjs --resume        the above, then upload
//                                            texs/resume and compile it; the
//                                            check for Lato and Font Awesome 5:
//                                            BusyTeX unpacks Lato's container
//                                            in the machine's memory
//   node tools/smoke-tex.mjs --rrd           with --busytex, upload texs/rrd and
//                                            compile its main paper under
//                                            BusyTeX: IEEEtran, the algorithm
//                                            styles and IEEEtran.bst from the
//                                            machine's TeX tree, which the
//                                            packs lack
//   node tools/smoke-tex.mjs --inria         with --busytex, upload texs/inria
//                                            and compile the poster with
//                                            BusyTeX's XeLaTeX, its fonts and
//                                            packages from the machine, then
//                                            with XeLaTeX on the machine,
//                                            which installs them; code by
//                                            listings, citations by bibtex
//   node tools/smoke-tex.mjs --shell         compile a document whose package
//                                            runs a program the machine cannot
//                                            (minted's), and check the page
//                                            names the program and why
//   node tools/smoke-tex.mjs --install      also compile a document whose
//                                            package is absent from the image,
//                                            so tlmgr installs it from the
//                                            baked TeX Live mirror
//   node tools/smoke-tex.mjs --biber        also compile a biblatex document;
//                                            the image has no biber, so the
//                                            page runs BusyTeX's in the tab and
//                                            the next pass typesets its .bbl;
//                                            with --busytex, its pdfLaTeX
//                                            lane does the same from its .bcf
//   node tools/smoke-tex.mjs --no-remote    with any of the BusyTeX runs, the
//                                            tab's engine without mid-run
//                                            requests (src/tex/remote.js), to
//                                            compare: each BusyTeX compile's
//                                            timing says its compiles, engine
//                                            runs and fetches
//
// Needs spikes/tex/image/tex-disk.img (the page boots from it) and Chrome
// (CHROME, or the default install path). The token is typed into the page
// over the DevTools protocol and never printed; nothing reads .env.
//
// Seams, both in a copy of tex.js served under another name, never in the
// page itself: the host's endpoint (for the fake), and window.__smoke, a
// handle on the editor and state the driver reads and types through.

import http from "node:http";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { join, extname, dirname, normalize } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFakeGitHost } from "./fake-git-host.mjs";
import { auditBothThemes } from "./contrast.mjs";

const ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), ".."));
const REAL = process.argv.includes("--real");
const KEEP = process.argv.includes("--keep");
const RESUME = process.argv.includes("--resume");
const INSTALL = process.argv.includes("--install");
const RRD = process.argv.includes("--rrd");
const INRIA = process.argv.includes("--inria");
const SHELL = process.argv.includes("--shell");
const ETSII_MACHINE = process.argv.includes("--etsii-machine");
const ETSII = ETSII_MACHINE || process.argv.includes("--etsii");
const BIBER = process.argv.includes("--biber");
// The tab's engine without its mid-run requests (src/tex/remote.js), for
// comparing a run with them: the scan before a compile and the log's rounds
// alone, as before the service worker.
const NO_REMOTE = process.argv.includes("--no-remote");
const BUSYTEX = RESUME || RRD || INRIA || ETSII || process.argv.includes("--busytex");
const PORT = Number(process.env.SMOKE_PORT || 8017);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT || 9337);
const CHROME = process.env.CHROME ||
  ["C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"]
    .find((p) => existsSync(p));

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png"
};

// ------------------------------------------------------------------- setup

if (!existsSync(join(ROOT, "spikes/tex/image/tex-disk.img"))) {
  console.error("no spikes/tex/image/tex-disk.img: build the TeX image first (spikes/tex/build-image.mjs)");
  process.exit(2);
}
if (!CHROME) { console.error("no Chrome found; set CHROME"); process.exit(2); }
if (BUSYTEX && !existsSync(join(ROOT, "spikes/tex/image/busytex/busytex.wasm"))) {
  console.error("--busytex needs spikes/tex/image/busytex/; run node spikes/tex/busytex.mjs");
  process.exit(2);
}
if (BIBER && !existsSync(join(ROOT, "spikes/tex/image/busytex/biber.wasm"))) {
  console.error("--biber needs spikes/tex/image/busytex/biber.wasm; run node spikes/tex/busytex.mjs");
  process.exit(2);
}

let owner = "smoke";
let repo = "rrd";
let token = "smoke-token-not-a-secret";
let fake = null;
let realHost = null;
if (REAL) {
  token = process.env.GITHUB_TOKEN || "";
  const named = String(process.env.RRD_REPO || "").replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
  [owner, repo] = named.split("/");
  if (!token || !owner || !repo) {
    console.error("--real needs GITHUB_TOKEN and RRD_REPO=owner/repo in the environment");
    process.exit(2);
  }
  const { createHost } = await import("../src/host/index.js");
  realHost = createHost("github", { token, owner, repo });
} else {
  fake = createFakeGitHost({ owner, repo });
}
const branch = `opencode-smoke-${Date.now().toString(36)}`;

// The page, with its two seams.
function smokePage() {
  return readFileSync(join(ROOT, "app/tex.html"), "utf8").replace('src="./tex.js"', 'src="./tex-smoke.js"');
}
function smokeScript() {
  let js = readFileSync(join(ROOT, "app/tex.js"), "utf8");
  const create = "state.host = createHost(kind, { token, owner, repo, governor: state.governor, ...tokenRenewal(token) });";
  if (!js.includes(create)) throw new Error("tex.js no longer creates its host where the smoke test expects");
  if (!REAL) {
    js = js.replace(create,
      "state.host = createHost(kind, { token, owner, repo, governor: state.governor, ...tokenRenewal(token), endpoint: `${location.origin}/__github` });");
  }
  // The starter's preamble dumps in seconds, under the page's bar for keeping
  // a format between sessions; the copy keeps any, so a reload can bring one back.
  const keep = "const KEEP_FORMAT_MS = 8000;";
  if (!js.includes(keep)) throw new Error("tex.js no longer sets KEEP_FORMAT_MS where the smoke test expects");
  js = js.replace(keep, "const KEEP_FORMAT_MS = 0;");
  return js + "\nwindow.__smoke = { view, state, viewer, historyView, planner, texFiles, guestRun, refreshFiles, setMain, busytexCompiler, objectCache, copies, guestLock, pendingSaves, ensureChroot, biberRunner, theme, applyTheme };\n";
}

// Static files with Range and HEAD, the way serve.py serves them: v86 streams
// the 2.5 GB image by range, and boot asks its length with HEAD.
const server = http.createServer(async (req, res) => {
  try {
    const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (fake && url.startsWith("/__github/")) return await fake.handle(req, res, url.slice("/__github".length) + new URL(req.url, "http://x").search);
    if (url === "/app/tex-smoke.html") { res.writeHead(200, { "content-type": "text/html" }); return res.end(smokePage()); }
    if (url === "/app/tex-smoke.js") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(smokeScript()); }
    const path = normalize(join(ROOT, url));
    if (!path.startsWith(ROOT) || !existsSync(path) || statSync(path).isDirectory()) { res.writeHead(404); return res.end(); }
    const size = statSync(path).size;
    const headers = {
      "content-type": TYPES[extname(path)] || "application/octet-stream",
      "accept-ranges": "bytes", "cache-control": "no-store"
    };
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (range) {
      const start = range[1] ? Number(range[1]) : size - Number(range[2]);
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
      if (req.method === "HEAD") return res.end();
      return createReadStream(path, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, "content-length": size });
    if (req.method === "HEAD") return res.end();
    createReadStream(path).pipe(res);
  } catch (err) {
    res.writeHead(500); res.end(String(err.message));
  }
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

// ------------------------------------------------------------------- chrome

const profile = mkdtempSync(join(tmpdir(), "rrd-smoke-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
  "--window-size=1500,1000", "--no-first-run", "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding", "about:blank"
], { stdio: "ignore" });

async function pageTarget() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error("Chrome did not open its DevTools port");
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const ws = new WebSocket(await pageTarget());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let nextId = 0;
const pending = new Map();
const pageErrors = [];
ws.addEventListener("message", (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    pageErrors.push((d.exception && d.exception.description) || d.text);
  }
  // The page asks before it is left with work not on the branch; some
  // reloads here leave it so on purpose. Chrome asks only after a real user
  // gesture, which this driver never makes, but a question left open would
  // hang the navigation, so one is answered.
  if (msg.method === "Page.javascriptDialogOpening" && msg.params.type === "beforeunload") {
    ws.send(JSON.stringify({ id: ++nextId, method: "Page.handleJavaScriptDialog", params: { accept: true } }));
  }
});
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
/** Evaluate in the page. The expression is never printed: it may hold the token. */
async function page(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) {
    throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) ||
                    r.result.exceptionDetails.text);
  }
  return r.result.result.value;
}

// ------------------------------------------------------------------- checks

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `   [${detail}]` : ""}`);
}

let shownLog = 0;
/** The page's own console (#log), as it grows: the run's narrative. */
async function echoLog() {
  const lines = await page(`[...document.querySelectorAll("#log > div")].map((d) => d.textContent)`);
  for (const line of lines.slice(shownLog)) console.log(`      | ${line}`);
  shownLog = lines.length;
}

async function waitFor(label, expression, timeoutMs, pollMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await echoLog();
    const value = await page(expression).catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${label}`);
    await sleep(pollMs);
  }
}

// How long the steps a user waits on took, wall clock from the click, polled
// at 100 ms: the numbers boot and compile changes are judged by. Printed at
// the end beside the compile chain's own account of the engine's share.
const timings = [];
async function timed(label, click, expression, timeoutMs) {
  const logAt = (await logLines()).length;
  const started = Date.now();
  await page(click);
  const value = await waitFor(label, expression, timeoutMs, 100);
  timings.push({ label, ms: Date.now() - started, logAt });
  return value;
}
async function noteEngine() {
  timings[timings.length - 1].engine = await page(`(() => { const r = __smoke.state.lastResult;
    return r ? { totalMs: r.totalMs, passes: (r.passes || []).map((p) => p.ms) } : null; })()`);
}
// A BusyTeX compile's own account: its compiles (the first, and one more for
// each round of files its log named missing), its engine runs, and the files
// the service worker answered while they ran.
async function noteBusy() {
  const entry = timings[timings.length - 1];
  const r = await page(`(() => { const r = __smoke.state.lastResult; const p = r && r.passes && r.passes[0];
    return p ? { attempts: p.attempts, runs: p.runs, skipped: p.skipped, fromTree: (r.fromTree || []).length } : null; })()`);
  const fetched = (await logLines()).slice(entry.logAt).filter((l) => /the tab's engine fetched /.test(l)).length;
  entry.busy = r ? { ...r, fetched } : null;
}

/** The branch as the host has it: paths, commit messages, and a file reader. */
async function branchState(name) {
  if (fake) {
    const snap = fake.snapshot(name);
    return snap && { paths: snap.paths, messages: snap.messages, read: async (p) => snap.read(p) };
  }
  const ref = await realHost.resolveRef(name);
  if (!ref) return null;
  const entries = await realHost.readTree(ref.tree);
  const log = await realHost.history(name, { limit: 50 });
  return {
    paths: entries.map((e) => e.path),
    messages: log.map((c) => c.message),
    read: async (p) => {
      const entry = entries.find((e) => e.path === p);
      return entry ? Buffer.from(await realHost.readObject(entry.id)) : null;
    }
  };
}

async function waitForBranch(label, test, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await echoLog();
    const state = await branchState(branch).catch(() => null);
    if (state && await test(state)) return state;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${label}`);
    await sleep(2000);
  }
}

const MIN = 60 * 1000;
const machineCommits = (s) => s.messages.filter((m) => !/^project:/.test(m)).length;

async function run() {
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/app/tex-smoke.html` });
  await waitFor("the page", `!!window.__smoke`, MIN);
  console.log(`\n${REAL ? `github.com ${owner}/${repo}` : "in-memory GitHub"}, branch ${branch}`);

  console.log("\nconnect");
  await page(`(() => {
    document.getElementById("hostKind").value = "github";
    document.getElementById("token").value = ${JSON.stringify(token)};
    document.getElementById("repo").value = ${JSON.stringify(`${owner}/${repo}`)};
    document.getElementById("branch").value = ${JSON.stringify(branch)};
    document.getElementById("connect").click();
  })()`);
  const connected = await waitFor("Connected", `/^Connected as/.test(document.getElementById("status").textContent) || (document.getElementById("status").className.includes("bad") && "bad:" + document.getElementById("status").textContent)`, MIN);
  record("connects through the real adapter", connected === true, String(connected));
  if (connected !== true) return;

  console.log("\nboot (the machine starts in the browser; minutes, not seconds)");
  const booted = await timed("boot: click to running", `document.getElementById("boot").click()`,
    `(__smoke.state.booted && /^Running/.test(document.getElementById("status").textContent)) || (document.getElementById("status").className.includes("bad") && "bad:" + document.getElementById("status").textContent)`,
    15 * MIN);
  record("boots from the image to a running machine", booted === true, String(booted));
  if (booted !== true) return;
  record("the lease is held and syncing is on", await page(`__smoke.state.syncable && !!__smoke.state.keeper && __smoke.state.keeper.holds()`));
  // An image built with a saved machine (spikes/tex/boot-state.mjs) is
  // restored, not booted; its clock reads the save until the page sets it.
  const imageRecord = JSON.parse(readFileSync(join(ROOT, "spikes/tex/image/image.json"), "utf8"));
  if (imageRecord.state) {
    record("the machine is restored from the image's saved state",
      await page(`[...document.querySelectorAll("#log > div")].some((d) => /restored from the image's saved machine/.test(d.textContent))`));
    const skew = await page(`(async () => {
      const out = await __smoke.guestRun("date +%s; echo rc=$?", { until: (t) => /rc=\\d+\\n/.test(t) && /~% $/.test(t) });
      const seconds = Number((out.match(/^(\\d{9,})$/m) || [])[1]);
      return Math.abs(seconds - Date.now() / 1000);
    })()`);
    record("with the guest's clock set to now", skew < 10, `${skew} s off`);
  }
  record("a starter main.tex is open as the main document",
    await page(`__smoke.state.currentFile === "main.tex" && __smoke.state.mainDoc === "main.tex"`));

  console.log("\nfirst edit: the branch does not exist yet, so the first sync is a full one");
  const typeLine = (text) => page(`(() => {
    const v = __smoke.view; const doc = v.state.doc.toString(); const at = doc.indexOf("\\\\end{document}");
    v.dispatch({ changes: { from: at, insert: ${JSON.stringify(text)} + "\\n" } });
  })()`);
  await typeLine("Smoke edit one.");
  const first = await waitForBranch("the branch with the first edit",
    async (s) => s.paths.includes("manifest.json") && String(await s.read("project/main.tex") || "").includes("Smoke edit one."),
    8 * MIN);
  record("the branch is born with the machine's manifest", first.paths.includes("manifest.json"));
  record("and the edit as an ordinary file", first.paths.includes("project/main.tex"));

  console.log("\nsecond edit: now the project lane alone");
  await waitFor("the machine head to be known", `!!__smoke.state.machine.head`, 2 * MIN);
  const before = machineCommits(await branchState(branch));
  await typeLine("Smoke edit two.");
  const second = await waitForBranch("the second edit",
    async (s) => String(await s.read("project/main.tex") || "").includes("Smoke edit two."), 3 * MIN);
  record("the second edit is a project commit", /^project:/.test(second.messages[0]), second.messages[0]);
  record("with no machine commit beside it", machineCommits(second) === before, `${machineCommits(second)} vs ${before}`);
  record("and the machine lane is still owed, for later", await page(`__smoke.planner.machineOwed`));

  console.log("\ncompile");
  // Done means drawn: the click-to-PDF a user waits through, viewer included.
  const shown = `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.viewer.pages.length > 0`;
  await timed("first machine compile: click to PDF", `document.getElementById("compile").click()`, shown, 15 * MIN);
  await noteEngine();
  await timed("second machine compile: click to PDF",
    `__smoke.state.lastResult = null; document.getElementById("compile").click()`, shown, 15 * MIN);
  await noteEngine();
  const compiled = await page(`(() => { const r = __smoke.state.lastResult;
    return { pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length, shown: __smoke.viewer.pages.length }; })()`);
  record("the compile writes a PDF", compiled.pdf, JSON.stringify(compiled));
  record("with no errors", compiled.errors === 0, JSON.stringify(compiled));
  record("and the viewer shows its pages", compiled.shown >= 1 && compiled.shown === compiled.pages, JSON.stringify(compiled));

  // Dragging the split between the editor and the PDF refits the PDF to its
  // pane. The refit ran inside the pane's ResizeObserver callback and
  // resized what it observed, which the browser reports as "ResizeObserver
  // loop completed with undelivered notifications" -- shown in the status bar
  // as a script error. The split is swept a frame at a time, as a drag does.
  console.log("\nresizing the panels");
  const resized = await page(`(async () => {
    const seen = [];
    const note = (e) => { if (/ResizeObserver/.test(e.message || "")) seen.push(e.message); };
    addEventListener("error", note);
    document.getElementById("zoomFit").click();
    const main = document.querySelector("main");
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const before = __smoke.viewer.scale;
    let changed = false;
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i <= 120; i++) {
        const t = round === 0 ? i / 120 : 1 - i / 120;
        const share = 0.2 + 0.6 * t;
        main.style.setProperty("--editor-fr", share + "fr");
        main.style.setProperty("--pdf-fr", (1 - share) + "fr");
        await frame();
        if (__smoke.viewer.scale !== before) changed = true;
      }
    }
    main.style.setProperty("--editor-fr", "0.5fr");
    main.style.setProperty("--pdf-fr", "0.5fr");
    await frame(); await frame();
    removeEventListener("error", note);
    return { seen: seen.length, first: seen[0] || null, changed, fit: __smoke.viewer.fit,
             status: document.getElementById("status").textContent };
  })()`);
  record("sweeping the split refits the PDF", resized.changed && resized.fit, JSON.stringify(resized));
  record("with no ResizeObserver loop", resized.seen === 0, JSON.stringify(resized));
  // The classic page, its first compile on screen: WCAG AA contrast for every
  // text and icon, light and dark (tools/contrast.mjs).
  const contrast = await auditBothThemes(page);
  record(`every text and icon meets WCAG AA contrast, light and dark (${contrast.checked} checked)`,
    contrast.checked > 0 && contrast.found.length === 0, contrast.found.slice(0, 4).join(" | "));
  record("and no script error in the status bar", !/Script error/.test(resized.status), resized.status);

  // What the page offers around the editor (AGENTS.md), used the way a reader
  // would: the wrapped, foldable editor, the page box, the compile's log
  // behind its status, the sync indicator, a .zip of the project, a drop on
  // the file tree, and a compile from scratch.
  console.log("\nthe page's tools around the editor");
  const tools = await page(`(async () => {
    const gutter = [...document.querySelectorAll("#editor .cm-foldGutter .cm-gutterElement")].map((e) => e.textContent);
    document.getElementById("compilestate").click();
    await new Promise((r) => requestAnimationFrame(() => r()));
    const rawlog = document.getElementById("rawlog").textContent;
    const shown = { tab: document.querySelector("#panel .tab.active").dataset.pane,
      log: /^This is pdfTeX/.test(rawlog) && /Output written on main\\.pdf/.test(rawlog) };
    document.querySelector('#panel .tab[data-pane="console"]').click();
    return { wrapping: __smoke.view.lineWrapping, folds: gutter.filter((t) => t === "\\u25be").length,
      page: document.getElementById("pageInput").value, count: document.getElementById("pageLabel").textContent,
      ...shown, sync: document.getElementById("syncstate").textContent };
  })()`);
  record("long lines wrap by default", tools.wrapping === true, JSON.stringify(tools));
  record("the document environment can fold", tools.folds >= 1, JSON.stringify(tools));
  record("the page box shows the page in view", tools.page === "1" && /^\/ \d+$/.test(tools.count), JSON.stringify(tools));
  record("the compile's status opens its whole log", tools.tab === "log" && tools.log, JSON.stringify(tools));
  record("the sync indicator says where the edits are",
    /^(synced|syncing…|unsaved|not syncing|\d+ to sync)$/.test(tools.sync), JSON.stringify(tools));

  // The download is caught at the anchor's click, and the archive read back.
  const zipped = await page(`(async () => {
    const original = HTMLAnchorElement.prototype.click;
    const caught = new Promise((resolve) => {
      HTMLAnchorElement.prototype.click = function () {
        if (!this.download) return original.call(this);
        HTMLAnchorElement.prototype.click = original;
        resolve({ name: this.download, href: this.href });
      };
    });
    document.getElementById("zipProject").click();
    const { name, href } = await caught;
    const bytes = new Uint8Array(await (await fetch(href)).arrayBuffer());
    const view = new DataView(bytes.buffer);
    const end = bytes.length - 22;
    let at = view.getUint32(end + 16, true);
    const names = [];
    for (let i = view.getUint16(end + 10, true); i > 0; i--) {
      const length = view.getUint16(at + 28, true);
      names.push(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + length)));
      at += 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    return { name, names, ended: view.getUint32(end, true) === 0x06054b50 };
  })()`);
  record("Download .zip hands over the project's sources", zipped.ended && zipped.names.includes("main.tex"), JSON.stringify(zipped));
  record("and leaves its build outputs and the compiled PDF out",
    !zipped.names.some((n) => /^main\.(pdf|aux|log|synctex\.gz)$/.test(n)), JSON.stringify(zipped));

  const dropped = await page(`(async () => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["dropped on the tree\\n"], "dropped.txt", { type: "text/plain" }));
    const sidebar = document.getElementById("sidebar");
    for (const type of ["dragenter", "dragover", "drop"]) {
      sidebar.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
    for (let i = 0; i < 300 && !__smoke.state.files.includes("dropped.txt"); i++) await new Promise((r) => setTimeout(r, 100));
    const read = await __smoke.texFiles.readMany(__smoke.guestRun, __smoke.state.emulator, ["dropped.txt"]);
    return { listed: __smoke.state.files.includes("dropped.txt"),
      text: new TextDecoder().decode(read.get("dropped.txt") || new Uint8Array()) };
  })()`);
  record("a file dropped on the tree is uploaded", dropped.listed && dropped.text === "dropped on the tree\n", JSON.stringify(dropped));
  // Clean is the run's last step (cleanCompile()): it drops the preamble
  // format, here and in the browser, which the checks below rely on.

  // Left alone after a clean compile, the page dumps the preamble as a format
  // in the background (src/tex/preamble.js); the compile after that loads it.
  // The compiles above follow each other too closely for the dump to finish:
  // each one stops it, which is the other half of the behaviour.
  console.log("\npreamble format");
  const dumped = await waitFor("the preamble dump",
    `[...document.querySelectorAll("#log > div")].some((d) => /preamble of main\\.tex is a format now/.test(d.textContent)) ||
     ([...document.querySelectorAll("#log > div")].some((d) => /preamble .* could not be dumped|preamble dump did not run/.test(d.textContent)) && "refused")`,
    3 * MIN);
  record("the preamble is dumped as a format once the machine is idle", dumped === true, String(dumped));
  await timed("machine compile with the preamble format: click to PDF",
    `__smoke.state.lastResult = null; document.getElementById("compile").click()`, shown, 15 * MIN);
  await noteEngine();
  const formatted = await page(`(() => { const r = __smoke.state.lastResult;
    return { format: r.format, pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length }; })()`);
  record("the next compile loads it", !!formatted.format && formatted.format.used && !formatted.format.rejected,
    JSON.stringify(formatted));
  record("and writes the same document", formatted.pdf && formatted.errors === 0 && formatted.pages === compiled.pages,
    JSON.stringify(formatted));
  record("passes without one load the stock format's uncompressed copy", await page(`__smoke.state.baseFormats.has("pdflatex")`));
  // The document itself used to be one of the files the format was checked
  // against, so a save of its body refused the format for the session.
  await typeLine("Smoke edit after the dump.");
  await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
  await waitFor("the compile after a body edit", shown, 15 * MIN);
  const edited = await page(`__smoke.state.lastResult.format`);
  record("a body edit leaves the format loadable", !!edited && edited.used && !edited.rejected, JSON.stringify(edited));
  const keptFormat = await waitFor("the format kept in this browser",
    `[...document.querySelectorAll("#log > div")].some((d) => /preamble format of main\\.tex is kept in this browser/.test(d.textContent))`,
    2 * MIN).catch((err) => err.message);
  record("and, loaded cleanly, it is kept in this browser", keptFormat === true, String(keptFormat));

  // A compile that would change nothing is not run (src/tex/compile.js
  // upToDate()). The starter's passes are under the time from which a
  // compile is digested (DIGEST_AFTER_MS), so it is lowered for these, and
  // the record dropped after them: the checks below expect compiles to run.
  console.log("\na compile with nothing changed");
  await page(`__smoke.state.digestAfterMs = 0`);
  await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
  await waitFor("a compile that ends with nothing owed", shown, 15 * MIN);
  const digested = await page(`(() => { const r = __smoke.state.lastResult; return { digest: r.digest || null, digestMs: r.digestMs ?? null }; })()`);
  record("a compile that ends with nothing owed is digested", /^[0-9a-f]{32}$/.test(digested.digest || ""), JSON.stringify(digested));
  console.log(`      the digest took ${digested.digestMs} ms`);
  await timed("machine compile with nothing changed: click to PDF",
    `__smoke.state.lastResult = null; document.getElementById("compile").click()`, shown, 15 * MIN);
  await noteEngine();
  const unchanged = await page(`(() => { const r = __smoke.state.lastResult;
    return { upToDate: !!r.upToDate, passes: r.passes.length, pdf: !!r.pdf, pages: r.log.pages, shown: __smoke.viewer.pages.length }; })()`);
  record("the next, with nothing changed, shows the disk's PDF and runs no pass",
    unchanged.upToDate && unchanged.passes === 0 && unchanged.pdf && unchanged.shown === unchanged.pages, JSON.stringify(unchanged));
  await typeLine("Smoke edit after an unchanged compile.");
  await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
  await waitFor("the compile after an edit", shown, 15 * MIN);
  const ranAgain = await page(`(() => { const r = __smoke.state.lastResult; return { upToDate: !!r.upToDate, passes: r.passes.length }; })()`);
  record("an edit makes the next compile run its passes", !ranAgain.upToDate && ranAgain.passes >= 1, JSON.stringify(ranAgain));
  await page(`(() => { __smoke.state.digestAfterMs = undefined; localStorage.removeItem("tex.upToDate"); })()`);

  // Every read goes through the console one command at a time, and a compile
  // pass is one command holding the guest: a file clicked in the tree during
  // a compile did not open until the pass ended. Held here the same way --
  // the lock taken, one long command on the console -- so the step does not
  // hang on how fast the starter compiles.
  console.log("\nopening a file while the guest is held");
  const NOTES = "smoke-notes.bib";
  const clickFile = (path) => page(`document.querySelector('.tree-file[data-path="${path}"]').click()`);
  await page(`(async () => {
    await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator,
      { path: ${JSON.stringify(NOTES)}, bytes: new TextEncoder().encode("% notes beside the paper\\n") });
    await __smoke.refreshFiles();
  })()`);
  await clickFile(NOTES);
  await waitFor("the notes to open", `__smoke.state.currentFile === ${JSON.stringify(NOTES)}`, MIN, 100);
  await clickFile("main.tex");
  await waitFor("main.tex to open again", `__smoke.state.currentFile === "main.tex"`, MIN, 100);
  await page(`(() => {
    window.__held = __smoke.guestLock.run(() => __smoke.guestRun("sleep 12; echo rc=$?",
      { until: (t) => /rc=\\d+\\n/.test(t) && /~% $/.test(t) }));
    return true;
  })()`);
  await sleep(800);
  await typeLine("Smoke edit while the guest is held.");
  const clickedAt = Date.now();
  await clickFile(NOTES);
  const openedHeld = await waitFor("the notes to open while the guest is held",
    `__smoke.state.currentFile === ${JSON.stringify(NOTES)} && __smoke.view.state.doc.toString().includes("notes beside the paper")`,
    20 * 1000, 50).catch(() => false);
  const openMs = Date.now() - clickedAt;
  const stillHeld = await page(`__smoke.guestLock.busy`);
  console.log(`      opened in ${openMs} ms with the guest ${stillHeld ? "still held" : "free again"}`);
  record("a file clicked while the guest is held opens at once, from the page's copy",
    openedHeld === true && stillHeld, `${openMs} ms, held: ${stillHeld}`);
  await page(`window.__held.then(() => true)`);
  const savedAfter = await waitFor("the edit left behind to reach the disk",
    `(async () => new TextDecoder().decode(await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path: "main.tex" }))
      .includes("Smoke edit while the guest is held."))()`, MIN).catch(() => false);
  record("the file left with unsaved edits is saved once the guest is free", savedAfter === true);
  await clickFile("main.tex");
  await waitFor("main.tex to open after the hold", `__smoke.state.currentFile === "main.tex"`, MIN, 100);
  record("and reopened, it shows them", await page(`__smoke.view.state.doc.toString().includes("Smoke edit while the guest is held.")`));

  // The same queued save, failing: main.tex is made immutable behind the
  // holder, so the write after it is refused. The edit must survive in the
  // page (PendingSaves), and the next sync must put it on the disk -- not
  // drop it once the project lane has pushed it, which left the disk with
  // the older text for the next boot to push back over the branch's.
  console.log("\na save behind the holder that fails");
  const FAILED_EDIT = "Smoke edit whose first save fails.";
  try {
    await page(`(() => {
      window.__held = __smoke.guestLock.run(() => __smoke.guestRun("sleep 8; echo rc=$?",
        { until: (t) => /rc=\\d+\\n/.test(t) && /~% $/.test(t) }));
      // Queued on the console behind the sleep, so it lands before the save
      // that waits for the lock.
      window.__locked = __smoke.guestRun("busybox chattr +i /disk/project/main.tex; echo rc=$?",
        { until: (t) => /rc=\\d+\\n/.test(t) && /~% $/.test(t) });
      return true;
    })()`);
    await sleep(800);
    await typeLine(FAILED_EDIT);
    await clickFile(NOTES);
    await page(`window.__held.then(() => window.__locked).then(() => true)`);
    const kept = await waitFor("the failed save to be kept",
      `__smoke.pendingSaves.has("main.tex") &&
       new TextDecoder().decode(__smoke.pendingSaves.get("main.tex")).includes(${JSON.stringify(FAILED_EDIT)})`, MIN).catch(() => false);
    record("a queued save that fails keeps the edit in the page", kept === true);
  } finally {
    await page(`__smoke.guestRun("busybox chattr -i /disk/project/main.tex; echo rc=$?",
      { until: (t) => /rc=\\d+\\n/.test(t) && /~% $/.test(t) }).then(() => true)`);
  }
  await page(`document.getElementById("sync").click()`);
  await waitFor("the sync to start", `document.getElementById("sync").disabled`, MIN, 100).catch(() => {});
  await waitFor("the sync to land", `!document.getElementById("sync").disabled`, 8 * MIN);
  const written = await page(`(async () => ({
    pending: __smoke.pendingSaves.has("main.tex"),
    disk: new TextDecoder().decode(await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path: "main.tex" }))
      .includes(${JSON.stringify(FAILED_EDIT)})
  }))()`);
  record("the next sync writes it to the disk and lets it go", written.disk && !written.pending, JSON.stringify(written));
  const failedOnBranch = await waitForBranch("the edit on the branch",
    async (s) => String(await s.read("project/main.tex") || "").includes(FAILED_EDIT), 3 * MIN).then(() => true).catch(() => false);
  record("and the branch has it", failedOnBranch);
  await clickFile("main.tex");
  await waitFor("main.tex to open", `__smoke.state.currentFile === "main.tex"`, MIN, 100);
  record("reopened, the editor shows it", await page(`__smoke.view.state.doc.toString().includes(${JSON.stringify(FAILED_EDIT)})`));

  if (INSTALL) {
    console.log("\nTeX Live auto-install (fontawesome5, absent from the image)");
    const source = "\\documentclass{article}\n\\usepackage{fontawesome5}\n" +
      "\\begin{document}\n\\faIcon{star}\n\\end{document}\n";
    const seeded = await page(`(async () => {
      const bytes = new TextEncoder().encode(${JSON.stringify(source)});
      await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, {
        path: "tl-install.tex", bytes
      });
      if (__smoke.state.project) __smoke.state.project.dirty.mark("tl-install.tex");
      await __smoke.refreshFiles();
      __smoke.setMain("tl-install.tex", { remember: false });
      return true;
    })()`);
    record("the missing-package document is on the project", seeded === true, String(seeded));

    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    await waitFor("the auto-install compile to start", `__smoke.state.compiling`, MIN).catch(() => {});
    const installedDone = await waitFor("the auto-install compile to finish",
      `!__smoke.state.compiling && !!__smoke.state.lastResult &&
       __smoke.state.lastResult.job === "tl-install"`, 30 * MIN);
    record("the compile finishes", installedDone === true, String(installedDone));
    const installed = await page(`(() => { const r = __smoke.state.lastResult;
      return { pdf: !!r.pdf, errors: r.log.errors.length, job: r.job,
        installs: (r.installs || []).map((i) => ({ packages: i.packages, added: i.added })) };
    })()`);
    record("tlmgr installs the package the document imports",
      installed.installs.some((i) => (i.added || []).includes("fontawesome5")),
      JSON.stringify(installed));
    record("and the retried compile writes a PDF with no errors",
      installed.pdf && installed.errors === 0, JSON.stringify(installed));
    await page(`__smoke.setMain("main.tex", { remember: false }); __smoke.refreshFiles()`);
  }

  if (SHELL) {
    // A program run through shell escape that the machine cannot run. The
    // compile fails, the chain asks the machine about the programs the log
    // says ran (shellPrograms()), and the page says which and why. minted is
    // the document at hand -- the Inria poster used it -- but the page knows
    // no package by name: the note comes from the log and the machine.
    console.log("\na program run through shell escape that the machine cannot run");
    const source = "\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\n" +
      "\\begin{minted}{latex}\n\\section{Hello}\n\\end{minted}\n\\end{document}\n";
    await page(`(async () => {
      await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, {
        path: "shell-escape.tex", bytes: new TextEncoder().encode(${JSON.stringify(source)})
      });
      if (__smoke.state.project) __smoke.state.project.dirty.mark("shell-escape.tex");
      await __smoke.refreshFiles();
      __smoke.setMain("shell-escape.tex", { remember: false });
    })()`);
    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    await waitFor("the shell-escape compile to start", `__smoke.state.compiling`, MIN).catch(() => {});
    const shellDone = await waitFor("the shell-escape compile to finish",
      `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.state.lastResult.job === "shell-escape"`, 15 * MIN);
    record("the compile finishes", shellDone === true, String(shellDone));
    const shellResult = await page(`(() => { const r = __smoke.state.lastResult;
      return { errors: r.log.errors.map((e) => e.message).slice(0, 3), shell: r.log.shell, programs: r.programs,
        notes: [...document.querySelectorAll("#log > div")].map((d) => d.textContent).filter((t) => /through shell escape, and/.test(t)) };
    })()`);
    record("it fails, and the log records what it ran", shellResult.errors.length > 0 && shellResult.shell.length > 0,
      JSON.stringify(shellResult));
    record("the machine is asked about each program", shellResult.programs.length > 0 &&
      shellResult.programs.every((p) => shellResult.shell.some((s) => s.program === p.program)), JSON.stringify(shellResult.programs));
    record("and the page names the program and why it did not run", shellResult.notes.length > 0, JSON.stringify(shellResult));
    for (const note of shellResult.notes) console.log(`      | ${note.trim()}`);
    await page(`__smoke.setMain("main.tex", { remember: false }); __smoke.refreshFiles()`);
  }

  if (BIBER) {
    // The image has no biber, so the guest's `biber` exits 127. The page's
    // runner hands the .bcf and the .bib to BusyTeX's standalone biber in a
    // worker and writes the .bbl back; the next machine pass typesets it.
    console.log("\na biblatex bibliography: the image has no biber, so the page runs BusyTeX's");
    const source = "\\documentclass{article}\n" +
      "\\usepackage[backend=biber,style=numeric]{biblatex}\n" +
      "\\addbibresource{bib-database/refs.bib}\n" +
      "\\usepackage{textcomp}\n" +
      "\\begin{document}\n" +
      "Grüße, café, naïve, résumé, Łódź, Sünkel, Kölle, Bartłomiej, en–dash, it’s.\n" +
      "As shown by \\cite{sünkel2025quantumcircuitconstructionoptimization}, this works.\n" +
      "\\printbibliography\n" +
      "\\end{document}\n";
    const bib = "@misc{sünkel2025quantumcircuitconstructionoptimization,\n" +
      "  title = {Quantum – Circuit Construction and it’s Optimization through Hybrid Evolutionary Algorithms},\n" +
      "  author = {Leo Sünkel and Philipp Altmann and Michael Kölle and Gerhard Stenzel and Thomas Gabor and Claudia Linnhoff-Popien},\n" +
      "  year = {2025},\n" +
      "  eprint = {2504.17561},\n" +
      "  archivePrefix = {arXiv},\n" +
      "  primaryClass = {quant-ph},\n" +
      "  url = {https://arxiv.org/abs/2504.17561},\n" +
      "}\n";
    const classic = "\\documentclass{article}\n" +
      "\\usepackage[utf8]{inputenc}\n" +
      "\\usepackage{textcomp}\n" +
      "\\begin{document}\n" +
      "Grüße, café, naïve, résumé, Łódź, Sünkel, Kölle, Bartłomiej, en–dash, it’s.\n" +
      "As shown by \\cite{sünkel2025quantumcircuitconstructionoptimization}, this works.\n" +
      "\\bibliographystyle{plain}\n" +
      "\\bibliography{refs}\n" +
      "\\end{document}\n";
    const seeded = await page(`(async () => {
      const files = [
        { path: "biber.tex", bytes: new TextEncoder().encode(${JSON.stringify(source)}) },
        { path: "unicode-bibtex.tex", bytes: new TextEncoder().encode(${JSON.stringify(classic)}) },
        { path: "refs.bib", bytes: new TextEncoder().encode(${JSON.stringify(bib)}) },
        { path: "bib-database/refs.bib", bytes: new TextEncoder().encode(${JSON.stringify(bib)}) }
      ];
      for (const file of files) {
        await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, file);
        if (__smoke.state.project) __smoke.state.project.dirty.mark(file.path);
      }
      await __smoke.refreshFiles();
      __smoke.setMain("biber.tex", { remember: false });
      return true;
    })()`);
    record("the biblatex document and its .bib are on the project", seeded === true);
    await page(`(() => {
      const kind = document.getElementById("engineKind");
      kind.value = "machine"; kind.dispatchEvent(new Event("change"));
      const compiler = document.getElementById("compiler");
      compiler.value = "pdflatex"; compiler.dispatchEvent(new Event("change"));
      return true;
    })()`);
    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    await waitFor("the biber compile to start", `__smoke.state.compiling`, MIN).catch(() => {});
    const biberDone = await waitFor("the biber compile to finish",
      `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.state.lastResult.job === "biber"`, 20 * MIN);
    record("the machine compile finishes", biberDone === true, String(biberDone));
    const biber = await page(`(() => { const r = __smoke.state.lastResult; return {
      backend: r.backend, compiler: r.compiler, pdf: !!r.pdf,
      citations: (r.log.citations || []).map((c) => c.name),
      errors: r.log.errors.map((e) => e.message).slice(0, 3),
      tools: (r.tools || []).map((t) => ({ tool: t.tool, ran: t.ran, browser: !!t.browser, code: t.code, missing: !!t.missing })),
      notes: [...document.querySelectorAll("#log > div")].map((d) => d.textContent).filter((t) => /biber/i.test(t)),
      // What the page's biber was just handed and got back, decoded (src/tex/
      // biber.js last). The document's key is sünkel's, so bytes for the key's
      // own letters and no ^^xx escape in the control file is the decode, read
      // back by the run that just happened.
      last: (() => { const r = __smoke.biberRunner().last; if (!r) return null;
        const text = new TextDecoder().decode(r.bcf);
        return { job: r.job, escaped: /\\^\\^[0-9a-fA-F]{2}/.test(text), key: text.includes("\\u00FC"), bbl: r.bbl.length }; })()
    }; })()`);
    const biberTools = biber.tools.filter((t) => t.tool === "biber");
    record("biber ran in the browser, not in the guest",
      biberTools.length === 1 && biberTools[0].ran && biberTools[0].browser && !biberTools[0].missing,
      JSON.stringify(biber.tools));
    record("the bibliography resolved and the PDF is clean",
      biber.citations.length === 0 && biber.pdf && biber.errors.length === 0,
      JSON.stringify(biber));
    record("the .bcf the page's biber read has the key's own bytes and a .bbl came back",
      biber.last && biber.last.job === "biber" && biber.last.key && !biber.last.escaped && biber.last.bbl > 0,
      JSON.stringify(biber.last));
    record("and the page says where biber ran",
      biber.notes.some((t) => /in this browser/.test(t)), JSON.stringify(biber.notes));

    console.log("\nclassic BibTeX with Unicode prose and .bib fields on the machine");
    await page(`(async () => {
      __smoke.setMain("unicode-bibtex.tex", { remember: false });
      await __smoke.refreshFiles();
      return true;
    })()`);
    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    const machineClassicDone = await waitFor("the machine classic compile to finish",
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.job === "unicode-bibtex"`,
      20 * MIN);
    const machineClassic = await page(`(() => { const r = __smoke.state.lastResult; return {
      compiler: r.compiler, pdf: !!r.pdf,
      citations: (r.log.citations || []).map((c) => c.name),
      errors: r.log.errors.map((e) => e.message).slice(0, 3)
    }; })()`);
    record("the machine compiles Unicode prose and .bib fields through classic BibTeX",
      machineClassicDone === true && machineClassic.pdf && machineClassic.errors.length === 0,
      JSON.stringify(machineClassic));
    record("and the Unicode citation resolves there too",
      machineClassic.citations.length === 0, JSON.stringify(machineClassic));
    await page(`__smoke.setMain("main.tex", { remember: false }); __smoke.refreshFiles()`);
  }

  // The other lane: the same project, compiled by the WASM engine in the tab,
  // BusyTeX's XeTeX and then its pdfTeX, driven through the page's own engine
  // switch. Both need BusyTeX's packs beside the image.
  if (BUSYTEX) {
    if (NO_REMOTE) {
      await page(`Object.defineProperty(__smoke.busytexCompiler, "remoteEndpoint", { get: () => null, set() {}, configurable: true })`);
      console.log("  (--no-remote: the tab's engine gets no endpoint for mid-run requests)");
    }
    console.log("\ncompile with the WASM engine (BusyTeX XeLaTeX)");
    await page(`(() => {
      const s = document.getElementById("engineKind");
      s.value = "wasm"; s.dispatchEvent(new Event("change"));
      const c = document.getElementById("compiler");
      c.value = "xelatex"; c.dispatchEvent(new Event("change"));
    })()`);
    const wasmDone = await timed("BusyTeX XeLaTeX compile: click to result", `document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.engine === "xelatex"`, 20 * MIN);
    await noteBusy();
    record("BusyTeX's XeTeX compiles the project", wasmDone === true, String(wasmDone));
    const wasm = await page(`(() => { const r = __smoke.state.lastResult;
      return { compiler: r.compiler, backend: r.backend, engine: r.engine, pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length, shown: __smoke.viewer.pages.length }; })()`);
    record("writes a PDF with no errors", wasm.pdf && wasm.errors === 0, JSON.stringify(wasm));
    record("and the viewer shows its pages", wasm.shown >= 1 && wasm.shown === wasm.pages, JSON.stringify(wasm));

    console.log("\ncompile with the WASM engine (BusyTeX pdfLaTeX)");
    await page(`(() => {
      const c = document.getElementById("compiler");
      c.value = "pdflatex"; c.dispatchEvent(new Event("change"));
    })()`);
    await page(`document.getElementById("compile").click()`);
    const busyDone = await waitFor("the BusyTeX compile to finish",
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.backend === "busytex"`, 20 * MIN);
    record("BusyTeX compiles the project", busyDone === true, String(busyDone));
    const busy = await page(`(() => { const r = __smoke.state.lastResult;
      return { backend: r.backend, engine: r.engine, pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length, shown: __smoke.viewer.pages.length }; })()`);
    record("writes a PDF with no errors", busy.pdf && busy.errors === 0, JSON.stringify(busy));
    record("and the viewer shows its pages", busy.shown >= 1 && busy.shown === busy.pages, JSON.stringify(busy));

    // Nothing changed: the last answer, no engine run (src/tex/busytex-results.js),
    // the machine's package databases among what must not have moved. The disk's
    // PDF is written only when it is not the one shown.
    const tabAgain = async () => {
      await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
      await waitFor("the tab's compile again", `!__smoke.state.compiling && !!__smoke.state.lastResult`, 5 * MIN);
      return page(`(async () => { const r = __smoke.state.lastResult;
        const disk = (await __smoke.guestLock.run(() => __smoke.texFiles.readMany(__smoke.guestRun, __smoke.state.emulator, [r.job + ".pdf"]))).get(r.job + ".pdf");
        return { upToDate: !!r.upToDate, wrote: !!r.wrote, ms: r.totalMs, onDisk: !!disk && disk.length === r.pdf.length && disk.every((b, i) => b === r.pdf[i]) }; })()`);
    };
    let same = await tabAgain();
    if (!same.upToDate) same = await tabAgain();
    record("compiled again with nothing changed, the tab runs no engine and writes nothing",
      same.upToDate && !same.wrote && same.onDisk, JSON.stringify(same));
    await page(`__smoke.guestLock.run(() => __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, { path: "main.pdf", bytes: new TextEncoder().encode("another engine's") })).then(() => true)`);
    const putBack = await tabAgain();
    record("another PDF on the disk is replaced by the one shown", putBack.upToDate && putBack.wrote && putBack.onDisk, JSON.stringify(putBack));
    await page(`__smoke.guestLock.run(() => __smoke.guestRun("touch /disk/usr/share/texmf-dist/ls-R")).then(() => true)`);
    const moved = await tabAgain();
    record("and an install on the machine is another compile", !moved.upToDate && moved.onDisk, JSON.stringify(moved));

    // LuaLaTeX: BusyTeX's LuaHBTeX, a family found by name in luaotfload's
    // database (the pack's), and Lua run by the document. Its own file,
    // removed after, so the steps below see the project they always did.
    console.log("\ncompile with the WASM engine (BusyTeX LuaLaTeX)");
    const luaSource = "\\documentclass{article}\n\\usepackage{fontspec}\n\\setmainfont{TeX Gyre Termes}\n" +
      "\\begin{document}\nSix times seven is \\directlua{tex.sprint(6*7)}.\n" +
      "\\typeout{RRD-LUA:\\directlua{tex.sprint(6*7)}}\\typeout{RRD-FONT:\\fontname\\font}\n\\end{document}\n";
    await page(`(async () => {
      await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, { path: "luatex.tex", bytes: new TextEncoder().encode(${JSON.stringify(luaSource)}) });
      await __smoke.refreshFiles();
      __smoke.setMain("luatex.tex", { remember: false });
      const c = document.getElementById("compiler");
      c.value = "lualatex"; c.dispatchEvent(new Event("change"));
      return [...c.options].map((o) => o.value).join(",");
    })()`);
    const luaDone = await timed("BusyTeX LuaLaTeX compile: click to result", `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.job === "luatex"`, 20 * MIN);
    await noteBusy();
    record("the tab offers LuaLaTeX and compiles with it", luaDone === true, String(luaDone));
    const luaResult = await page(`(() => { const r = __smoke.state.lastResult;
      return { engine: r.engine, pdf: !!r.pdf, pages: r.log.pages, banner: r.log.banner, errors: r.log.errors.map((e) => e.message).slice(0, 3),
        lua: ((r.rawLog || "").match(/RRD-LUA:[^\\n]*/) || [""])[0], font: ((r.rawLog || "").match(/RRD-FONT:[^\\n]*/) || [""])[0] }; })()`);
    record("LuaHBTeX writes a PDF with no errors", luaResult.pdf && luaResult.errors.length === 0 && /LuaHBTeX/.test(luaResult.banner), JSON.stringify(luaResult));
    record("the document's Lua ran, and the family came from the pack by its name",
      luaResult.lua === "RRD-LUA:42" && /TeX Gyre Termes/.test(luaResult.font), JSON.stringify(luaResult));
    await page(`(async () => {
      await __smoke.texFiles.remove(__smoke.guestRun, { path: "luatex.tex" });
      for (const out of ["luatex.pdf", "luatex.log", "luatex.aux", "luatex.synctex.gz"]) await __smoke.texFiles.remove(__smoke.guestRun, { path: out }).catch(() => {});
      __smoke.setMain("main.tex", { remember: false });
      await __smoke.refreshFiles();
      const c = document.getElementById("compiler");
      c.value = "pdflatex"; c.dispatchEvent(new Event("change"));
      return true;
    })()`);

    // A file only the engine's own lookup asks for, while it runs: the scan
    // before a compile leaves an \IfFileExists line alone, so algorithm.sty
    // (in the image's tree, not in BusyTeX's pack) reaches the tab only
    // through the service worker beside the compile worker (src/tex/remote.js).
    // Without it the test is false and the package is quietly not loaded.
    console.log("\na file the engine asks for while it runs (the remote service worker)");
    const remoteSource = "\\documentclass{article}\n\\IfFileExists{algorithm.sty}{\\usepackage{algorithm}}{}\n" +
      "\\begin{document}\nText.\\typeout{RRD-REMOTE:\\ifdefined\\listofalgorithms loaded\\else absent\\fi}\n\\end{document}\n";
    const logBefore = (await logLines()).length;
    await page(`(async () => {
      await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, { path: "remote.tex", bytes: new TextEncoder().encode(${JSON.stringify(remoteSource)}) });
      await __smoke.refreshFiles();
      __smoke.setMain("remote.tex", { remember: false });
      return true;
    })()`);
    const remoteDone = await timed("BusyTeX compile with a mid-run fetch: click to result", `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.job === "remote"`, 20 * MIN);
    await noteBusy();
    const remoteResult = await page(`(() => { const r = __smoke.state.lastResult;
      return { pdf: !!r.pdf, errors: r.log.errors.length, mark: ((r.rawLog || "").match(/RRD-REMOTE:[^\\n]*/) || [""])[0] }; })()`);
    const fetchedLines = (await logLines()).slice(logBefore).filter((l) => /the tab's engine fetched algorithm\.sty while compiling/.test(l));
    if (NO_REMOTE) {
      record("without the endpoint, the \\IfFileExists package is quietly not loaded",
        remoteDone === true && remoteResult.pdf && remoteResult.mark === "RRD-REMOTE:absent" && fetchedLines.length === 0, JSON.stringify(remoteResult));
    } else {
      record("the package an \\IfFileExists asks for is fetched while the engine runs",
        remoteDone === true && remoteResult.pdf && remoteResult.errors === 0 && remoteResult.mark === "RRD-REMOTE:loaded", JSON.stringify(remoteResult));
      record("and the page says what was fetched", fetchedLines.length >= 1, JSON.stringify(fetchedLines));
    }
    await page(`(async () => {
      await __smoke.texFiles.remove(__smoke.guestRun, { path: "remote.tex" });
      for (const out of ["remote.pdf", "remote.log", "remote.aux", "remote.synctex.gz"]) await __smoke.texFiles.remove(__smoke.guestRun, { path: out }).catch(() => {});
      __smoke.setMain("main.tex", { remember: false });
      await __smoke.refreshFiles();
      return true;
    })()`);

    // tcolorbox's preamble puts shadings into the PDF while it is read, and
    // opens a colour stack: neither is in a format, so each is held back from
    // the dump (HOLD, src/tex/preamble.js). The edit uses what the format was
    // never checked on, and must give what a compile from scratch gives.
    console.log("\na tcolorbox preamble loaded ready-made (BusyTeX pdfLaTeX)");
    const boxHead = "\\documentclass{article}\n\\usepackage[most]{tcolorbox}\n\\begin{document}\n";
    const boxEdit = "\\begin{tcolorbox}[breakable,enhanced,title=T]\\color{blue}Text\\end{tcolorbox}\n" +
      "\\begin{tcolorbox}[enhanced,underlay vignette={size=3mm}]Vignette\\end{tcolorbox}\n" +
      "\\tikz \\fill[blue,path fading=east] (0,0) rectangle (4,1);\n";
    const writeBox = (body) => page(`(async () => {
      await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, { path: "tcbox.tex", bytes: new TextEncoder().encode(${JSON.stringify(boxHead)} + ${JSON.stringify(body)} + "\\n\\\\end{document}\\n") });
      await __smoke.refreshFiles();
      __smoke.setMain("tcbox.tex", { remember: false });
      return true;
    })()`);
    const boxShown = `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.job === "tcbox"`;
    await writeBox("Plain.");
    const boxBefore = (await logLines()).length;
    await timed("BusyTeX compile with tcolorbox, its preamble read: click to result", `__smoke.state.lastResult = null; document.getElementById("compile").click()`, boxShown, 20 * MIN);
    await waitFor("the tcolorbox preamble made a format",
      `[...document.querySelectorAll("#log > div")].slice(${boxBefore}).some((d) => /the preamble is loaded ready-made from now on/.test(d.textContent))`, MIN).catch(() => {});
    record("a tcolorbox preamble is checked and loaded ready-made",
      (await logLines()).slice(boxBefore).some((l) => /the preamble is loaded ready-made from now on/.test(l)), (await logLines()).slice(boxBefore).slice(-3).join(" / "));
    await writeBox(boxEdit);
    await timed("BusyTeX compile with tcolorbox, its preamble loaded: click to result", `__smoke.state.lastResult = null; document.getElementById("compile").click()`, boxShown, 20 * MIN);
    await page(`window.__box = __smoke.state.lastResult; true`);
    await page(`__smoke.state.lastResult = null; document.getElementById("cleanCompile").click()`);
    await waitFor("the tcolorbox document from scratch", boxShown, 5 * MIN);
    const boxed = await page(`(async () => { const { samePdf } = await import("/src/tex/busytex-format.js"); const a = window.__box, b = __smoke.state.lastResult;
      const loaded = (r) => (r.rawLog || "").includes("--fmt /tmp/rrd-format/");
      return { errors: [a, b].map((r) => r.log.errors.length), loaded: [a, b].map(loaded), same: await samePdf(a.pdf, b.pdf) }; })()`);
    record("a box, a vignette and a fading come out as they do from scratch",
      JSON.stringify(boxed) === JSON.stringify({ errors: [0, 0], loaded: [true, false], same: true }), JSON.stringify(boxed));
    await page(`(async () => {
      await __smoke.texFiles.remove(__smoke.guestRun, { path: "tcbox.tex" });
      for (const out of ["tcbox.pdf", "tcbox.log", "tcbox.aux", "tcbox.synctex.gz"]) await __smoke.texFiles.remove(__smoke.guestRun, { path: out }).catch(() => {});
      __smoke.setMain("main.tex", { remember: false });
      await __smoke.refreshFiles();
      return true;
    })()`);

    // An argument never closed: TeX reports it where the file ended, and
    // pdfTeX writes no PDF at all. The page reads the file (not the open one,
    // so from the disk) and places the error at the brace, saying why there
    // is no PDF where XeLaTeX would have had pages (src/tex/hints.js).
    console.log("\nan argument never closed, under BusyTeX pdfLaTeX");
    const unclosedSource = "\\documentclass{article}\n\\usepackage{pgffor}\n\\begin{document}\n" +
      "\\foreach \\k in {1,2}{%\n  Item \\k.\\par\n\n\\end{document}\n";
    await page(`(async () => {
      await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, { path: "unclosed.tex", bytes: new TextEncoder().encode(${JSON.stringify(unclosedSource)}) });
      await __smoke.refreshFiles();
      __smoke.setMain("unclosed.tex", { remember: false });
      return true;
    })()`);
    const unclosedDone = await timed("BusyTeX compile of an argument never closed: click to result", `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.job === "unclosed"`, 20 * MIN);
    const rows = `[...document.querySelectorAll("#diagnostics .d.error")].map((r) => r.textContent)`;
    const placedAt = await waitFor("the error placed at its brace",
      `${rows}.some((t) => /^line 4\\D/.test(t) && /The \\{ on line 4 is never closed/.test(t) && t.includes("\\\\foreach \\\\k in {1,2}{%"))`, 10000).catch((err) => err.message);
    record("an argument never closed is placed at the brace TeX could not name",
      unclosedDone === true && placedAt === true, JSON.stringify(await page(rows)));
    record("and the page says why pdfLaTeX left no PDF",
      await page(`!__smoke.state.lastResult.pdf && ${rows}.some((t) => /XeLaTeX keeps those pages/.test(t))`), JSON.stringify(await page(rows)));
    await page(`(async () => {
      await __smoke.texFiles.remove(__smoke.guestRun, { path: "unclosed.tex" });
      for (const out of ["unclosed.pdf", "unclosed.log", "unclosed.aux", "unclosed.synctex.gz"]) await __smoke.texFiles.remove(__smoke.guestRun, { path: out }).catch(() => {});
      __smoke.setMain("main.tex", { remember: false });
      await __smoke.refreshFiles();
      return true;
    })()`);

    if (BIBER) {
      console.log("\nclassic BibTeX with a non-ASCII citation key under BusyTeX pdfLaTeX");
      await page(`(async () => {
        __smoke.setMain("unicode-bibtex.tex", { remember: false });
        await __smoke.refreshFiles();
        return true;
      })()`);
      await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
      const classicDone = await waitFor("the classic BibTeX compile to finish",
        `!__smoke.state.compiling && __smoke.state.lastResult &&
         __smoke.state.lastResult.backend === "busytex" &&
         __smoke.state.lastResult.job === "unicode-bibtex"`, 20 * MIN);
      record("BusyTeX compiles a classic bibliography with a Unicode key", classicDone === true, String(classicDone));
      const classicResult = await page(`(() => { const r = __smoke.state.lastResult; return {
        backend: r.backend, engine: r.engine, pdf: !!r.pdf,
        citations: (r.log.citations || []).map((c) => c.name),
        errors: r.log.errors.map((e) => e.message).slice(0, 3)
      }; })()`);
      record("the Unicode citation resolves under BusyTeX BibTeX",
        classicResult.citations.length === 0 && classicResult.pdf && classicResult.errors.length === 0,
        JSON.stringify(classicResult));

      console.log("\nclassic BibTeX with Unicode prose and .bib fields under BusyTeX XeLaTeX");
      await page(`(() => {
        const compiler = document.getElementById("compiler");
        compiler.value = "xelatex"; compiler.dispatchEvent(new Event("change"));
        return true;
      })()`);
      await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
      const classicXeDone = await waitFor("the XeLaTeX classic compile to finish",
        `!__smoke.state.compiling && __smoke.state.lastResult &&
         __smoke.state.lastResult.backend === "busytex" &&
         __smoke.state.lastResult.engine === "xelatex" &&
         __smoke.state.lastResult.job === "unicode-bibtex"`, 20 * MIN);
      const classicXe = await page(`(() => { const r = __smoke.state.lastResult; return {
        backend: r.backend, engine: r.engine, pdf: !!r.pdf,
        citations: (r.log.citations || []).map((c) => c.name),
        errors: r.log.errors.map((e) => e.message).slice(0, 3)
      }; })()`);
      record("BusyTeX's XeTeX compiles Unicode prose and .bib fields through classic BibTeX",
        classicXeDone === true && classicXe.pdf && classicXe.errors.length === 0,
        JSON.stringify(classicXe));
      record("and the Unicode citation resolves under XeTeX too",
        classicXe.citations.length === 0, JSON.stringify(classicXe));
    }

    if (BIBER) {
      // The machine lane above ran the same document through its own biber
      // fallback, so its .bbl and .bcf are on the disk. Remove the .bbl and
      // let BusyTeX's first pass write the .bcf: the page must run biber again
      // from that .bcf, not reuse the machine's output.
      console.log("\nbiblatex with BusyTeX pdfLaTeX: the page's biber");
      await page(`(async () => {
        await __smoke.texFiles.remove(__smoke.guestRun, { path: "biber.bbl" });
        await __smoke.refreshFiles();
        __smoke.setMain("biber.tex", { remember: false });
        const kind = document.getElementById("engineKind");
        kind.value = "wasm"; kind.dispatchEvent(new Event("change"));
        const compiler = document.getElementById("compiler");
        compiler.value = "pdflatex"; compiler.dispatchEvent(new Event("change"));
        return true;
      })()`);
      await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
      const biberWasmDone = await waitFor("the BusyTeX biber compile to finish",
        `!__smoke.state.compiling && !!__smoke.state.lastResult &&
         __smoke.state.lastResult.backend === "busytex" &&
         __smoke.state.lastResult.job === "biber"`, 20 * MIN);
      record("BusyTeX compiles the biblatex document", biberWasmDone === true, String(biberWasmDone));
      const biberWasm = await page(`(() => { const r = __smoke.state.lastResult; return {
        backend: r.backend, engine: r.engine, pdf: !!r.pdf, pages: r.log.pages,
        citations: (r.log.citations || []).map((c) => c.name),
        errors: r.log.errors.map((e) => e.message).slice(0, 3),
        tools: (r.tools || []).map((t) => ({ tool: t.tool, ran: t.ran, browser: !!t.browser, code: t.code })),
        notes: [...document.querySelectorAll("#log > div")].map((d) => d.textContent).filter((t) => /biber/i.test(t)),
        last: (() => { const r = __smoke.biberRunner().last; if (!r) return null;
          const text = new TextDecoder().decode(r.bcf);
          return { job: r.job, escaped: /\\^\\^[0-9a-fA-F]{2}/.test(text), key: text.includes("\\u00FC"), bbl: r.bbl.length }; })()
      }; })()`);
      const biberWasmTools = biberWasm.tools.filter((t) => t.tool === "biber");
      record("the .bcf sends BusyTeX's job to the page's biber",
        biberWasmTools.length === 1 && biberWasmTools[0].ran && biberWasmTools[0].browser,
        JSON.stringify(biberWasm.tools));
      record("the bibliography resolves in the BusyTeX PDF",
        biberWasm.citations.length === 0 && biberWasm.pdf && biberWasm.errors.length === 0,
        JSON.stringify(biberWasm));
      record("the .bcf the WASM lane's biber read has the key's own bytes too",
        biberWasm.last && biberWasm.last.job === "biber" && biberWasm.last.key && !biberWasm.last.escaped && biberWasm.last.bbl > 0,
        JSON.stringify(biberWasm.last));
      record("and the page says the WASM biber ran in the browser",
        biberWasm.notes.some((t) => /WASM copy/.test(t)), JSON.stringify(biberWasm.notes));
      await page(`__smoke.setMain("main.tex", { remember: false }); __smoke.refreshFiles()`);
    }
  }

  if (RESUME) {
    // Lato is in neither the image nor the packs: BusyTeX unpacks the
    // mirror's container in memory on the machine and takes the whole
    // package from there, never installing it (app/tex.js machineTree(),
    // files.js containerFiles()). Font Awesome 5 the packs carry, so it is
    // not asked for.
    console.log("\nresume: Lato and Font Awesome 5 from the machine's TeX tree");
    const seeded = await page(`(async () => {
      const names = ["Prasad_Patil_Resume_altacv.tex", "altacv.cls"];
      for (const name of names) {
        const response = await fetch("/texs/resume/" + encodeURIComponent(name));
        if (!response.ok) throw new Error(name + " answered HTTP " + response.status);
        await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, {
          path: name, bytes: new Uint8Array(await response.arrayBuffer())
        });
        if (__smoke.state.project) __smoke.state.project.dirty.mark(name);
      }
      await __smoke.refreshFiles();
      __smoke.setMain("Prasad_Patil_Resume_altacv.tex", { remember: false });
      return true;
    })()`);
    record("the resume and its class are on the project", seeded === true, String(seeded));

    const resumeDone = await timed("BusyTeX pdfLaTeX compile of the resume: click to result",
      `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult &&
       __smoke.state.lastResult.backend === "busytex" &&
       __smoke.state.lastResult.job === "Prasad_Patil_Resume_altacv"`,
      20 * MIN);
    await noteBusy();
    record("BusyTeX compiles the resume", resumeDone === true, String(resumeDone));
    const resume = await page(`(() => { const r = __smoke.state.lastResult;
      return { job: r.job, backend: r.backend, pdf: !!r.pdf, pages: r.log.pages,
        errors: r.log.errors.length, shown: __smoke.viewer.pages.length,
        fromTree: (r.fromTree || []).length, packages: ["lato.sty", "lato.map", "fontawesome5.sty"]
          .filter((name) => (r.fromTree || []).includes(name)) };
    })()`);
    record("Lato came whole from the machine's tree, its map included, and Font Awesome 5 from the packs",
      resume.packages.join() === "lato.sty,lato.map" && resume.fromTree > 100,
      JSON.stringify({ fromTree: resume.fromTree, packages: resume.packages }));
    record("with Lato and Font Awesome 5 available", resume.pdf && resume.errors === 0, JSON.stringify(resume));
    record("and the viewer shows its pages", resume.shown >= 1 && resume.shown === resume.pages, JSON.stringify(resume));
    const fonts = await page(`(() => {
      const bytes = __smoke.state.lastResult.pdf;
      let text = "";
      for (let at = 0; at < bytes.length; at += 8192) {
        text += String.fromCharCode(...bytes.subarray(at, at + 8192));
      }
      return [...text.matchAll(/\\/BaseFont\\s*\\/([^\\s\\/\\[\\]<>]+)/g)].map((m) => m[1]);
    })()`);
    record("the PDF embeds Lato", fonts.some((name) => /lato/i.test(name)), fonts.join(", "));

    // XeLaTeX: BusyTeX's fontconfig sees its packs' fonts, not Lato's files
    // from the machine, so Lato gets the .fontspec naming them (busytex.js).
    console.log("\nresume with BusyTeX XeLaTeX");
    await page(`(() => {
      const c = document.getElementById("compiler");
      c.value = "xelatex"; c.dispatchEvent(new Event("change"));
    })()`);
    const xetexDone = await timed("BusyTeX XeLaTeX compile of the resume: click to result",
      `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult &&
       __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.engine === "xelatex" &&
       __smoke.state.lastResult.job === "Prasad_Patil_Resume_altacv"`,
      20 * MIN);
    await noteBusy();
    record("BusyTeX's XeTeX compiles the resume", xetexDone === true, String(xetexDone));
    const xetex = await page(`(() => { const r = __smoke.state.lastResult;
      return { compiler: r.compiler, backend: r.backend, engine: r.engine, pdf: !!r.pdf, pages: r.log.pages,
        errors: r.log.errors.length, messages: r.log.errors.map((e) => e.message),
        contexts: r.log.errors.map((e) => e.context), shown: __smoke.viewer.pages.length,
        fonts: (r.fonts || []).map((f) => f.family) };
    })()`);
    record("with no errors", xetex.pdf && xetex.errors === 0, JSON.stringify(xetex));
    record("Lato set from its files", xetex.fonts.includes("Lato"), JSON.stringify(xetex.fonts));
    record("and the viewer shows its pages", xetex.shown >= 1 && xetex.shown === xetex.pages, JSON.stringify(xetex));
    const xfonts = await page(`(() => {
      const bytes = __smoke.state.lastResult.pdf;
      let text = "";
      for (let at = 0; at < bytes.length; at += 8192) {
        text += String.fromCharCode(...bytes.subarray(at, at + 8192));
      }
      return [...text.matchAll(/\\/BaseFont\\s*\\/([^\\s\\/\\[\\]<>]+)/g)].map((m) => m[1]);
    })()`);
    record("with Lato and Font Awesome 5", xfonts.some((name) => /lato/i.test(name)) &&
      xfonts.some((name) => /fontawesome/i.test(name)), xfonts.join(", "));
  }

  if (RRD) {
    // The packs lack collection-science and collection-publishers: this paper
    // stopped at its \usepackage{algorithm}, and its bibliography would have
    // waited on IEEEtran.bst after it. They come from the machine's own TeX
    // tree now (src/tex/busytex.js). Its \Sref pointers read the
    // supplement's labels: the tab compiles supplement.tex first and hands
    // its labels as xref-supplement.tex (src/tex/xref.js plan()).
    console.log("\nthe rrd paper with BusyTeX pdfLaTeX: IEEEtran, the algorithm styles and IEEEtran.bst from the machine's TeX tree");
    const dir = join(ROOT, "texs/rrd");
    const walk = (at) => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(at ? `${at}/${entry.name}` : entry.name) : [at ? `${at}/${entry.name}` : entry.name]);
    const names = walk("").filter((name) => /\.(tex|bib)$/.test(name));
    const seeded = await page(`(async () => {
      const writes = [];
      for (const name of ${JSON.stringify(names)}) {
        const response = await fetch("/texs/rrd/" + name.split("/").map(encodeURIComponent).join("/"));
        if (!response.ok) throw new Error(name + " answered HTTP " + response.status);
        writes.push({ path: name, bytes: new Uint8Array(await response.arrayBuffer()) });
        if (__smoke.state.project) __smoke.state.project.dirty.mark(name);
      }
      await __smoke.texFiles.apply(__smoke.guestRun, __smoke.state.emulator, { writes });
      await __smoke.refreshFiles();
      __smoke.setMain("repo-as-root-disk.tex", { remember: false });
      return writes.length;
    })()`);
    record("the paper and its generated tables are on the project", seeded === names.length, `${seeded} of ${names.length}`);

    await page(`(() => {
      const c = document.getElementById("compiler");
      c.value = "pdflatex"; c.dispatchEvent(new Event("change"));
    })()`);
    const rrdDone = await timed("BusyTeX pdfLaTeX compile of the rrd paper: click to result",
      `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && __smoke.state.lastResult &&
       __smoke.state.lastResult.backend === "busytex" && __smoke.state.lastResult.job === "repo-as-root-disk"`,
      20 * MIN);
    await noteBusy();
    record("BusyTeX compiles the rrd paper", rrdDone === true, String(rrdDone));
    const rrd = await page(`(() => { const r = __smoke.state.lastResult;
      return { pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.map((e) => e.message),
        citations: r.log.citations.map((c) => c.name), shown: __smoke.viewer.pages.length, fromTree: r.fromTree || [],
        xrefs: r.xrefs, unresolved: (r.rawLog.match(/in the supplement undefined/g) || []).length,
        said: [...document.querySelectorAll("#log div")].map((d) => d.textContent).filter((t) => /for its labels|reads labels from/.test(t)) };
    })()`);
    record("the supplement compiles first, for its labels", rrd.said.some((t) => /compiled supplement\.tex for its labels: [1-9]/.test(t)) &&
      rrd.xrefs.length === 1 && rrd.xrefs[0].file === "xref-supplement.tex" && rrd.xrefs[0].labels > 0, JSON.stringify({ said: rrd.said, xrefs: rrd.xrefs }));
    record("and no \\Sref is left undefined", rrd.unresolved === 0, `${rrd.unresolved} undefined`);
    record("the files the packs lack came from the machine's tree",
      ["IEEEtran.cls", "IEEEtran.bst", "algorithm.sty", "algpseudocode.sty", "algorithmicx.sty"].every((name) => rrd.fromTree.includes(name)),
      JSON.stringify(rrd.fromTree));
    record("with no errors: algorithm and algpseudocode load", rrd.pdf && rrd.errors.length === 0, JSON.stringify(rrd));
    record("and every citation resolves: bibtex8 read IEEEtran.bst", rrd.citations.length === 0, JSON.stringify(rrd.citations.slice(0, 5)));
    record("and the viewer shows its pages", rrd.shown >= 1 && rrd.shown === rrd.pages, JSON.stringify(rrd));
  }

  if (ETSII) {
    // A Spanish thesis template: \usepackage[spanish,es-tabla]{babel}, whose
    // spanish.ldf is babel-spanish, in neither the packs nor the image.
    // Uploaded as etsii.tex beside the smoke's own main.tex.
    console.log("\nthe ETSII template with BusyTeX pdfLaTeX: babel's spanish.ldf from the mirror");
    const dir = join(ROOT, "texs/Plantilla_LaTeX_TFT_ETSII");
    const names = readdirSync(dir).filter((name) => !/^(README\.md|LICENSE|Plantilla_LaTeX_TFT_ETSII\.pdf)$/.test(name));
    const seeded = await page(`(async () => {
      const writes = [];
      for (const name of ${JSON.stringify(names)}) {
        const response = await fetch("/texs/Plantilla_LaTeX_TFT_ETSII/" + encodeURIComponent(name));
        if (!response.ok) throw new Error(name + " answered HTTP " + response.status);
        const path = name === "main.tex" ? "etsii.tex" : name;
        writes.push({ path, bytes: new Uint8Array(await response.arrayBuffer()) });
        if (__smoke.state.project) __smoke.state.project.dirty.mark(path);
      }
      await __smoke.texFiles.apply(__smoke.guestRun, __smoke.state.emulator, { writes });
      await __smoke.refreshFiles();
      __smoke.setMain("etsii.tex", { remember: false });
      return writes.length;
    })()`);
    record("the template is on the project", seeded === names.length, `${seeded} of ${names.length}`);
    await page(`(() => {
      const k = document.getElementById("engineKind");
      k.value = "wasm"; k.dispatchEvent(new Event("change"));
      const c = document.getElementById("compiler");
      c.value = "pdflatex"; c.dispatchEvent(new Event("change"));
    })()`);
    const etsiiDone = await timed("BusyTeX pdfLaTeX compile of the ETSII template: click to result",
      `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.state.lastResult.job === "etsii"`, 20 * MIN);
    await noteEngine();
    await noteBusy();
    record("BusyTeX compiles the template", etsiiDone === true, String(etsiiDone));
    const etsii = await page(`(() => { const r = __smoke.state.lastResult;
      return { backend: r.backend, pdf: !!r.pdf, pages: r.log.pages,
        errors: r.log.errors.map((e) => (e.file ? e.file + ": " : "") + e.message).slice(0, 8),
        missing: r.log.missingFiles, fromTree: (r.fromTree || []).filter((n) => /\\.(ldf|sty|cls|def)$/.test(n)) };
    })()`);
    console.log(`      ${JSON.stringify(etsii)}`);
    record("spanish.ldf came from the machine's mirror", etsii.fromTree.includes("spanish.ldf"), JSON.stringify(etsii.fromTree));
    record("and babel knows the option", !etsii.errors.some((e) => /Unknown option 'spanish'/.test(e)), JSON.stringify(etsii.errors));
    // The next compile, after an edit: what README.md says of a thesis is these two times.
    await page(`(async () => {
      const text = new TextDecoder().decode(await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path: "etsii.tex" }));
      const edited = text.replace("\\\\end{document}", "Smoke edit of the thesis.\\n\\\\end{document}");
      await __smoke.texFiles.apply(__smoke.guestRun, __smoke.state.emulator, { writes: [{ path: "etsii.tex", bytes: new TextEncoder().encode(edited) }] });
      await __smoke.refreshFiles();
      return edited !== text;
    })()`);
    const etsiiAgain = await timed("BusyTeX pdfLaTeX compile of the ETSII template after an edit: click to result",
      `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
      `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.state.lastResult.job === "etsii"`, 20 * MIN);
    await noteEngine();
    await noteBusy();
    record("and again after an edit", etsiiAgain === true && await page(`!!__smoke.state.lastResult.pdf`), String(etsiiAgain));

    if (ETSII_MACHINE) {
      // The same thesis on the machine, as a user's branch compiled it, from
      // scratch (BusyTeX writes no .aux onto the disk): three passes of four
      // to six minutes each here and on that user's machine, which is what
      // the offer of the tab's engine is for. (Its single passes were timed
      // here in full and in draft mode by turns once: no faster in draft --
      // AGENTS.md.)
      console.log("\nthe ETSII template on the machine, from scratch");
      await page(`(() => {
        const k = document.getElementById("engineKind");
        k.value = "machine"; k.dispatchEvent(new Event("change"));
        const c = document.getElementById("compiler");
        c.value = "pdflatex"; c.dispatchEvent(new Event("change"));
      })()`);
      const scratch = await timed("machine compile of the ETSII template from scratch: click to PDF",
        `__smoke.state.lastResult = null; document.getElementById("compile").click()`,
        `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.state.lastResult.job === "etsii"`, 120 * MIN);
      await noteEngine();
      const machine = await page(`(() => { const r = __smoke.state.lastResult;
        return { backend: r.backend, pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length,
          passes: r.passes.map((p) => p.ms), format: r.format }; })()`);
      console.log(`      ${JSON.stringify(machine)}`);
      record("the machine compiles the template from scratch",
        scratch === true && machine.pdf && machine.errors === 0, JSON.stringify(machine));
      // That slow, the page offers the tab's engine (offerTab()); taken, the
      // thesis compiles with BusyTeX, its biblatex first compile one run.
      const offered = await waitFor("the offer of the tab's engine",
        `!document.getElementById("tryWasm").hidden &&
         [...document.querySelectorAll("#log > div")].some((d) => /took \\d+ s on the machine/.test(d.textContent))`,
        MIN).catch(() => false);
      record("a compile that slow is offered the tab's engine", offered === true, String(offered));
      if (offered === true) {
        const inTabDone = await timed("ETSII template compiled in the tab from the offer: click to result",
          `__smoke.state.lastResult = null; document.getElementById("tryWasm").click()`,
          `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.state.lastResult.job === "etsii"`, 20 * MIN);
        await noteEngine();
        const inTab = await page(`(() => { const r = __smoke.state.lastResult;
          return { backend: r.backend, pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length,
            runs: r.upToDate ? 0 : r.passes[0].runs, skipped: r.upToDate ? 0 : r.passes[0].skipped,
            engine: document.getElementById("engineKind").value }; })()`);
        console.log(`      ${JSON.stringify(inTab)}`);
        record("taken, it compiles the thesis with BusyTeX",
          inTabDone === true && inTab.backend === "busytex" && inTab.pdf && inTab.errors === 0 && inTab.engine === "wasm",
          JSON.stringify(inTab));
        // The session's second BusyTeX compile of the thesis: handed what the
        // first wrote (src/tex/busytex.js), its first run is the fixed point,
        // biber makes the same .bbl, and nothing else need run.
        record("handed the last compile's files, in one or two engine runs where the first took four",
          Number.isInteger(inTab.runs) && inTab.runs <= 2, JSON.stringify(inTab));
      }
    }
  }

  if (INRIA) {
    // XeLaTeX on the machine, with fonts and packages the image lacks
    // (fontawesome7, MnSymbol, Inria Sans, Fira Mono), which the installer
    // fetches from the mirror. The poster used minted, which needs a Python
    // the machine lacks, and biber, which it lacks too; it now uses listings
    // and biblatex's bibtex backend.
    console.log("\nthe inria poster with XeLaTeX on the machine");
    const dir = join(ROOT, "texs/inria");
    const walk = (at) => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(at ? `${at}/${entry.name}` : entry.name) : [at ? `${at}/${entry.name}` : entry.name]);
    const names = walk("").filter((name) => !/(^README\.md$|demo\.png$)/.test(name));
    const seeded = await page(`(async () => {
      const writes = [];
      for (const name of ${JSON.stringify(names)}) {
        const response = await fetch("/texs/inria/" + name.split("/").map(encodeURIComponent).join("/"));
        if (!response.ok) throw new Error(name + " answered HTTP " + response.status);
        writes.push({ path: name, bytes: new Uint8Array(await response.arrayBuffer()) });
        if (__smoke.state.project) __smoke.state.project.dirty.mark(name);
      }
      await __smoke.texFiles.apply(__smoke.guestRun, __smoke.state.emulator, { writes });
      await __smoke.refreshFiles();
      __smoke.setMain("inria-poster.tex", { remember: false });
      return writes.length;
    })()`);
    record("the poster and its theme are on the project", seeded === names.length, `${seeded} of ${names.length}`);

    // BusyTeX's XeTeX first, while the machine has none of the poster's fonts
    // or packages: what its packs lack -- MnSymbol, fontawesome7, the Inria
    // and Fira fonts -- comes from the machine's tree or a mirror container
    // unpacked in memory, and Inria Sans and Fira Mono are set from their
    // files (src/tex/busytex.js). Tectonic crashed here, on fontawesome7's
    // glyph-name scan; BusyTeX's XeTeX does not.
    if (BUSYTEX) {
      await page(`(() => {
        const s = document.getElementById("engineKind");
        s.value = "wasm"; s.dispatchEvent(new Event("change"));
        const c = document.getElementById("compiler");
        c.value = "xelatex"; c.dispatchEvent(new Event("change"));
      })()`);
      await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
      await waitFor("the BusyTeX poster compile to start", `__smoke.state.compiling`, MIN).catch(() => {});
      // A failure of the engine would fall back to the machine, which installs
      // what the poster needs: the first time, minutes.
      const posterWasmDone = await waitFor("the BusyTeX poster compile to finish", `!__smoke.state.compiling`, 30 * MIN);
      record("BusyTeX's poster compile ends", posterWasmDone === true, String(posterWasmDone));
      const busy = await page(`(() => { const r = __smoke.state.lastResult;
        const lines = [...document.querySelectorAll("#log > div")].map((d) => d.textContent);
        return { job: r && r.job, backend: r && r.backend, engine: r && r.engine,
          pdf: !!(r && r.pdf), errors: r ? r.log.errors.map((e) => e.message).slice(0, 5) : [],
          fellBack: lines.some((l) => /BusyTeX failed on this document/.test(l)),
          families: ((r && r.fonts) || []).map((f) => f.family),
          took: ((r && r.fromTree) || []).filter((n) => /\\.(sty|cls)$/.test(n)) };
      })()`);
      record("Inria Sans and Fira Mono set from their files",
        ["Inria Sans", "Fira Mono"].every((family) => busy.families.includes(family)), JSON.stringify(busy.families));
      record("what its packs lack came from the machine",
        ["fontawesome7.sty", "MnSymbol.sty"].every((name) => busy.took.includes(name)), JSON.stringify(busy.took));
      const clean = busy.job === "inria-poster" && busy.backend === "busytex" && busy.engine === "xelatex" && busy.pdf && busy.errors.length === 0;
      record("and BusyTeX's XeTeX compiles it, fontawesome7 and all", clean, JSON.stringify(busy));
      console.log(`      | ${busy.fellBack ? "BusyTeX failed, and the machine compiled it" : clean ? "compiled in the tab" : "stopped"}`);
      if (!clean) {
        // What stopped it, from its own log: each error with what follows, and the end.
        const tail = await page(`(async () => {
          const bytes = await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path: "inria-poster.log" });
          const lines = new TextDecoder().decode(bytes).split("\\n");
          const marks = lines.flatMap((l, i) => /^!|Enter file name|terminal|^\\*\\*/.test(l) ? [lines.slice(i, i + 5).join(" / ")] : []);
          return [...marks.slice(0, 8), "-- last lines --", ...lines.slice(-25)];
        })()`).catch((err) => [`the log could not be read: ${err.message}`]);
        for (const line of tail) console.log(`      : ${String(line).slice(0, 300)}`);
      }
    }

    await page(`(() => {
      const s = document.getElementById("engineKind");
      s.value = "machine"; s.dispatchEvent(new Event("change"));
      const c = document.getElementById("compiler");
      c.value = "xelatex"; c.dispatchEvent(new Event("change"));
    })()`);
    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    await waitFor("the poster compile to start", `__smoke.state.compiling`, MIN).catch(() => {});
    const posterDone = await waitFor("the poster compile to finish",
      `!__smoke.state.compiling && __smoke.state.lastResult && __smoke.state.lastResult.job === "inria-poster"`, 30 * MIN);
    record("the machine compiles the poster with XeLaTeX", posterDone === true, String(posterDone));
    const poster = await page(`(() => { const r = __smoke.state.lastResult;
      return { compiler: r.compiler, pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.map((e) => e.message).slice(0, 5),
        citations: r.log.citations.map((c) => c.name), installed: (r.installs || []).flatMap((i) => i.added),
        shown: __smoke.viewer.pages.length };
    })()`);
    const written = await page(`(async () => {
      const bytes = await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path: "inria-poster.log" });
      return (new TextDecoder().decode(bytes).match(/^Output written on .*$/m) || ["no output line"])[0];
    })()`);
    console.log(`      | its log: ${written}`);
    record("with no errors: listings, not minted", poster.pdf && poster.errors.length === 0, JSON.stringify(poster));
    record("and every citation resolves through bibtex", poster.citations.length === 0, JSON.stringify(poster.citations));
    record("and the viewer shows its pages", poster.shown >= 1 && poster.shown === poster.pages, JSON.stringify(poster));
    console.log(`      installed for it: ${poster.installed.join(", ") || "nothing"}`);
    // What follows compiles main.tex with pdfLaTeX: the reboot's first compile
    // is checked for the preamble format the first session kept, which an
    // XeLaTeX compile never has.
    await page(`(() => {
      const c = document.getElementById("compiler");
      c.value = "pdflatex"; c.dispatchEvent(new Event("change"));
      __smoke.setMain("main.tex", { remember: false });
    })()`);
  }
  await page(`(() => {
    const s = document.getElementById("engineKind");
    s.value = "machine"; s.dispatchEvent(new Event("change"));
  })()`);

  // A sync held the guest until its commit landed, so a compile clicked
  // during one sat at "waiting for the machine…" for as long as the host
  // took. It lets go once the disk is read; the commit and the ref update
  // are network. The fake host holds the branch's ref update open for a
  // while, and a compile is clicked inside that window.
  if (fake) {
    console.log("\na compile while a sync's commit is out");
    // The starter, whatever an earlier mode made the main document: a
    // compile that outlasts the held ref update proves nothing (--etsii's
    // thesis took 407 s on the machine, and the idle sync ran inside it).
    await page(`__smoke.setMain("main.tex", { remember: false })`);
    // A compile first, so the disk has chunks to sync (the idle sync may
    // have settled the last one's).
    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    await waitFor("a compile to dirty the disk", shown, 15 * MIN);
    // An idle sync can still be out here. A compile longer than the idle
    // stretch (--etsii-machine's thesis, 20 minutes) outlasts the timer its
    // start armed, and that sync takes the guest when the compile ends and
    // uploads as this begins: the hold caught it instead (81 chunks), the
    // click queued behind it, and the queued sync took the compile's writes,
    // leaving nothing owed to check. Every sync already started lands first.
    await page(`(() => { __smoke.syncsLanded = false; __smoke.state.syncQueue.then(() => { __smoke.syncsLanded = true; }); return true; })()`);
    await waitFor("the syncs already started to land", "__smoke.syncsLanded", 8 * MIN, 200);
    const HOLD_MS = 30 * 1000;
    fake.holdRef(branch, HOLD_MS);
    try {
      await page(`document.getElementById("sync").click()`);
      // waitFor evaluates in the page; the host's count is read here.
      const deadline = Date.now() + 2 * MIN;
      while (!fake.held() && Date.now() < deadline) await sleep(100);
      await echoLog();
      record("the sync's ref update is held open", fake.held() > 0);
      const clicked = Date.now();
      await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
      await waitFor("the compile during the sync", shown, 15 * MIN, 100);
      const tookMs = Date.now() - clicked;
      const stillOut = fake.held() > 0;
      console.log(`      compile during the held sync: ${(tookMs / 1000).toFixed(1)} s, sync still out: ${stillOut}`);
      record("a compile clicked while the sync's commit is out does not wait for it", stillOut,
        `${(tookMs / 1000).toFixed(1)} s, the ref update held ${HOLD_MS / 1000} s`);
      const during = await page(`(() => { const r = __smoke.state.lastResult; return { pdf: !!r.pdf, errors: r.log.errors.length }; })()`);
      record("and it writes its PDF", during.pdf && during.errors === 0, JSON.stringify(during));
      // The Sync button is disabled for the whole of a sync it started.
      await waitFor("the held sync to land", `!document.getElementById("sync").disabled`, 3 * MIN);
      // The compile changed the disk after the sync read it: that is the
      // next sync's, and planner.synced() used to forget it.
      record("what the compile wrote after the capture is still owed", await page(`__smoke.planner.machineOwed`));
    } finally {
      fake.holdRef(branch, 0);
    }
  }

  console.log("\nsync: the machine lane, on request");
  const machineBefore = machineCommits(await branchState(branch));
  await page(`document.getElementById("sync").click()`);
  // The status is written before the project lane's follow-up commit and
  // planner.synced(); wait for the whole sync, or the assertion below races it.
  await waitFor("the sync",
    `/^(Synced to|Nothing to sync)/.test(document.getElementById("status").textContent) && !__smoke.planner.machineOwed`,
    // With --inria this sync carries the poster's installed fonts, ~285 MB: 470 s in
    // one run, past 480 s in the next.
    INRIA ? 25 * MIN : 8 * MIN);
  const synced = await branchState(branch);
  record("Sync commits the machine lane", machineCommits(synced) > machineBefore, `${machineCommits(synced)} vs ${machineBefore}`);
  record("and nothing is owed after it", await page(`!__smoke.planner.machineOwed`));
  record("the tree still carries both lanes",
    synced.paths.includes("manifest.json") && synced.paths.includes("project/main.tex"));
  // The WASM lanes put nothing on the disk: installing Lato for BusyTeX made
  // this sync 470 chunks, 117.5 MB; unpacked in memory it is a few chunks.
  const uploads = (await logLines()).map((l) => l.match(/(\d+) chunks?, (\d+) uploaded, ([\d.]+) MB/)).filter(Boolean);
  const last = uploads.at(-1);
  // The poster's packages are installed onto the disk by tlmgr, so that sync
  // is large by design.
  if (INRIA) console.log(`      the upload, with the poster's installs: ${last ? last[0] : "no sync line"}`);
  else record("and its upload is small: the WASM lanes wrote nothing big onto the disk",
    !!last && Number(last[3]) < 20, last ? last[0] : "no sync line");

  console.log("\nhistory");
  await page(`document.getElementById("history").click()`);
  const versions = await waitFor("the history list", `document.querySelectorAll(".hist-version").length`, 2 * MIN);
  record("the history lists the document's versions", versions >= 2, `${versions} versions`);
  // "reading this version…" is also a .empty in #histFiles, so only a listed
  // file with drawn rows (or the explicit no-change message) means it loaded.
  // A binary first file (--etsii uploads a .jpg, first by name) shows its
  // sizes, not rows.
  const opened = await waitFor("a version's changes",
    `(document.querySelectorAll("#histFiles .hist-file").length && document.querySelectorAll("#histDiff .row").length && "diff") ||
     (document.querySelectorAll("#histFiles .hist-file").length && /^Binary file: /.test(document.querySelector("#histDiff .empty")?.textContent || "") && "binary") ||
     (/changed no project files/.test(document.getElementById("histFiles").textContent) && "none")`, MIN);
  record("and the newest version opens to its diff", opened === "diff" || opened === "binary", String(opened));
  await page(`document.getElementById("historyDialog").close()`);

  const lease = await branchState(`${branch}-lease`);
  record("the lease branch names this tab as holder", !!lease && lease.paths.includes("lease.json"));

  // A file the machine lane captures and the project lane never sends: made
  // through the console, behind the editor, then a Sync. A project commit
  // that failed after its machine commit leaves the branch the same way.
  // A repository's .git/ beside it, as a clone into the project leaves one:
  // no git tree can hold it (src/tex/project.js isTreePath()), and the one
  // project commit that listed it was refused by GitHub on every retry.
  console.log("\na file made behind the editor");
  const made = await page(`(async () => {
    const out = await __smoke.guestRun("printf 'made behind the editor\\\\n' > /disk/project/behind.tex && " +
      "mkdir -p /disk/project/.git && printf '[core]\\\\n' > /disk/project/.git/config; echo rc=$?",
      { until: (t) => /rc=\\d+\\n/.test(t) && /~% $/.test(t) });
    return /rc=0/.test(out);
  })()`);
  record("a file is made on the disk behind the editor", made === true, String(made));
  const beforeBehind = machineCommits(await branchState(branch));
  await page(`document.getElementById("sync").click()`);
  // Waited on at the branch: the status still says the last sync's "Synced to".
  await waitForBranch("the machine commit", (s) => machineCommits(s) > beforeBehind, 8 * MIN).catch(() => {});
  await waitFor("the project lane after it", `!__smoke.state.project.dirty.size`, MIN).catch(() => {});
  const behind = await branchState(branch);
  record("the machine lane captures it and the project lane does not send it",
    machineCommits(behind) > beforeBehind && !behind.paths.includes("project/behind.tex"),
    `${machineCommits(behind)} vs ${beforeBehind}; ${behind.paths.filter((p) => p.startsWith("project/")).join(", ")}`);

  // The same branch again, in the same browser: what a user does every day,
  // and the only boot that hydrates an existing machine. Its chunks should
  // all come from this browser's copy (src/core/objectcache.js, filled by the
  // sync above), the project pull should find the disk already matching the
  // branch, and the edits should be there. The reload keeps the tab's
  // sessionStorage, so the holder name and with it the lease carry over.
  console.log("\nsecond boot: the same branch, in the same browser");
  await waitFor("the cache to hold the synced chunks",
    `!__smoke.objectCache || __smoke.objectCache.stats.puts > 0`, MIN);
  await sleep(1000);
  if (!await reload()) return;
  const rebooted = await timed("second boot of the branch: click to running", `document.getElementById("boot").click()`,
    BOOTED, 15 * MIN);
  record("the branch boots again", rebooted === true, String(rebooted));
  if (rebooted !== true) return;
  const lines = await logLines();
  const restored = lines.map((l) => l.match(/restored (\d+) chunks? in [\d.]+ s: (\d+) from this browser's copy, (\d+) downloaded/)).find(Boolean);
  record("its chunks are restored", !!restored && Number(restored[1]) > 0, restored ? restored[0] : "no restore line");
  if (restored) {
    // The copy is counted by object, and chunks with the same bytes share one
    // (a TeX install's disk has some), so "none downloaded" is the test.
    record("every one from this browser's copy, none downloaded",
      Number(restored[2]) > 0 && Number(restored[2]) <= Number(restored[1]) && Number(restored[3]) === 0, restored[0]);
  }
  record("the project pull finds the disk already the branch's",
    !lines.some((l) => /files? pulled from the branch/.test(l)),
    lines.filter((l) => /pulled from the branch/.test(l)).join(" | "));
  record("and keeps nothing against it",
    !lines.some((l) => /newer on the disk|changed both on the branch/.test(l)),
    lines.filter((l) => /newer on the disk|changed both on the branch/.test(l)).join(" | "));
  // Written before each machine sync captured the disk (src/tex/project.js
  // BASE_PATH), so the hydrated disk carries it and the pull read it.
  const recorded = await page(`(() => {
    const text = __smoke.state.project.recorded;
    if (!text) return "no record was read";
    const index = JSON.parse(text).index;
    return index["main.tex"] === __smoke.state.project.index.get("main.tex") || "main.tex: " + index["main.tex"];
  })()`);
  record("the disk carried its record of the project files", recorded === true, String(recorded));
  const skipped = lines.find((l) => /warm set is this branch's own/.test(l));
  console.log(`      | prefetch: ${skipped || "no warm chunk was this branch's own"}`);
  // Off the disk, not the editor: with --resume the main document is the
  // résumé, so main.tex is not what the editor opens.
  record("and main.tex still has both edits", await page(`(async () => {
    const bytes = await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path: "main.tex" });
    const t = new TextDecoder().decode(bytes);
    return t.includes("Smoke edit one.") && t.includes("Smoke edit two.");
  })()`));
  if (!RESUME) {
    // The format the first session kept (src/tex/preamble.js formatStore),
    // brought back for this session's first compile instead of a dump after it.
    await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
    await waitFor("the new session's first compile", shown, 15 * MIN);
    const restored = await page(`(() => ({
      format: __smoke.state.lastResult.format,
      back: [...document.querySelectorAll("#log > div")].some((d) => /preamble format of main\\.tex is back from an earlier session/.test(d.textContent))
    }))()`);
    record("a new session's first compile brings the kept format back and loads it",
      restored.back && restored.format.used && !restored.format.rejected, JSON.stringify(restored));
  }
  // Neither the tree nor the disk's record names it, so the boot owes it to
  // the branch (src/tex/project.js newOnDisk()) -- and nothing else: not the
  // compiled PDF, not a build output.
  const owed = lines.filter((l) => /on the disk but not on the branch/.test(l));
  record("the boot owes the file made behind the editor to the branch, and nothing else",
    owed.length === 1 && /^project: behind\.tex is on the disk/.test(owed[0]), owed.join(" | "));
  await waitForBranch("behind.tex on the branch", (s) => s.paths.includes("project/behind.tex"), 3 * MIN)
    .then(() => record("and the project lane sends it", true))
    .catch((err) => record("and the project lane sends it", false, err.message));
  const withGit = await branchState(branch);
  record("leaving the .git/ beside it on the disk and off the branch",
    !withGit.paths.some((p) => /(^|\/)\.git\//i.test(p)),
    withGit.paths.filter((p) => /\.git\//i.test(p)).join(", "));
  record("and the page says why", (await logLines()).some((l) => /\.git\/ \(1 file\) stays on the machine's disk/.test(l)));

  // A boot whose pull fails must not commit the disk over the branch's
  // project/: with the index empty, the boot's adoption did exactly that,
  // and any later project commit would send the workspace as the whole
  // project. The pull is made to fail at its one read (the only share file
  // named "names-"); the machine still syncs, and the next boot finds the
  // session's edit newer on the disk.
  console.log("\nthird boot: the project pull fails");
  if (!await reload()) return;
  const beforeThird = await branchState(branch);
  await page(`(() => {
    const timer = setInterval(() => {
      const emulator = __smoke.state.emulator;
      if (!emulator) return;
      clearInterval(timer);
      const create = emulator.create_file.bind(emulator);
      let failed = false;
      emulator.create_file = (name, bytes) => {
        if (!failed && /^names-/.test(name)) {
          failed = true;
          return Promise.reject(new Error("the smoke test failed this read on purpose"));
        }
        return create(name, bytes);
      };
    }, 5);
    document.getElementById("boot").click();
  })()`);
  const third = await waitFor("the third boot", BOOTED, 15 * MIN);
  record("the branch boots with its pull failing", third === true, String(third));
  if (third !== true) return;
  const thirdLines = await logLines();
  record("the failure is said, with the project lane off",
    thirdLines.some((l) => /pull failed: the smoke test failed this read on purpose.*does not commit/.test(l)),
    thirdLines.filter((l) => /pull failed/.test(l)).join(" | "));
  const afterBoot = await branchState(branch);
  record("and nothing is committed at boot", JSON.stringify(afterBoot.messages) === JSON.stringify(beforeThird.messages),
    afterBoot.messages.slice(0, 3).join(" | "));
  await page(`(async () => {
    const path = "main.tex";
    const bytes = await __smoke.texFiles.read(__smoke.guestRun, __smoke.state.emulator, { path });
    const text = new TextDecoder().decode(bytes).replace("\\\\end{document}", "Smoke edit three.\\n\\\\end{document}");
    await __smoke.texFiles.write(__smoke.guestRun, __smoke.state.emulator, { path, bytes: new TextEncoder().encode(text) });
    __smoke.state.project.dirty.mark(path);
  })()`);
  await page(`document.getElementById("sync").click()`);
  await waitFor("the sync",
    `/^(Synced to|Nothing to sync)/.test(document.getElementById("status").textContent) && !__smoke.planner.machineOwed`, 8 * MIN);
  const afterSync = await branchState(branch);
  const branchMain = String(await afterSync.read("project/main.tex"));
  record("an edit then reaches the machine lane, not project/",
    machineCommits(afterSync) > machineCommits(beforeThird) &&
    afterSync.messages.filter((m) => /^project:/.test(m)).length === beforeThird.messages.filter((m) => /^project:/.test(m)).length &&
    branchMain.includes("Smoke edit two.") && !branchMain.includes("Smoke edit three."),
    afterSync.messages.slice(0, 3).join(" | "));
  // A user's day: compile, leave, come back and compile with nothing
  // changed. This session's compile is digested and its outputs synced (the
  // project lane is off, so the disk's record of the project stays as it
  // was), and the next session's first compile should run no pass.
  await page(`(() => { __smoke.state.digestAfterMs = 0; __smoke.setMain("main.tex", { remember: false }); })()`);
  await page(`__smoke.state.lastResult = null; document.getElementById("compile").click()`);
  await waitFor("a digested compile before the reload", shown, 15 * MIN);
  const thirdDigest = await page(`__smoke.state.lastResult.digest || null`);
  await page(`document.getElementById("sync").click()`);
  await waitFor("the sync that captures its outputs",
    `!__smoke.planner.machineOwed && !__smoke.state.syncing && !document.getElementById("sync").disabled`, 8 * MIN);

  console.log("\nfourth boot: the edit comes back to project/");
  if (!await reload()) return;
  await page(`document.getElementById("boot").click()`);
  const fourth = await waitFor("the fourth boot", BOOTED, 15 * MIN);
  record("the branch boots again", fourth === true, String(fourth));
  if (fourth !== true) return;
  const fourthLines = await logLines();
  record("main.tex is found newer on the disk",
    fourthLines.some((l) => /^project: main\.tex is newer on the disk/.test(l)),
    fourthLines.filter((l) => /^project:/.test(l)).join(" | "));
  await waitForBranch("the edit in project/", async (s) => String(await s.read("project/main.tex")).includes("Smoke edit three."), 3 * MIN)
    .then(() => record("and the project lane commits it", true))
    .catch((err) => record("and the project lane commits it", false, err.message));
  // The pull kept the disk's main.tex and wrote nothing, so the disk is the
  // one the third session's last compile left.
  record("the third session's last compile was digested", /^[0-9a-f]{32}$/.test(thirdDigest || ""), String(thirdDigest));
  if (thirdDigest) {
    await page(`__smoke.setMain("main.tex", { remember: false })`);
    await timed("a new session's compile with nothing changed: click to PDF",
      `__smoke.state.lastResult = null; document.getElementById("compile").click()`, shown, 15 * MIN);
    await noteEngine();
    const carried = await page(`(() => { const r = __smoke.state.lastResult;
      return { upToDate: !!r.upToDate, passes: r.passes.length, pdf: !!r.pdf, shown: __smoke.viewer.pages.length }; })()`);
    record("so this session's first compile, nothing changed, shows its PDF with no pass",
      carried.upToDate && carried.passes === 0 && carried.pdf && carried.shown > 0, JSON.stringify(carried));
  }

  // Compiling from scratch, last: it removes the build's outputs, which the
  // steps above rely on. The preamble format stays -- it holds no compile's
  // output -- and the kept one comes back for this session's compile.
  console.log("\ncompiling from scratch");
  const finalShown = `!__smoke.state.compiling && !!__smoke.state.lastResult && __smoke.viewer.pages.length > 0`;
  const linesBefore = (await logLines()).length;
  await page(`__smoke.state.lastResult = null; document.getElementById("cleanCompile").click()`);
  await waitFor("the compile from scratch", finalShown, 15 * MIN);
  const cleaned = await page(`(() => { const r = __smoke.state.lastResult;
    return { pdf: !!r.pdf, errors: r.log.errors.length, format: r.format }; })()`);
  const said = (await logLines()).slice(linesBefore).find((l) => /auxiliary files? of main\.tex/.test(l)) || "";
  record("Clean removes the main document's .aux and compiles it from scratch",
    cleaned.pdf && cleaned.errors === 0 && /main\.aux/.test(said), `${JSON.stringify(cleaned)} ${said}`);
  record("and with the preamble format, which it keeps", !!cleaned.format && cleaned.format.used && !cleaned.format.rejected,
    JSON.stringify(cleaned.format));

  // A tab that dies between a save and any sync: the edit was on the disk,
  // which is the emulator's memory, and nowhere else. The browser's journal
  // (src/tex/journal.js) kept it, and the next boot offers it back. The
  // crash is a reload with syncing switched off once the save has landed,
  // so neither lane can carry the edit first, whatever the timers do.
  console.log("\nfifth boot: an edit lost with its tab, offered back");
  await page(`document.getElementById("sync").click()`);
  await waitFor("a sync before the crash",
    `!__smoke.state.syncing && !document.getElementById("sync").disabled && !__smoke.planner.machineOwed`, 8 * MIN);
  const openBefore = await page(`__smoke.state.currentFile`);
  record("main.tex is the open file before the crash", openBefore === "main.tex", String(openBefore));
  await page(`(() => {
    const doc = __smoke.view.state.doc.toString();
    const at = doc.lastIndexOf("\\\\end{document}");
    __smoke.view.dispatch({ changes: { from: at, insert: "Smoke edit lost with its tab.\\n" } });
  })()`);
  await waitFor("the save to the disk", `!__smoke.state.dirty && document.getElementById("savestate").textContent === "saved"`, MIN);
  await page(`__smoke.state.syncable = false`);
  // The journal's write is queued behind the save's own; give IndexedDB a moment.
  await sleep(500);
  if (!await reload()) return;
  await page(`document.getElementById("boot").click()`);
  const fifth = await waitFor("the fifth boot", BOOTED, 15 * MIN);
  record("the branch boots after the crash", fifth === true, String(fifth));
  if (fifth !== true) return;
  const offered = await page(`(() => ({
    shown: !document.getElementById("recoverbar").hidden,
    text: document.getElementById("recoverText").textContent,
    editor: __smoke.view.state.doc.toString().includes("Smoke edit lost with its tab.")
  }))()`);
  record("the edit the disk lost is offered back above the editor",
    offered.shown && /main\.tex/.test(offered.text) && !offered.editor, JSON.stringify(offered));
  // Before any click, the disk's PDF -- the clean compile's -- is in the
  // viewer (showLastPdf()), said to be the last compile's.
  const preview = await waitFor("the disk's PDF without a click",
    `__smoke.viewer.pages.length > 0 && !__smoke.state.lastResult`, 2 * MIN);
  record("the boot shows the disk's PDF without a click", preview === true &&
    await page(`!document.getElementById("pdfnotice").hidden`), String(preview));
  await page(`document.getElementById("recoverRestore").click()`);
  const recovered = await waitFor("the restored edit in the editor",
    `__smoke.view.state.doc.toString().includes("Smoke edit lost with its tab.")`, 2 * MIN);
  record("Restore puts the edit back on the disk and in the editor", recovered === true, String(recovered));
  await waitForBranch("the restored edit in project/",
    async (s) => String(await s.read("project/main.tex")).includes("Smoke edit lost with its tab."), 3 * MIN)
    .then(() => record("and the project lane carries it to the branch", true))
    .catch((err) => record("and the project lane carries it to the branch", false, err.message));

  // A .zip dropped on the tree -- a project downloaded from Overleaf, its
  // files inside one folder -- is unpacked into the project when the page's
  // question is answered yes (zip.js unzip(), projectEntries()).
  console.log("\na .zip unpacked into the project");
  const unpacked = await page(`(async () => {
    const { zip } = await import("/src/tex/zip.js");
    const enc = new TextEncoder();
    const archive = await zip([
      { path: "overleaf-export/imported.tex", bytes: enc.encode("\\\\documentclass{article}\\n") },
      { path: "overleaf-export/figs/note.txt", bytes: enc.encode("unzipped\\n") }
    ]);
    const asked = [];
    window.confirm = (question) => { asked.push(question); return true; };
    const transfer = new DataTransfer();
    transfer.items.add(new File([archive], "project.zip", { type: "application/zip" }));
    const sidebar = document.getElementById("sidebar");
    for (const type of ["dragenter", "dragover", "drop"]) {
      sidebar.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
    for (let i = 0; i < 300 && !__smoke.state.files.includes("figs/note.txt"); i++) await new Promise((r) => setTimeout(r, 100));
    const read = await __smoke.texFiles.readMany(__smoke.guestRun, __smoke.state.emulator, ["figs/note.txt", "imported.tex"]);
    return { asked: asked.length, files: __smoke.state.files.filter((f) =>
        ["imported.tex", "figs/note.txt", "project.zip", "overleaf-export/imported.tex"].includes(f)),
      note: new TextDecoder().decode(read.get("figs/note.txt") || new Uint8Array()) };
  })()`);
  record("a dropped .zip is unpacked, its wrapping folder taken off",
    unpacked.asked === 1 && unpacked.note === "unzipped\n" &&
    JSON.stringify(unpacked.files.sort()) === JSON.stringify(["figs/note.txt", "imported.tex"]), JSON.stringify(unpacked));
}

const BOOTED = `(__smoke.state.booted && /^Running/.test(document.getElementById("status").textContent)) || ` +
  `(document.getElementById("status").className.includes("bad") && "bad:" + document.getElementById("status").textContent)`;

async function logLines() {
  return page(`[...document.querySelectorAll("#log > div")].map((d) => d.textContent)`);
}

/** Reload the page and connect it to the branch again, as a user returning to it would. */
async function reload() {
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/app/tex-smoke.html` });
  shownLog = 0;
  await waitFor("the page again", `!!window.__smoke && !!document.getElementById("connect")`, MIN);
  await page(`(() => {
    document.getElementById("hostKind").value = "github";
    document.getElementById("token").value = ${JSON.stringify(token)};
    document.getElementById("repo").value = ${JSON.stringify(`${owner}/${repo}`)};
    document.getElementById("branch").value = ${JSON.stringify(branch)};
    document.getElementById("connect").click();
  })()`);
  const reconnected = await waitFor("Connected", `/^Connected as/.test(document.getElementById("status").textContent) || (document.getElementById("status").className.includes("bad") && "bad:" + document.getElementById("status").textContent)`, MIN);
  if (reconnected !== true) record("reconnects after the reload", false, String(reconnected));
  return reconnected === true;
}

let failure = null;
try {
  await run();
} catch (err) {
  failure = err;
  await echoLog().catch(() => {});
  console.log(`\n  FAIL  ${err.message}`);
}
for (const error of pageErrors) record("no uncaught error in the page", false, error);

if (timings.length) {
  console.log("\ntimings");
  for (const { label, ms, engine } of timings) {
    // A compile answered from the disk (upToDate()) ran no pass.
    const passes = engine && engine.passes.length
      ? `passes ${engine.passes.map((m) => (m / 1000).toFixed(1)).join(" + ")} s`
      : "no pass";
    const share = engine ? `   (chain ${(engine.totalMs / 1000).toFixed(1)} s, ${passes})` : "";
    const b = timings.find((t) => t.label === label).busy;
    const busy = b ? `   (${b.attempts} compile${b.attempts === 1 ? "" : "s"}, ${b.runs} engine runs, ` +
      `${b.skipped} left out, ${b.fromTree} files handed over, ${b.fetched} fetched while running)` : "";
    console.log(`  ${(ms / 1000).toFixed(1).padStart(6)} s  ${label}${share}${busy}`);
  }
}

// ------------------------------------------------------------------- cleanup

ws.close();
chrome.kill();
server.close();
setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may hold it */ } }, 1000);
if (REAL && !KEEP) {
  for (const name of [branch, `${branch}-lease`, `${branch}-site`]) {
    try {
      if (await realHost.resolveRef(name)) { await realHost.deleteBranch(name); console.log(`deleted ${name}`); }
    } catch (err) { console.log(`could not delete ${name}: ${err.message}`); }
  }
}

const failed = results.filter((r) => !r.ok).length + (failure ? 1 : 0);
console.log(`\n${results.length - results.filter((r) => !r.ok).length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
