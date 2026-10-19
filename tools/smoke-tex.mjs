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
//
// Needs spikes/tex/image/tex-disk.img (the page boots from it) and Chrome
// (CHROME, or the default install path). The token is typed into the page
// over the DevTools protocol and never printed; nothing reads .env.
//
// Seams, both in a copy of tex.js served under another name, never in the
// page itself: the host's endpoint (for the fake), and window.__smoke, a
// handle on the editor and state the driver reads and types through.

import http from "node:http";
import { createReadStream, existsSync, readFileSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { join, extname, dirname, normalize } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFakeGitHost } from "./fake-git-host.mjs";

const ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), ".."));
const REAL = process.argv.includes("--real");
const KEEP = process.argv.includes("--keep");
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
  const create = "state.host = createHost(kind, { token, owner, repo, governor: state.governor });";
  if (!js.includes(create)) throw new Error("tex.js no longer creates its host where the smoke test expects");
  if (!REAL) {
    js = js.replace(create,
      "state.host = createHost(kind, { token, owner, repo, governor: state.governor, endpoint: `${location.origin}/__github` });");
  }
  return js + "\nwindow.__smoke = { view, state, viewer, historyView, planner };\n";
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

async function waitFor(label, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await echoLog();
    const value = await page(expression).catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${label}`);
    await sleep(1000);
  }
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
  await page(`document.getElementById("boot").click()`);
  const booted = await waitFor("the machine to run",
    `(__smoke.state.booted && /^Running/.test(document.getElementById("status").textContent)) || (document.getElementById("status").className.includes("bad") && "bad:" + document.getElementById("status").textContent)`,
    15 * MIN);
  record("boots from the image to a running machine", booted === true, String(booted));
  if (booted !== true) return;
  record("the lease is held and syncing is on", await page(`__smoke.state.syncable && !!__smoke.state.keeper && __smoke.state.keeper.holds()`));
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
  await page(`document.getElementById("compile").click()`);
  await waitFor("the compile to start", `__smoke.state.compiling`, MIN).catch(() => {});
  await waitFor("the compile to finish", `!__smoke.state.compiling && !!__smoke.state.lastResult`, 15 * MIN);
  const compiled = await page(`(() => { const r = __smoke.state.lastResult;
    return { pdf: !!r.pdf, pages: r.log.pages, errors: r.log.errors.length, shown: __smoke.viewer.pages.length }; })()`);
  record("the compile writes a PDF", compiled.pdf, JSON.stringify(compiled));
  record("with no errors", compiled.errors === 0, JSON.stringify(compiled));
  record("and the viewer shows its pages", compiled.shown >= 1 && compiled.shown === compiled.pages, JSON.stringify(compiled));

  console.log("\nsync: the machine lane, on request");
  const machineBefore = machineCommits(await branchState(branch));
  await page(`document.getElementById("sync").click()`);
  await waitFor("the sync", `/^(Synced to|Nothing to sync)/.test(document.getElementById("status").textContent)`, 8 * MIN);
  const synced = await branchState(branch);
  record("Sync commits the machine lane", machineCommits(synced) > machineBefore, `${machineCommits(synced)} vs ${machineBefore}`);
  record("and nothing is owed after it", await page(`!__smoke.planner.machineOwed`));
  record("the tree still carries both lanes",
    synced.paths.includes("manifest.json") && synced.paths.includes("project/main.tex"));

  console.log("\nhistory");
  await page(`document.getElementById("history").click()`);
  const versions = await waitFor("the history list", `document.querySelectorAll(".hist-version").length`, 2 * MIN);
  record("the history lists the document's versions", versions >= 2, `${versions} versions`);
  // "reading this version…" is also a .empty in #histFiles, so only a listed
  // file with drawn rows (or the explicit no-change message) means it loaded.
  const opened = await waitFor("a version's changes",
    `(document.querySelectorAll("#histFiles .hist-file").length && document.querySelectorAll("#histDiff .row").length && "diff") ||
     (/changed no project files/.test(document.getElementById("histFiles").textContent) && "none")`, MIN);
  record("and the newest version opens to its diff", opened === "diff", String(opened));
  await page(`document.getElementById("historyDialog").close()`);

  const lease = await branchState(`${branch}-lease`);
  record("the lease branch names this tab as holder", !!lease && lease.paths.includes("lease.json"));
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
