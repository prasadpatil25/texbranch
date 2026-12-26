// The projects page and the editor page, driven in headless Chrome.
//
// tools/smoke-tex.mjs boots tex.html. The pages around it -- app/projects.html
// (sign-in, the project list, rename, tags, archive, trash, copy, new
// projects from a template or a .zip) and app/editor.html (the same tex.js in
// Overleaf's chrome) -- were checked by throwaway scripts while they were
// built, and a change to tex.js could break editor.html without any suite
// noticing: the page must carry every id tex.js looks up. This keeps those
// checks.
//
//   node tools/smoke-projects.mjs              in-memory GitHub (tools/fake-git-host.mjs)
//   node tools/smoke-projects.mjs --real       github.com: GITHUB_TOKEN + RRD_REPO=owner/repo
//   node tools/smoke-projects.mjs --busytex    also: BusyTeX loaded twice in one profile,
//                                              the second from this browser's copy
//   node tools/smoke-projects.mjs --remote-assets
//                                              the large assets from another origin, as on a
//                                              static host (assets.json; tools/stage-assets.mjs)
//   node tools/smoke-projects.mjs --https      also: the machine's https:// through the dev
//                                              relay (tools/tunnel.mjs) to api.github.com,
//                                              so it needs this computer's internet
//   node tools/smoke-projects.mjs --apk-timing --https, plus apk add python3 timed in
//                                              its parts: lists, download, install
//                                              (minutes; Alpine's mirror through the relay)
//   SMOKE_ONLY=tab node tools/smoke-projects.mjs
//                                              the tab's engine alone, without the machine
//                                              (SMOKE_ONLY=busytex: its two loads alone)
//   ... --keep                                 leave the branches it made (--real)
//
// --real writes to RRD_REPO: projects named with this run's id, the
// projects record's branch (rrd-projects) when the repository had none, and
// their -lease and -site refs; all of it is deleted at the end unless --keep.
// Use a repository kept for tests. Without --real, GitHub's sign-in is also
// driven through a real tools/bridge.mjs and tools/fake-github.mjs (its device
// flow), when port 9000 is free and a POSIX shell runs the fake's script.
//
// The token is typed into the page over the DevTools protocol and never
// printed. One seam, in a copy of tex.js served under another name: the
// host's endpoint (for the in-memory host) and window.__smoke, a handle on
// the editor the driver reads through.

import http from "node:http";
import { createReadStream, existsSync, readFileSync, statSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, extname, dirname, normalize } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createFakeGitHost } from "./fake-git-host.mjs";
import { createHost } from "../src/host/index.js";
import { blobId } from "../src/core/objectid.js";
import { readMeta, forget, updateMeta, META_REF } from "../src/tex/meta.js";
import { readReview, updateReview, addThread, anchorAt } from "../src/tex/review.js";
import { stagedFiles } from "./stage-assets.mjs";
import { Lease } from "../src/core/lease.js";
import { relay } from "./signin-worker/relay.js";
import { commit as projectCommit } from "../src/tex/project.js";
import { auditBothThemes } from "./contrast.mjs";

const ROOT = normalize(join(dirname(fileURLToPath(import.meta.url)), ".."));
const REAL = process.argv.includes("--real");
const KEEP = process.argv.includes("--keep");
const BUSYTEX = process.argv.includes("--busytex");
const REMOTE_ASSETS = process.argv.includes("--remote-assets");
// --apk-timing: with --https's relay up, where an install's time goes (apkTiming()).
const APK_TIMING = process.argv.includes("--apk-timing");
const HTTPS = APK_TIMING || process.argv.includes("--https");
const PORT = Number(process.env.SMOKE_PORT || 8019);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT || 9339);
const CHROME = process.env.CHROME ||
  ["C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".wasm": "application/wasm", ".txt": "text/plain", ".png": "image/png"
};
const BUSYTEX_DIR = "/spikes/tex/image/busytex/";

if (!existsSync(join(ROOT, "spikes/tex/image/tex-disk.img"))) {
  console.error("no spikes/tex/image/tex-disk.img: build the TeX image first (spikes/tex/build-image.mjs)");
  process.exit(2);
}
if (!CHROME) { console.error("no Chrome found; set CHROME"); process.exit(2); }
if (BUSYTEX && !existsSync(join(ROOT, "spikes/tex/image/busytex/busytex.wasm"))) {
  console.error("--busytex needs spikes/tex/image/busytex/; run node spikes/tex/busytex.mjs");
  process.exit(2);
}

let owner = "smoke", repo = "rrd", token = "smoke-token-not-a-secret", fake = null;
if (REAL) {
  token = process.env.GITHUB_TOKEN || "";
  [owner, repo] = String(process.env.RRD_REPO || "").replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").split("/");
  if (!token || !owner || !repo) {
    console.error("--real needs GITHUB_TOKEN and RRD_REPO=owner/repo in the environment");
    process.exit(2);
  }
} else {
  fake = createFakeGitHost({ owner, repo, login: "smoke-tester" });
}
/** This run's mark: in every branch and title it makes, so a shared repository's other branches are told apart. */
const RUN = Date.now().toString(36).slice(-5);

function testScript() {
  let js = readFileSync(join(ROOT, "app/tex.js"), "utf8");
  const create = "state.host = createHost(kind, { token, owner, repo, governor: state.governor, ...tokenRenewal(token) });";
  if (!js.includes(create)) throw new Error("tex.js no longer creates its host where the smoke test expects");
  if (!REAL) js = js.replace(create, "state.host = createHost(kind, { token, owner, repo, governor: state.governor, ...tokenRenewal(token), endpoint: `${location.origin}/__github` });");
  return js + "\nwindow.__smoke = { view, state, theme, applyTheme };\n";
}

// The BusyTeX probe page: load, compile one line, report; stale pack entries
// are planted first when asked, for the clean-up to find.
const BUSYTEX_PAGE = String.raw`<!doctype html><script type="module">
import { busytexCompiler, ASSETS } from "/src/tex/busytex.js";
const out = { summary: null, err: null };
const P = "%2Fsrc%2Ftex%2Fbuild/wasm/";
if (location.search.includes("plant=1")) {
  await new Promise((resolve) => {
    const q = indexedDB.open("EM_PRELOAD_CACHE", 1);
    q.onsuccess = () => {
      const tx = q.result.transaction(["METADATA", "PACKAGES"], "readwrite");
      tx.objectStore("METADATA").put({ uuid: "old", chunkCount: 1 }, "metadata/" + P + "texlive-basic.data");
      tx.objectStore("PACKAGES").put(new ArrayBuffer(1024), "package/" + P + "texlive-basic.data/0");
      tx.oncomplete = () => { q.result.close(); resolve(); };
    };
    q.onerror = () => resolve();
  });
}
try {
  const worker = await busytexCompiler.load((e) => { if (e.type === "ready") out.summary = e.summary; });
  const result = await new Promise((resolve) => {
    worker.onmessage = ({ data }) => { if (data.pdf !== undefined || data.exception || data.exit_code !== undefined) resolve(data); };
    worker.postMessage({ files: [{ path: "main.tex", contents: "\\documentclass{article}\\begin{document}Kept.\\end{document}\n" }],
      main_tex_path: "main.tex", bibtex: null, biber: false, makeindex: null, rerun: true, verbose: "silent",
      driver: "pdftex_bibtex8", data_packages_js: [new URL("texlive-extra.js", ASSETS).href] });
  });
  out.pdf = result.pdf ? (result.pdf.length || result.pdf.byteLength) : 0;
} catch (e) { out.err = String(e && e.message || e); }
for (let i = 0; i < 40 && !out.summary; i++) await new Promise((r) => setTimeout(r, 250));
const db = await new Promise((r) => { const q = indexedDB.open("EM_PRELOAD_CACHE"); q.onsuccess = () => r(q.result); q.onerror = () => r(null); });
out.metadata = db ? await new Promise((r) => { const q = db.transaction("METADATA").objectStore("METADATA").getAllKeys(); q.onsuccess = () => r(q.result.map(String)); }) : [];
window.__busytex = out;
</script>`;

// ------------------------------------------------------------------- server

const busytexServed = [];

/** A file, with Range and HEAD, the way serve.py serves one; `extra` headers on top. */
function sendFile(req, res, url, path, extra = {}) {
  const size = statSync(path).size;
  // As serve.py: the BusyTeX folder may be cached for a day, nothing else.
  const headers = {
    "content-type": TYPES[extname(path)] || "application/octet-stream", "accept-ranges": "bytes",
    "cache-control": url.startsWith(BUSYTEX_DIR) ? "public, max-age=86400" : "no-store", ...extra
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
}

// --remote-assets: the app on localhost, the large assets on another origin
// with dots in its name (127.0.0.1, another port), laid out as
// tools/stage-assets.mjs stages them and served with CORS, as an object store
// would. The app's own server then answers nothing under spikes/tex/.
const APP_HOST = REMOTE_ASSETS ? "localhost" : "127.0.0.1";
const ASSET_PORT = PORT + 1;
const ASSET_BASE = `http://127.0.0.1:${ASSET_PORT}/`;
const appAssetAsks = [];
const assetAsks = [];

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    const url = decodeURIComponent(u.pathname);
    if (fake && url.startsWith("/__github/")) return await fake.handle(req, res, url.slice("/__github".length) + u.search);
    // The static site's sign-in, played here: signin.json names a relay for
    // "localhost" (the app runs on 127.0.0.1), and the relay is the Worker's
    // own code in front of tools/fake-github.mjs.
    if (RELAY && url === "/signin.json") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ github: { localhost: { clientId: RELAY_CLIENT, relay: `http://localhost:${PORT}/__relay`,
        web: true, authorize: `${FAKE_GITHUB}/login/oauth/authorize`,
        // The GitHub App (app/idp.js's test app: tokens that expire after 40 s).
        app: { clientId: RELAY_APP, slug: "texbranch-test" } } } }));
    }
    if (RELAY && url.startsWith("/__relay/")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const renewing = new URLSearchParams(Buffer.concat(chunks).toString()).get("grant_type") === "refresh_token";
      if (renewing) relayRenewals++;
      const headers = {};
      for (const name of ["origin", "content-type", "accept"]) if (req.headers[name]) headers[name] = req.headers[name];
      const answer = await relay(new Request(`http://localhost:${PORT}${url.slice("/__relay".length)}`, {
        method: req.method, headers, body: req.method === "POST" ? Buffer.concat(chunks) : undefined
      }), { CLIENT_ID: RELAY_CLIENT, CLIENT_SECRET: "test-client-secret-do-not-trust",
        APP_CLIENT_ID: RELAY_APP, APP_CLIENT_SECRET: "test-app-secret-do-not-trust",
        ALLOWED_ORIGINS: `http://localhost:${PORT}`, GITHUB_BASE: FAKE_GITHUB });
      // GitHub has spent the refresh token by now; only its answer is late.
      if (renewing && relayLate) { relaySpent++; await sleep(relayLate); }
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      return res.end(Buffer.from(await answer.arrayBuffer()));
    }
    if (url === "/app/editor.html") {
      res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      return res.end(readFileSync(join(ROOT, "app/editor.html"), "utf8").replace('src="./tex.js"', 'src="./tex-projects-smoke.js"'));
    }
    if (url === "/app/tex-projects-smoke.js") { res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }); return res.end(testScript()); }
    if (url === "/__busytex.html") { res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }); return res.end(BUSYTEX_PAGE); }
    if (REMOTE_ASSETS && url === "/assets.json") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ assets: { [APP_HOST]: ASSET_BASE } }));
    }
    if (REMOTE_ASSETS && url.startsWith("/spikes/tex/")) { appAssetAsks.push(url); res.writeHead(404); return res.end(); }
    const path = normalize(join(ROOT, url));
    if (!path.startsWith(ROOT) || !existsSync(path) || statSync(path).isDirectory()) { res.writeHead(404); return res.end(); }
    if (url.startsWith(BUSYTEX_DIR)) busytexServed.push(url.slice(BUSYTEX_DIR.length));
    sendFile(req, res, url, path);
  } catch (err) {
    // A request that failed after its answer began (a client gone mid-stream) cannot take a 500 as well.
    if (!res.headersSent) res.writeHead(500);
    res.end(String(err.message));
  }
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const origin = `http://${APP_HOST}:${PORT}`;
// Node asks the in-memory host by address: "localhost" may resolve to ::1 first.
const host = createHost("github", { token, owner, repo, ...(REAL ? {} : { endpoint: `http://127.0.0.1:${PORT}/__github` }) });

let assetServer = null;
if (REMOTE_ASSETS) {
  const staged = new Map(stagedFiles().files.map((f) => [`/${f.path}`, f.source]));
  const cors = { "access-control-allow-origin": origin, "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges" };
  assetServer = http.createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, HEAD", "access-control-allow-headers": "*", "access-control-max-age": "86400" });
      return res.end();
    }
    const source = staged.get(url);
    assetAsks.push(url);
    if (!source) { res.writeHead(404, cors); return res.end(); }
    if (url.startsWith(BUSYTEX_DIR)) busytexServed.push(url.slice(BUSYTEX_DIR.length));
    sendFile(req, res, url, source, cors);
  });
  await new Promise((r) => assetServer.listen(ASSET_PORT, "127.0.0.1", r));
  console.log(`assets from ${ASSET_BASE} (${staged.size} files as staged), the app from ${origin}`);
}

// GitHub's sign-in through a real bridge and the fake GitHub's device flow.
const FAKE_GITHUB = "http://127.0.0.1:9100";
const helpers = [];
async function bridgeFree() {
  try { await fetch("http://localhost:9000/_bridge/status", { signal: AbortSignal.timeout(1000) }); return false; } catch { return true; }
}
let bridge = false;
/** The static site's sign-in relay, played on localhost when the fake GitHub runs (and the app is on 127.0.0.1). */
let RELAY = false;
const RELAY_CLIENT = "Iv1.test-client-do-not-trust";
/** The fake's GitHub App, whose user tokens expire after 40 s (app/idp.js). */
const RELAY_APP = "Iv23.test-app-do-not-trust";
/** Renewals of an app token the relay has passed on. */
let relayRenewals = 0;
/** Hold a renewal's answer back this long (ms), and how many were held once GitHub had answered. */
let relayLate = 0;
let relaySpent = 0;
if (!REAL && await bridgeFree()) {
  helpers.push(spawn(process.execPath, [join(ROOT, "tools/fake-github.mjs"), "--port", "9100",
    "--callback", `http://localhost:${PORT}/app/projects.html`], { stdio: "ignore" }));
  helpers.push(spawn(process.execPath, [join(ROOT, "tools/bridge.mjs"), "--github-client-id", "Iv1.test-client-do-not-trust", "--github-base", FAKE_GITHUB], { stdio: "ignore" }));
  bridge = true;
  RELAY = !REMOTE_ASSETS;
}

// ------------------------------------------------------------------- chrome

const profile = mkdtempSync(join(tmpdir(), "rrd-projects-smoke-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
  "--window-size=1500,950", "--no-first-run", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 100 && !target; i++) {
  try { target = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()).find((t) => t.type === "page"); } catch { /* not up yet */ }
  if (!target) await sleep(200);
}
if (!target) { console.error("Chrome did not open its DevTools port"); process.exit(2); }
let ws = null;
let nextId = 0;
const pending = new Map();
const pageErrors = [];
/** Drive the tab at `url` from now on (the lease section moves to a new tab). */
async function attach(url) {
  ws = new WebSocket(url);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  ws.addEventListener("message", onMessage);
}
function onMessage(event) {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    pageErrors.push((d.exception && d.exception.description) || d.text);
  }
  // A page left with unsynced work asks; Chrome asks only after a user
  // gesture, which this driver never makes, but one is answered if it comes.
  if (msg.method === "Page.javascriptDialogOpening") {
    // A step that expects a question sets the answer: text for a prompt
    // (the file tree's Rename and New file), false for No.
    const answer = dialogAnswer;
    ws.send(JSON.stringify({ id: ++nextId, method: "Page.handleJavaScriptDialog",
      params: answer === false ? { accept: false } : { accept: true, ...(typeof answer === "string" ? { promptText: answer } : {}) } }));
  }
}
/** What the next prompt or confirm is answered: null accepts as asked, a string types it, false says No. */
let dialogAnswer = null;
await attach(target.webSocketDebuggerUrl);
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
/** With RRD_SHOTS=<folder>, a screenshot of the page there, to look at a view by eye; nothing otherwise. */
async function shot(name) {
  if (!process.env.RRD_SHOTS) return;
  const r = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(process.env.RRD_SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64"));
}

/** Evaluate in the page. The expression is never printed: it may hold the token. */
async function page(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
  return r.result.result.value;
}
async function go(url) { await send("Page.navigate", { url }); await sleep(1500); }
async function waitFor(label, expression, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (await page(expression)) return true; } catch { /* navigating */ } await sleep(500); }
  console.log(`      | timed out waiting for ${label}`);
  return false;
}
/** A condition on the host, asked until it holds: a real host's reads lag its writes. */
async function until(fn, ms = REAL ? 30000 : 5000) {
  const t0 = Date.now();
  for (;;) {
    try { if (await fn()) return true; } catch { /* asked again */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(REAL ? 2000 : 300);
  }
}

/** WCAG AA contrast (tools/contrast.mjs) for every visible text and icon in `root`, light and dark. */
async function contrastIn(label, { root = "body" } = {}) {
  const { checked, found } = await auditBothThemes(page, { root });
  record(`${label}: every text and icon meets WCAG AA contrast, light and dark (${checked} checked)`, checked > 0 && found.length === 0,
    found.slice(0, 4).join(" | "));
}

let passed = 0, failed = 0;
const failures = [];
function record(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}${detail ? `   [${detail}]` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);

const click = (sel) => page(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("no " + ${JSON.stringify(sel)}); el.click(); return true; })()`);
const typeInto = (sel, text) => page(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event("input")); return true; })()`);
const rowTitles = () => page(`[...document.querySelectorAll("#rows a.title")].map(a => a.textContent)`);
async function rowMenu(title, item) {
  await page(`(() => { const tr = [...document.querySelectorAll("#rows tr")].find(t => t.querySelector("a.title")?.textContent === ${JSON.stringify(title)}); tr.querySelector(".icon-btn.more").click(); return true; })()`);
  await page(`(() => { const b = [...document.querySelectorAll(".pop.open .pop-menu button")].find(b => b.textContent === ${JSON.stringify(item)}); b.click(); return true; })()`);
  await sleep(300);
}
/** The list, narrowed to this run's projects (a real repository may hold others). */
async function narrow() {
  await typeInto("#search", RUN);
  await page(`document.getElementById("search").dispatchEvent(new Event("input")); true`);
  await sleep(200);
}
const branchPaths = async (name) => {
  const ref = await host.resolveRef(name);
  return ref ? (await host.readTree(ref.tree)).map((e) => e.path) : null;
};
const meta = async () => (await readMeta(host)).meta;
const projectsUrl = `${origin}/app/projects.html${REAL ? "" : `?api=${encodeURIComponent(`${origin}/__github`)}`}`;

/** Every branch this run made, for the clean-up. */
const made = new Set();
const metaExisted = !!(await host.resolveRef(META_REF));

async function put(branch, files, message = "create machine on smoke") {
  const head = await host.resolveRef(branch);
  const list = await Promise.all(Object.entries(files).map(async ([p, t]) => {
    const bytes = new TextEncoder().encode(t);
    return { path: p, bytes, id: await blobId(bytes) };
  }));
  await host.commit({ branch, message, files: list, parent: head ? head.commit : null });
  made.add(branch);
}

// ------------------------------------------------------------------- run

async function run() {
  // SMOKE_ONLY=busytex: the BusyTeX section alone, for working on it.
  if (process.env.SMOKE_ONLY === "busytex") {
    await send("Page.enable");
    await send("Runtime.enable");
    return busytexSection();
  }
  // SMOKE_ONLY=tab: the tab's engine without the machine, on a project of
  // its own with contents and a biber bibliography (about a minute).
  if (process.env.SMOKE_ONLY === "tab") {
    await send("Page.enable");
    await send("Runtime.enable");
    const branch = `opencode-${RUN}-tab`;
    await put(branch, {
      "project/main.tex": "\\documentclass{article}\n\\usepackage[backend=biber]{biblatex}\n\\addbibresource{refs.bib}\n\\title{Tab}\n\\begin{document}\n" +
        "\\maketitle\n\\tableofcontents\n\\section{One}\\label{one}\nSee~\\ref{two} and \\cite{x}.\n\\section{Two}\\label{two}\nText.\n\\printbibliography\n\\end{document}\n",
      "project/refs.bib": "@book{x, title={A Book}, author={Ann Author}, year={2020}, publisher={P}}\n"
    }, "project: smoke");
    await go(projectsUrl);
    await page(`sessionStorage.setItem("rrd.auth", ${JSON.stringify(JSON.stringify({ kind: "github", token, repo: `${owner}/${repo}`, login: REAL ? owner : "smoke-tester" }))}); true`);
    return tabSessionSection(branch);
  }
  const THESIS = `opencode-${RUN}-Thesis`;
  const NOTES = `opencode-${RUN}-Old-Notes`;
  await put(THESIS, { "manifest.json": "{}", "project/main.tex": "a" });
  await put(NOTES, { "manifest.json": "{}", "project/main.tex": "b" });
  await send("Page.enable");
  await send("Runtime.enable");

  section("sign-in");
  if (RELAY) {
    // On another origin, so its storage leaves the main sign-in alone.
    await go(`http://localhost:${PORT}/app/projects.html?api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    await page(`localStorage.clear(); sessionStorage.clear(); true`);
    await go(`http://localhost:${PORT}/app/projects.html?api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    record("signin.json's relay offers Sign in with GitHub (the static site's way)",
      await waitFor("relay sign-in", `!document.getElementById("oauthBox").hidden`, 6000));
    record("with the GitHub App offered as a link below it",
      await page(`!document.getElementById("githubAppSignIn").hidden`));
    record("and the access token's way in folded beside them, Keep me signed in outside the fold",
      await page(`!document.getElementById("tokenFold").open && !document.getElementById("remember").closest("#tokenFold")`));
    await page(`document.getElementById("tokenFold").open = true; true`);
    await contrastIn("the sign-in card, its token fold open", { root: "#signin" });
    await page(`document.getElementById("tokenFold").open = false; true`);
    // The web flow through the GitHub App's link: to GitHub's sign-in page (the
    // fake approves at once) and back with a code, which the relay exchanges.
    await page(`(() => { const r = document.getElementById("remember"); r.checked = true; document.getElementById("githubAppSignIn").click(); return true; })()`);
    const back = await waitFor("repository step", `!document.getElementById("repoStep").hidden`, 30000);
    record("the GitHub App's link goes to GitHub's sign-in page and back, signed in, no code to type", back,
      await page(`document.getElementById("signinMsg").textContent`));
    const address = await page(`location.search`);
    record("GitHub's code and state are off the address, the page's own query back on",
      !/[?&](code|state)=/.test(address) && /[?&]api=/.test(address), address);
    record("Keep me signed in, ticked before leaving for GitHub, holds after", await page(`(() => {
      const a = JSON.parse(localStorage.getItem("rrd.auth") || "null"); return !!a && a.kind === "github" && !!a.token; })()`));
    record("and the tab's record of the sign-in is gone", await page(`sessionStorage.getItem("rrd.signin.web") === null`));
    // Through the GitHub App: a token that expires, renewed through the relay.
    const appAuth = await page(`(() => { const a = JSON.parse(localStorage.getItem("rrd.auth") || "null") || {};
      return { app: a.app === true, refresh: /^ghr_/.test(a.refresh || ""), expires: a.expiresAt > Date.now() }; })()`);
    record("it signed in through the GitHub App: a token that expires and a refresh token kept",
      appAuth.app && appAuth.refresh && appAuth.expires, JSON.stringify(appAuth));
    record("the repository list says the app reaches only where it is installed, with where to add more",
      await page(`!document.getElementById("repoInstall").hidden && document.getElementById("repoInstallLink").href.includes("/apps/texbranch-test/installations/new")`));
    record("the token, 40 s long, was renewed through the relay before the list was read",
      await until(async () => relayRenewals > 0, 15000), `${relayRenewals} renewals`);
    // A sign-in that has ended: the stored token expired and its refresh token
    // one GitHub no longer accepts (spent by another tab, as on the live site).
    // The editor's opening screen offered the token form with the dead token in
    // it; now it says so and signs in again, back to the same project.
    await page(`(() => { const a = JSON.parse(localStorage.getItem("rrd.auth"));
      localStorage.setItem("rrd.auth", JSON.stringify({ ...a, repo: "me/ended-signin", refresh: "ghr_spent", expiresAt: Date.now() - 1000 })); return true; })()`);
    const endedEditor = `http://localhost:${PORT}/app/editor.html?host=github&repo=${encodeURIComponent("me/ended-signin")}&branch=ended-signin&api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`;
    await go(endedEditor);
    record("an editor whose sign-in ended says so, and offers signing in again rather than the token form",
      await waitFor("the sign-in card", `!document.getElementById("signinAgain").hidden && document.getElementById("conn").hidden &&
        /sign in again/i.test(document.getElementById("openingError").textContent) &&
        !/bad_refresh_token/.test(document.getElementById("openingError").textContent)`, 20000),
      await page(`document.getElementById("openingError").textContent + " | conn hidden: " + document.getElementById("conn").hidden`));
    await contrastIn("the editor's ended sign-in card", { root: "#opening" });
    await page(`document.getElementById("signinAgain").click(); true`);
    record("Sign in again is the projects page's sign-in card, said why, the address clean",
      await waitFor("the projects sign-in", `location.pathname.endsWith("/projects.html") && !document.getElementById("tokenStep").hidden &&
        /has ended/.test(document.getElementById("signinMsg").textContent) && !/[?&](signin|return)=/.test(location.search) &&
        localStorage.getItem("rrd.auth") === null`, 15000),
      await page(`location.search + " | " + document.getElementById("signinMsg").textContent`));
    record("Keep me signed in as it was", await page(`document.getElementById("remember").checked`));
    await page(`document.getElementById("githubAppSignIn").click(); true`);
    record("and signing in there comes back to the same project, its repository kept",
      await waitFor("back in the editor", `location.pathname.endsWith("/editor.html") &&
        new URLSearchParams(location.search).get("branch") === "ended-signin" &&
        (JSON.parse(localStorage.getItem("rrd.auth") || "null") || {}).repo === "me/ended-signin"`, 30000),
      await page(`[location.href, document.getElementById("signinMsg")?.textContent, sessionStorage.getItem("rrd.signin.again"),
        document.getElementById("repoStep") && !document.getElementById("repoStep").hidden ? "repo step" : "",
        (JSON.parse(localStorage.getItem("rrd.auth") || "null") || {}).repo].join(" | ")`));
    // The projects page removes nothing on a link's word: with a good sign-in,
    // ?signin=again goes straight back to the editor, and one naming another
    // site is ignored.
    // The test app's tokens live 40 s, so the page may renew one in between:
    // the same sign-in is everything but the token and its dates.
    const signedIn = `(() => { const a = JSON.parse(localStorage.getItem("rrd.auth") || "null"); if (!a || !a.token) return null; for (const k of ["token", "refresh", "expiresAt", "refreshExpiresAt"]) delete a[k]; return JSON.stringify(a); })()`;
    const signedNow = await page(signedIn);
    await go(`http://localhost:${PORT}/app/projects.html?signin=again&return=${encodeURIComponent(new URL(endedEditor).pathname + new URL(endedEditor).search)}&api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    record("a ?signin=again link signs no one out: with a good sign-in it goes straight back to the project",
      await waitFor("back in the editor", `location.pathname.endsWith("/editor.html") && ${signedIn} === ${JSON.stringify(signedNow)}`, 15000) && !!signedNow,
      await page(`location.href`));
    await go(`http://localhost:${PORT}/app/projects.html?signin=again&return=${encodeURIComponent("https://evil.example/app/editor.html?branch=x")}&api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    await sleep(1500);
    record("and an address that is not this site's editor is not followed",
      await page(`location.origin === "http://localhost:${PORT}" && location.pathname.endsWith("/projects.html") && !/return=/.test(location.search) &&
        ${signedIn} === ${JSON.stringify(signedNow)}`),
      await page(`location.href`));
    // A page left while its renewal is out: GitHub has spent the refresh token
    // and the answer finds nobody. The next page was signed out by that; now
    // the service worker holds the answer for it (src/host/renew-sw.js).
    for (const remember of [true, false]) {
      const which = remember ? "kept in the browser" : "of this tab alone";
      const list = `http://localhost:${PORT}/app/projects.html?api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`;
      const before = await page(`(() => { const a = { ...JSON.parse(localStorage.getItem("rrd.auth") || sessionStorage.getItem("rrd.auth")), expiresAt: Date.now() - 1000 };
        localStorage.removeItem("rrd.auth"); sessionStorage.removeItem("rrd.auth");
        (${remember} ? localStorage : sessionStorage).setItem("rrd.auth", JSON.stringify(a)); return a.refresh; })()`);
      relayLate = 3000;
      relaySpent = 0;
      await go(list);
      const spent = await until(() => relaySpent === 1, 15000);
      relayLate = 0;
      await go(list);
      const stored = `JSON.parse((${remember} ? localStorage : sessionStorage).getItem("rrd.auth") || "null")`;
      record(`a page left during a renewal leaves the next one signed in (a sign-in ${which})`,
        spent && await waitFor("the renewed sign-in", `(() => { const a = ${stored}; return !!a && a.refresh !== ${JSON.stringify(before)} && a.expiresAt > Date.now() &&
          (document.getElementById("signin").hidden || document.getElementById("tokenStep").hidden); })()`, 15000),
        await page(`document.getElementById("signinMsg").textContent + " | spent: ${relaySpent} | signed in: " + (${stored} !== null)`));
      record("and its answer waits nowhere once taken", await until(async () => await page(`new Promise((resolve) => {
        const open = indexedDB.open("rrd-renewals");
        open.onsuccess = () => { const db = open.result; const all = db.transaction("answers").objectStore("answers").count();
          all.onsuccess = () => { db.close(); resolve(all.result === 0); }; };
        open.onerror = () => resolve(false); })`), 5000));
    }
    // No sign-in at all in this tab (a project's link opened in a new tab, or
    // shared): the editor's card offered only the token form. Now GitHub's
    // sign-in first, the form folded, and back to the project once signed in.
    await page(`localStorage.clear(); sessionStorage.clear(); true`);
    await go(`http://localhost:${PORT}/app/editor.html?host=github&repo=${encodeURIComponent("me/first-signin")}&branch=first_signin&api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    record("an editor opened with no sign-in offers Sign in with GitHub first, the token form folded behind a button",
      await waitFor("the sign-in offer", `!document.getElementById("signinGithub").hidden && document.getElementById("conn").hidden &&
        !document.getElementById("useToken").hidden && document.activeElement === document.getElementById("signinGithub")`, 15000),
      await page(`["signinGithub", "useToken", "conn"].map((id) => id + ":" + !document.getElementById(id).hidden).join(" ") + " | " + document.getElementById("openingStep").textContent`));
    await contrastIn("the editor's sign-in card", { root: "#opening" });
    await page(`document.getElementById("useToken").click(); true`);
    record("Use an access token instead opens the form, the token's field focused",
      await page(`!document.getElementById("conn").hidden && document.getElementById("useToken").hidden && document.activeElement === document.getElementById("token")`));
    await page(`document.getElementById("signinGithub").click(); true`);
    record("Sign in with GitHub is the projects page's sign-in, naming the project and not as an ended sign-in, the address clean",
      await waitFor("the projects sign-in", `location.pathname.endsWith("/projects.html") && !document.getElementById("tokenStep").hidden &&
        document.getElementById("signinMsg").textContent === "Sign in to open first signin." && !/bad/.test(document.getElementById("signinMsg").className) &&
        !/[?&](signin|return)=/.test(location.search) && /[?&]api=/.test(location.search)`, 15000),
      await page(`location.search + " | " + document.getElementById("signinMsg").className + " | " + document.getElementById("signinMsg").textContent`));
    await waitFor("Sign in with GitHub", `!document.getElementById("oauthBox").hidden`, 6000);
    await page(`document.getElementById("githubSignIn").click(); true`);
    record("and signing in there comes back to the project, its repository kept",
      await waitFor("back in the editor", `location.pathname.endsWith("/editor.html") &&
        new URLSearchParams(location.search).get("branch") === "first_signin" &&
        (JSON.parse(sessionStorage.getItem("rrd.auth") || localStorage.getItem("rrd.auth") || "null") || {}).repo === "me/first-signin"`, 30000),
      await page(`location.href + " | " + sessionStorage.getItem("rrd.signin.again")`));
    // Sign in with GitHub, the OAuth App: listed by /user/repos, never as the GitHub App
    // (live, its token was taken for the app's and sent to /user/installations: 403).
    await page(`localStorage.clear(); sessionStorage.clear(); true`);
    await go(`http://localhost:${PORT}/app/projects.html?api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    await waitFor("Sign in with GitHub", `!document.getElementById("oauthBox").hidden`, 6000);
    await page(`document.getElementById("githubSignIn").click(); true`);
    const classic = await waitFor("repository step", `!document.getElementById("repoStep").hidden &&
      document.querySelectorAll("#repoList button").length > 0`, 30000);
    const classicAuth = await page(`(() => { const a = JSON.parse(sessionStorage.getItem("rrd.auth") || localStorage.getItem("rrd.auth") || "null") || {};
      return { app: a.app === true, msg: document.getElementById("repoMsg").hidden ? "" : document.getElementById("repoMsg").textContent }; })()`);
    record("Sign in with GitHub (the OAuth App) lists your repositories, not the app's installations",
      classic && !classicAuth.app && !classicAuth.msg, JSON.stringify(classicAuth));
    // A return this tab did not start (a forged link) is refused.
    await go(`http://localhost:${PORT}/app/projects.html?code=stolen&state=forged&api=${encodeURIComponent(`http://localhost:${PORT}/__github`)}`);
    record("a return this tab did not start is refused", await waitFor("refusal",
      `/did not start in this tab/.test(document.getElementById("signinMsg").textContent)`, 15000),
      await page(`document.getElementById("signinMsg").textContent`));
  }
  await go(projectsUrl);
  await page(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem("rrd.signinWith", "token"); true`);
  await go(projectsUrl);
  record("a browser whose last sign-in was a token's finds the token's way in open", await waitFor("fold open", `document.getElementById("tokenFold").open`, 6000));
  await page(`localStorage.clear(); sessionStorage.clear(); true`);
  await go(projectsUrl);
  record("Keep me signed in starts unticked", (await page(`document.getElementById("remember").checked`)) === false);
  const offered = bridge && await waitFor("GitHub sign-in", `!document.getElementById("oauthBox").hidden`, 6000);
  await sleep(300);
  record(offered ? "with GitHub's sign-in offered, the access token's way in starts folded"
                 : "with no GitHub sign-in offered, the access token's way in is open",
    (await page(`document.getElementById("tokenFold").open`)) === !offered);
  if (bridge && offered) {
    record("Sign in with GitHub is offered when the bridge can do it", true);
    await page(`window.open = () => null; document.getElementById("githubSignIn").click(); true`);
    await waitFor("device code", `document.getElementById("deviceUserCode").textContent.length > 3`, 15000);
    const code = await page(`document.getElementById("deviceUserCode").textContent`);
    const approved = await fetch(`${FAKE_GITHUB}/login/device?user_code=${encodeURIComponent(code)}&outcome=approve`).then((r) => r.ok, () => false);
    record("the fake GitHub approves the code", approved);
    record("GitHub's sign-in leads to the repository step", await waitFor("repository step", `!document.getElementById("repoStep").hidden`, 30000),
      await page(`document.getElementById("signinMsg").textContent`));
  } else {
    console.log(`      | GitHub's sign-in not driven: ${REAL ? "--real signs in with the token" : "port 9000 is busy, or the bridge did not start"}`);
  }
  if (!(await page(`!document.getElementById("repoStep").hidden`))) {
    await typeInto("#token", token);
    await click("#signinGo");
    record("the token signs in", await waitFor("repository step", `!document.getElementById("repoStep").hidden`, 30000),
      await page(`document.getElementById("signinMsg").textContent`));
  }
  record("the token stays in this tab, not the browser's storage", await page(`!localStorage.getItem("rrd.auth") && !!sessionStorage.getItem("rrd.auth")`));
  record("the way in is remembered for the fold next time",
    (await page(`localStorage.getItem("rrd.signinWith")`)) === (offered ? "github" : "token"),
    await page(`localStorage.getItem("rrd.signinWith")`));
  await waitFor("repositories", `document.querySelectorAll("#repoList button").length > 0`, 30000);
  record("the repositories are listed in groups", (await page(`document.querySelectorAll("#repoList .grp").length`)) >= 1);
  if (!REAL) {
    // A first sign-in, no repository holding projects yet: make one.
    record("a first sign-in is offered to make the repository: the form open, named latex-projects, the list folded",
      await waitFor("start", `document.getElementById("repoTitle").textContent === "Where your projects will live" &&
        !document.getElementById("repoCreate").hidden && document.getElementById("repoNewName").value === "latex-projects" &&
        !document.getElementById("repoBrowse").open`, 15000),
      await page(`document.getElementById("repoTitle").textContent + " | " + document.getElementById("repoBrowseSummary").textContent`));
  }
  record("a new GitHub user is shown where to make an account", await page(`(() => {
    const a = document.querySelector("#oauthBox .signup a"); return !!a && a.href === "https://github.com/signup"; })()`));
  if (REAL) {
    // Never make repositories on github.com: the one kept for tests is typed.
    await typeInto("#repoFilter", `${owner}/${repo}`);
    await click("#repoGo");
  } else {
    // New repository: the form, then the repository made and opened.
    await click("#repoNew");
    record("New repository opens a form: a name, private ticked", await page(`!document.getElementById("repoCreate").hidden &&
      document.getElementById("repoNewName").value === "latex-projects" && document.getElementById("repoNewPrivate").checked`));
    await typeInto("#repoNewName", "taken-name");
    await click("#repoCreateGo");
    record("a name the host refuses is said, and nothing opens", await waitFor("refusal",
      `/could not be created/.test(document.getElementById("repoMsg").textContent) && !document.getElementById("repoStep").hidden`, 15000),
      await page(`document.getElementById("repoMsg").textContent`));
    await typeInto("#repoNewName", repo);
    await click("#repoCreateGo");
    const opened = await waitFor("the new repository opened", `!document.getElementById("app").hidden`, 30000);
    const made = fake.created.at(-1) || {};
    record("Create and open makes a private repository with a first commit, and opens it",
      opened && made.name === repo && made.private === true && made.auto_init === true, JSON.stringify(made));
  }
  await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0 || !!document.querySelector(".empty-state")`, 30000);
  await narrow();
  const listed = await until(async () => {
    await narrow();
    const t = await rowTitles();
    if (t.length < 2) { await click("#refresh"); await sleep(REAL ? 2500 : 500); await narrow(); }
    return (await rowTitles()).length === 2;
  });
  record("the list shows this run's projects (one branch listing)", listed, (await rowTitles()).join(" | "));
  await page(`document.querySelector("#rows tr")?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); true`);
  await shot("projects");
  // The fonts come with the app (vendor/fonts/), not from Google Fonts.
  const faces = await page(`document.fonts.ready.then(() => ({
    loaded: [...new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")))].sort(),
    google: performance.getEntriesByType("resource").some((r) => /fonts\\.(googleapis|gstatic)\\.com/.test(r.name)),
    local: performance.getEntriesByType("resource").filter((r) => /\\/vendor\\/fonts\\/.+\\.woff2$/.test(r.name)).length }))`);
  await contrastIn("the project list");
  record("the sidebar's name says what TeXBranch is, on hover",
    await page(`document.querySelector("aside.side .brand").title === "TeXBranch: Write. Collaborate. Compile."`));
  record("the page's fonts load from the app, none from Google",
    faces.loaded.includes("IBM Plex Sans") && faces.loaded.includes("Archivo") && !faces.google && faces.local > 0, JSON.stringify(faces));

  section("rename, tags, archive, trash");
  const thesisTitle = (await rowTitles()).find((t) => /Thesis/.test(t));
  const notesTitle = (await rowTitles()).find((t) => /Notes/.test(t));
  const renamed = `Mémoire de thèse ${RUN}`;
  await rowMenu(thesisTitle, "Rename");
  await typeInto("#askInput", renamed);
  await click("#askGo");
  await waitFor("renamed", `[...document.querySelectorAll("#rows a.title")].some(a => a.textContent === ${JSON.stringify(renamed)})`, 30000);
  record("rename shows the new title", (await rowTitles()).includes(renamed));
  record("the record holds it, on its own branch", await until(async () => (await meta()).projects[THESIS]?.title === renamed));
  record("the project's branch is untouched", JSON.stringify(await branchPaths(THESIS)) === JSON.stringify(["manifest.json", "project/main.tex"]));
  const tag = `PhD-${RUN}`;
  await click("#newTag");
  await typeInto("#askInput", tag);
  await click("#askGo");
  await waitFor("tag", `[...document.querySelectorAll("#tagNav .nm")].some(n => n.textContent === ${JSON.stringify(tag)})`, 30000);
  record("a new tag shows in the sidebar", true);
  await rowMenu(renamed, "Tags");
  await page(`document.querySelector('#tagList input[data-tag=${JSON.stringify(tag)}]').click(); true`);
  await page(`document.querySelector('#tagsDialog button[value="go"]').click(); true`);
  await waitFor("chip", `[...document.querySelectorAll("#rows .chip")].some(c => c.textContent === ${JSON.stringify(tag)})`, 30000);
  record("the tag shows on the row", true);
  record("and in the record", await until(async () => (await meta()).projects[THESIS]?.tags?.includes(tag)));
  await page(`[...document.querySelectorAll("#tagNav .go")].find(b => b.textContent.includes(${JSON.stringify(tag)})).click(); true`);
  await sleep(300);
  record("the tag's view lists it", JSON.stringify(await rowTitles()) === JSON.stringify([renamed]));
  await click('.nav [data-view="all"]');
  await narrow();
  // A record write on github.com takes 3-4.5 s. In memory the same is made
  // by holding the record's ref updates, so an archive is still out when the
  // trash behind it is clicked: the page must show both, in order.
  if (fake) fake.holdRef(META_REF, 3000);
  await rowMenu(notesTitle, "Archive");
  await sleep(300);
  record("archive takes it off the list at once", !(await rowTitles()).includes(notesTitle));
  await click('.nav [data-view="archived"]');
  await sleep(300);
  record("into Archived", (await rowTitles()).includes(notesTitle));
  await rowMenu(notesTitle, "Move to trash");
  await click('.nav [data-view="trash"]');
  await sleep(300);
  record("from the archive into the trash, while the archive is still being written", (await rowTitles()).includes(notesTitle));
  // The window the bug lived in: the archive has landed, the trash has not.
  // A page that showed each write's answer as it came put the project back
  // in Archived here.
  if (await until(async () => (await meta()).projects[NOTES]?.archived === true, REAL ? 30000 : 10000)) {
    await sleep(500);
    record("the archive landing first does not take it out of the trash", (await rowTitles()).includes(notesTitle));
  }
  const bothLanded = await until(async () => (await meta()).projects[NOTES]?.trashed > 0, REAL ? 60000 : 15000);
  record("both writes land, the trash last", bothLanded && !(await meta()).projects[NOTES]?.archived);
  await sleep(REAL ? 1000 : 3500);
  record("and the page still shows it in the trash once they have", (await rowTitles()).includes(notesTitle));
  if (fake) fake.holdRef(META_REF, 0);
  await page(`[...document.querySelectorAll("#rows tr")].find(t => t.querySelector("a.title")?.textContent === ${JSON.stringify(notesTitle)}).querySelector('.icon-btn[title="Restore"]').click(); true`);
  await sleep(REAL ? 3000 : 800);
  await click('.nav [data-view="all"]');
  await narrow();
  record("restore brings it back", (await rowTitles()).includes(notesTitle));
  await rowMenu(notesTitle, "Move to trash");
  await sleep(REAL ? 3000 : 800);
  await click('.nav [data-view="trash"]');
  await sleep(300);
  await page(`[...document.querySelectorAll("#rows tr")].find(t => t.querySelector("a.title")?.textContent === ${JSON.stringify(notesTitle)}).querySelector('.icon-btn[title="Delete forever"]').click(); true`);
  await sleep(300);
  record("delete forever names the refs it removes", (await page(`document.getElementById("confirmList").textContent`)).includes(NOTES));
  await click("#confirmGo");
  await waitFor("deleted", `![...document.querySelectorAll("#rows a.title")].some(a => a.textContent === ${JSON.stringify(notesTitle)})`, 30000);
  record("delete forever removes the branch", await until(async () => !(await host.resolveRef(NOTES))));
  record("and its record", await until(async () => !(await meta()).projects[NOTES]));
  made.delete(NOTES);

  // Another browser's first sign-in, no repository remembered: the one that
  // holds the projects (it has rrd-projects now) is offered, not a new one.
  await page(`(() => { for (const s of [sessionStorage, localStorage]) { const a = JSON.parse(s.getItem("rrd.auth") || "null");
    if (a) { a.repo = ""; s.setItem("rrd.auth", JSON.stringify(a)); } } return true; })()`);
  await go(projectsUrl);
  record("a first sign-in in a browser is offered the repository that holds the projects",
    await waitFor("welcome", `document.getElementById("repoTitle").textContent === "Welcome back" &&
      document.getElementById("repoOpenFound").textContent.endsWith(${JSON.stringify(`/${repo}`)}) && !document.getElementById("repoOpenFound").closest("[hidden]")`, 30000),
    await page(`document.getElementById("repoTitle").textContent + " | " + document.getElementById("repoOpenFound").textContent`));
  record("with every other repository folded behind it", await page(`!document.getElementById("repoBrowse").open && /^Or choose another repository/.test(document.getElementById("repoBrowseSummary").textContent)`));
  await click("#repoOpenFound");
  record("and Open goes to its projects", await waitFor("projects", `!document.getElementById("app").hidden`, 30000));
  await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0`, 30000);

  section("copy");
  await click('.nav [data-view="all"]');
  await narrow();
  await rowMenu(renamed, "Make a copy");
  const preview = await page(`document.getElementById("askPreview").textContent`);
  const copyBranch = `Memoire-de-these-${RUN}-copy`;
  record("the copy's branch is shown before it is made", preview === `Branch: ${copyBranch}`, preview);
  await click("#askGo");
  made.add(copyBranch);
  const copied = await until(async () => {
    await narrow();
    if (!(await rowTitles()).includes(`${renamed} (copy)`)) { await click("#refresh"); await sleep(REAL ? 2500 : 500); }
    return (await rowTitles()).includes(`${renamed} (copy)`);
  });
  record("a copy with its own title", copied, (await rowTitles()).join(" | "));
  const original = await host.resolveRef(THESIS), copy = await host.resolveRef(copyBranch);
  record("at the original's commit", !!copy && copy.commit === original.commit);

  section("sharing");
  await rowMenu(renamed, "Share");
  record("a project's Share lists who can reach its repository", await waitFor("the people",
    `!!document.getElementById("shareDialog")?.open && [...document.querySelectorAll("#shareDialog .share-people li")].some((li) => li.textContent.includes(${JSON.stringify(owner)}) && /Owner/.test(li.textContent))`, 20000),
    await page(`document.getElementById("shareDialog")?.textContent.slice(0, 300) || "no dialog"`));
  record("says the whole repository is shared, not one project",
    /every project in/.test(await page(`document.querySelector("#shareDialog .share-lead").textContent`)));
  const shareLink = await page(`document.querySelector('#shareDialog input[aria-label="Link to this project"]').value`);
  await contrastIn("the Share dialog", { root: "#shareDialog" });
  record("and gives the project's link, with no token in it", shareLink.includes("/app/editor.html?host=github&") &&
    shareLink.includes(`branch=${encodeURIComponent(THESIS)}`) && !shareLink.includes(token), shareLink);
  if (!REAL) {
    // Inviting writes to the repository's access: only on the in-memory host.
    const invite = async (who) => { await typeInto('#shareDialog input[aria-label="Who to add"]', who); await click("#shareDialog button.primary"); };
    await invite("ben");
    record("inviting a username: GitHub's invitation, shown as waiting", await waitFor("the invitation",
      `/Invited ben/.test(document.querySelector("#shareDialog .share-msg").textContent) && [...document.querySelectorAll("#shareDialog .share-people li")].some((li) => /ben/.test(li.textContent) && /not accepted yet/.test(li.textContent))`, 15000) &&
      fake.invitations.some((i) => i.login === "ben"), await page(`document.querySelector("#shareDialog .share-msg").textContent`));
    await page(`[...document.querySelectorAll("#shareDialog .share-people li")].find((li) => /ben/.test(li.textContent)).querySelector("button").click(); true`);
    record("and withdrawing it", await until(async () => !fake.invitations.length) &&
      /Withdrew the invitation to ben/.test(await page(`document.querySelector("#shareDialog .share-msg").textContent`)),
      `${fake.invitations.length} left; ${await page(`document.querySelector("#shareDialog .share-msg").textContent`)}`);
    await invite("nobody-here");
    record("no such user is said, and nothing changes", await waitFor("the refusal",
      `/nobody-here could not be added/.test(document.querySelector("#shareDialog .share-msg").textContent)`, 15000) && !fake.invitations.length,
      await page(`document.querySelector("#shareDialog .share-msg").textContent`));
  }
  await page(`[...document.querySelectorAll("#shareDialog button")].find((b) => b.textContent === "Done").click(); true`);
  record("Done closes it", !(await page(`document.getElementById("shareDialog").open`)));
  if (!REAL) {
    const invitation = fake.inviteMe({ repo: "dan/thesis", from: "dan" });
    await go(projectsUrl);
    record("an invitation to this account shows on the project list, with Accept and Decline", await waitFor("the invitation",
      `!document.getElementById("appInvites").hidden && /dan invited you to dan.thesis/.test(document.getElementById("appInvites").textContent)`, 20000),
      await page(`document.getElementById("appInvites").textContent`));
    await page(`[...document.querySelectorAll("#appInvites button")].find((b) => b.textContent === "Decline").click(); true`);
    record("and Decline answers it on GitHub", await until(async () => invitation.answer === "declined") &&
      await waitFor("gone", `document.getElementById("appInvites").hidden`, 10000));
    await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0`, 30000);
  }

  section("a new project from a template, in editor.html");
  // The machine's engine for the sections that follow it (editor.html starts
  // a browser that has not chosen on the tab's, which boots nothing).
  await page(`localStorage.setItem("tex.engineKind", "machine"); true`);
  await click("#newProject");
  await click('[data-new="template"]');
  await sleep(300);
  await page(`[...document.querySelectorAll("#gallery button")].find(b => b.querySelector("b").textContent === "Article").click(); true`);
  await sleep(300);
  const article = `Quantum Notes ${RUN}`;
  const articleBranch = `Quantum-Notes-${RUN}`;
  await typeInto("#askInput", article);
  await page(`setTimeout(() => document.getElementById("askGo").click(), 50); true`);
  made.add(articleBranch);
  await waitFor("editor", `location.pathname.endsWith("/editor.html")`, 30000);
  await sleep(500);
  record("the template opens the editor with its files handed over", /seed=[0-9a-f]{24}/.test(await page(`location.search`)));
  const t0 = Date.now();
  record("the new project boots", await waitFor("boot", `!document.getElementById("switch").disabled`, 240000), `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (REMOTE_ASSETS) {
    const parts = assetAsks.filter((u) => /\/parts\/tex-disk-\d+-\d+\.img\.zst$/.test(u));
    record("the disk came from the asset host, as .img.zst parts", parts.length > 0, `${parts.length} parts`);
    record("the image's record and saved machine too", ["image.json", "boot-state.zst"].every((n) => assetAsks.includes(`/spikes/tex/image/${n}`)));
  }
  record("the opening screen goes", await waitFor("opening screen", `document.getElementById("opening").hidden`, 5000));
  await waitFor("tree", `document.querySelectorAll("#filetree .tree-file").length >= 2`, 15000);
  const tree = await page(`[...document.querySelectorAll("#filetree .tree-file")].map(f => f.dataset.path).sort().join()`);
  record("the template's files and no starter", tree === "main.tex,references.bib", tree);
  record("the editor shows the template's text", await waitFor("text", `/The Title of Your Article/.test(window.__smoke.view.state.doc.toString())`, 15000));
  record("the file tab names the open file", await waitFor("tab", `document.getElementById("fileTabName").textContent === "main.tex"`, 10000));
  record("the title is the project's", (await page(`document.getElementById("projTitle").textContent`)) === article);

  // Any machine compile is "slow" for this one, so the page offers the tab's engine (offerTab()).
  await page(`window.__smoke.state.slowMachineMs = 0; true`);
  await click("#compile");
  record("Recompile shows a PDF", await waitFor("PDF", `document.getElementById("pdfpages").childElementCount > 0 && !document.getElementById("downloadPdf").disabled`, 300000));
  await sleep(1000);
  const state = await page(`document.getElementById("compilestate").textContent`);
  // The offer had no way to say no: it stayed until taken. Its × hides it
  // and keeps the answer for this project in this browser.
  const tabOffered = await waitFor("the offer of the tab's engine",
    `!document.getElementById("tryWasm").hidden && !document.getElementById("tryWasmNo").hidden`, 15000);
  await page(`window.__smoke.state.slowMachineMs = undefined; true`);
  if (tabOffered) {
    await click("#tryWasmNo");
    const declined = await page(`({ offer: document.getElementById("tryWasm").hidden && document.getElementById("tryWasmNo").hidden,
      engine: document.getElementById("engineKind").value,
      kept: JSON.parse(localStorage.getItem("tex.tabOfferDeclined") || "[]").some((k) => k.endsWith("#" + ${JSON.stringify(articleBranch)})) })`);
    record("the tab's engine offered after a slow machine compile, its × hides the offer, keeps the machine and remembers the project",
      declined.offer && declined.engine === "machine" && declined.kept, JSON.stringify(declined));
  } else if (existsSync(join(ROOT, "spikes/tex/image/busytex/busytex.wasm"))) {
    record("the tab's engine offered after a slow machine compile", false, "no offer");
  } else {
    console.log("  skip  the tab's engine is offered only where BusyTeX's assets are served (node spikes/tex/busytex.mjs)");
  }
  record("its citation and references resolve", !/undefined|\?\?|error/i.test(state), state);
  // hyperref's links: the pages are canvases, and had none to follow.
  const linked = await waitFor("the PDF's links", `document.querySelectorAll("#pdfpages a.pdflink[data-internal]").length > 0`, 15000);
  const hrefs = await page(`[...document.querySelectorAll("#pdfpages a.pdflink")].map((a) => a.getAttribute("href"))`);
  record("the PDF's \\ref and \\cite are links into it, and no link goes anywhere but the web, mail or the document",
    linked && hrefs.every((h) => h === "#" || /^(https?|mailto):/.test(h)), hrefs.join(" "));
  await contrastIn("the editor, a project compiled");

  section("the log view, in place of the PDF");
  // The compile's own list, as tex.js published it: the view lists what the
  // classic strip (hidden here, still filled) lists.
  const stripRows = await page(`document.querySelectorAll("#diagnostics .d.error, #diagnostics .d.warning, #diagnostics .d.info").length`);
  await click("#logsBtn");
  record("the logs button turns the PDF pane into the log view",
    await page(`!document.getElementById("logsView").hidden && document.getElementById("pdfpane").classList.contains("logs-open") && getComputedStyle(document.getElementById("pdfwrap")).display === "none"`));
  const logsListed = await page(`Number(document.querySelector('#logsView [data-level="all"] span').textContent)`);
  record("listing what the compile reported", logsListed === stripRows, `${logsListed} listed, ${stripRows} in the strip`);
  record("the strip under the editor is not shown here", await page(`getComputedStyle(document.getElementById("diagnostics")).display === "none"`));
  await click("#logsBack");
  record("Back to PDF shows the PDF again", await page(`document.getElementById("logsView").hidden && getComputedStyle(document.getElementById("pdfwrap")).display !== "none"`));
  // A failed compile, as tex.js announces one: errors and no PDF (kept, to send again).
  await page(`window.__failed = () => document.dispatchEvent(new CustomEvent("rrd-diagnostics", { detail: { fresh: true, pdf: false, job: "main", items: [
    { severity: "error", message: "Undefined control sequence.", file: "main.tex", line: 3, count: 1,
      hint: "\\\\toprule comes from the booktabs package, which is not loaded. Add it to the preamble.", add: "\\\\usepackage{booktabs}",
      excerpt: "./main.tex:3: Undefined control sequence.\\nl.3 \\\\toprule" },
    { severity: "warning", message: "LaTeX Font Warning: Font shape undefined", file: "main.tex", line: null, count: 1 },
    { severity: "info", message: "Overfull \\\\hbox (1.9pt too wide) in paragraph at lines 5--5", file: "main.tex", line: 5, count: 2 }
  ] } })); window.__failed(); true`);
  record("a compile that failed with no PDF opens the log view by itself", await page(`!document.getElementById("logsView").hidden`));
  record("the badge says one error, in the error colour",
    await page(`(() => { const b = document.getElementById("logsBadge"); return !b.hidden && b.textContent === "1" && !b.classList.contains("warning"); })()`));
  record("the tabs count each level", (await page(`[...document.querySelectorAll("#logsView .logs-tabs span")].map(s => s.textContent).join()`)) === "3,1,1,1");
  record("the status bar counts them too, in their colours",
    await page(`(() => { const p = document.getElementById("sbProblems"); const e = p.querySelector(".sb-err"), w = p.querySelector(".sb-warn");
      return e.querySelector("b").textContent === "1" && w.querySelector("b").textContent === "1" && e.classList.contains("some") && w.classList.contains("some"); })()`));
  await click("#logsBack");
  await click("#sbProblems");
  record("and its click opens the logs", await page(`!document.getElementById("logsView").hidden`));
  // Opened by hand, the view stays open past a compile that writes a PDF;
  // the failed compile again opens it by itself, as the checks below expect.
  await click("#logsBack");
  await page(`window.__failed(); true`);
  record("the error's card carries its hint and the line to copy",
    await page(`(() => { const c = document.querySelector("#logsList .log-card.error"); return !!c && /booktabs package/.test(c.querySelector(".hint").textContent) && c.querySelector(".hint code").textContent === "\\\\usepackage{booktabs}"; })()`));
  record("a repeat shows its count", await page(`document.querySelector("#logsList .log-card.info .count")?.textContent === "×2"`));
  await contrastIn("the log view", { root: "#pdfpane" });
  record("a card with lines of the log starts closed, a card without has no chevron",
    await page(`(() => { const c = document.querySelector("#logsList .log-card.error"); return c.querySelector(".raw").hidden && c.querySelector(".chev").getAttribute("aria-expanded") === "false" && !document.querySelector("#logsList .log-card.warning .chev"); })()`));
  await page(`document.querySelector("#logsList .log-card.error .chev").click(); true`);
  record("its chevron opens it to the lines TeX wrote",
    await page(`(() => { const r = document.querySelector("#logsList .log-card.error .raw"); return !r.hidden && r.textContent === "./main.tex:3: Undefined control sequence.\\nl.3 \\\\toprule"; })()`));
  await page(`document.querySelector("#logsList .log-card.error .msg").click(); true`);
  record("and its message closes it again", await page(`document.querySelector("#logsList .log-card.error .raw").hidden`));
  await page(`document.querySelector('#logsView [data-level="info"]').click(); true`);
  record("the Info tab lists the boxes alone", await page(`[...document.querySelectorAll("#logsList .log-card")].map(c => c.className).join() === "log-card info"`));
  await page(`document.querySelector('#logsView [data-level="all"]').click(); true`);
  await page(`document.querySelector("#logsList .log-card.error .go").click(); true`);
  record("its jump puts the editor on that line",
    await waitFor("goto", `(() => { const v = window.__smoke.view; return v.state.doc.lineAt(v.state.selection.main.head).number === 3; })()`, 5000));
  // Suggest fix, with Chrome's built-in model stood in for: what it is sent,
  // its answer as a diff, Apply through the editor, and Ctrl+Z.
  record("no Suggest fix before a model is chosen", await page(`!document.querySelector("#logsList .log-card.error .fix-btn")`));
  await page(`(() => {
    const line3 = window.__smoke.view.state.doc.line(3).text;
    window.__fixAsked = [];
    Object.defineProperty(window, "LanguageModel", { configurable: true, value: {
      async availability() { return "available"; },
      async create(o) { return { async prompt(user) { window.__fixAsked.push({ system: o.initialPrompts[0].content, user });
        return JSON.stringify({ explanation: "The command needs a package.", edits: [{ line: 3, old: line3, new: line3 + " % fixed" }] }); }, destroy() {} }; }
    } });
    localStorage.setItem("rrd.fix", JSON.stringify({ provider: "chrome" }));
    localStorage.removeItem("rrd.fix.consent");
    document.getElementById("logsList").replaceChildren();
    document.querySelector('#logsView [data-level="error"]').click();
    return true;
  })()`);
  record("choosing a model offers Suggest fix on an error", await page(`!!document.querySelector("#logsList .log-card.error .fix-btn")`));
  await page(`document.querySelector("#logsList .log-card.error .fix-btn").click(); true`);
  record("the first ask says what will be sent, and to whom",
    await waitFor("consent", `/This sends to Chrome's built-in model.*lines 1-\\d+ of main\\.tex.*nothing leaves it/.test(document.querySelector("#logsList .log-card.error .fix-box")?.textContent || "")`, 8000));
  record("nothing was sent before the answer", await page(`window.__fixAsked.length === 0`));
  record("and that it includes the project's file names, not their contents",
    /the names of the project's \d+ files \(not their contents\)/.test(await page(`document.querySelector("#logsList .log-card.error .fix-box").textContent`)));
  await page(`[...document.querySelectorAll("#logsList .log-card.error .fix-box button")].find(b => b.textContent === "Send").click(); true`);
  record("the model is sent the error and the numbered lines around it",
    await waitFor("asked", `window.__fixAsked.length === 1 && /Error at line 3: Undefined control sequence\\./.test(window.__fixAsked[0].user) && /\\n   3\\| /.test(window.__fixAsked[0].user)`, 8000));
  record("and the project's file names", await page(`/The project's files:\\n[\\s\\S]*main\\.tex/.test(window.__fixAsked[0].user)`));
  record("its answer shows as an explanation and a diff of line 3",
    await waitFor("answer", `(() => { const b = document.querySelector("#logsList .log-card.error .fix-box"); return !!b && /needs a package/.test(b.textContent) && /main\\.tex, line 3/.test(b.querySelector(".fix-diff")?.textContent || ""); })()`, 8000));
  const lineBefore = await page(`window.__smoke.view.state.doc.line(3).text`);
  await page(`[...document.querySelectorAll("#logsList .log-card.error .fix-box button")].find(b => b.textContent === "Apply").click(); true`);
  record("Apply edits the line in the editor",
    await waitFor("applied", `window.__smoke.view.state.doc.line(3).text.endsWith(" % fixed")`, 8000));
  record("and says Ctrl+Z takes it back", /Ctrl\+Z takes it back/.test(await page(`document.querySelector("#logsList .log-card.error .fix-note").textContent`)));
  await click('#edtools [data-cmd="undo"]');
  record("which it does", (await page(`window.__smoke.view.state.doc.line(3).text`)) === lineBefore);
  // Another try, told what was already suggested.
  await page(`[...document.querySelectorAll("#logsList .log-card.error .fix-box button")].find(b => b.textContent === "Suggest a different fix").click(); true`);
  await waitFor("consent again", `[...document.querySelectorAll("#logsList .log-card.error .fix-box button")].some(b => b.textContent === "Send")`, 8000);
  record("a different fix says the earlier suggestion goes with it",
    /with the suggestion already shown/.test(await page(`document.querySelector("#logsList .log-card.error .fix-box").textContent`)));
  await page(`[...document.querySelectorAll("#logsList .log-card.error .fix-box button")].find(b => b.textContent === "Send").click(); true`);
  record("and the model is told it, and asked for another",
    await waitFor("asked again", `window.__fixAsked.length === 2 && /Already suggested, and the user asks for a different fix:\\nSuggestion 1: The command needs a package\\./.test(window.__fixAsked[1].user) && /Propose another fix/.test(window.__fixAsked[1].user)`, 8000));
  record("its answer shows in the card again",
    await waitFor("second answer", `/needs a package/.test(document.querySelector("#logsList .log-card.error .fix-box")?.textContent || "") && !!document.querySelector("#logsList .log-card.error .fix-diff")`, 8000));
  await page(`localStorage.removeItem("rrd.fix"); localStorage.removeItem("rrd.fix.consent"); delete window.LanguageModel; document.querySelector('#logsView [data-level="all"]').click(); true`);

  await page(`document.dispatchEvent(new CustomEvent("rrd-diagnostics", { detail: { fresh: true, pdf: true, job: "main", items: [] } })); true`);
  record("the next compile that writes a PDF shows it again, the badge gone",
    await page(`document.getElementById("logsView").hidden && document.getElementById("logsBadge").hidden`));

  section("the editor's menus, toolbar, layout and panels");
  const doc = () => page(`window.__smoke.view.state.doc.toString()`);
  const before = await doc();
  await page(`(() => { const v = window.__smoke.view; const i = v.state.doc.toString().indexOf("Start here."); v.dispatch({ selection: { anchor: i, head: i + 10 } }); return true; })()`);
  await page(`[...document.querySelectorAll(".menus .menu-btn")].find(b => b.textContent === "Format").click(); true`);
  await page(`document.querySelector('#formatMenu [data-style="textbf"]').click(); true`);
  record("Format > Bold wraps the selection", (await doc()).includes("\\textbf{Start here}"));
  await page(`(() => { const v = window.__smoke.view; const i = v.state.doc.toString().indexOf("\\\\section{Conclusion}"); v.dispatch({ selection: { anchor: i } }); return true; })()`);
  await page(`[...document.querySelectorAll(".menus .menu-btn")].find(b => b.textContent === "Insert").click(); true`);
  await page(`document.querySelector('#insertMenu [data-insert="figure"]').click(); true`);
  record("Insert > Figure adds a figure, its file name selected",
    (await doc()).split("\\begin{figure}").length === 3 &&
    (await page(`(() => { const v = window.__smoke.view, s = v.state.selection.main; return v.state.sliceDoc(s.from, s.to); })()`)) === "image");
  await click('#edtools [data-cmd="undo"]');
  await click('#edtools [data-cmd="undo"]');
  record("the toolbar's Undo takes both back", (await doc()) === before);
  await click('#edtools [data-cmd="find"]');
  record("the toolbar's Find opens the search panel", await page(`!!document.querySelector("#editor .cm-search")`));
  await click('.menu.right .menu-btn');
  await click('.menu.right [data-layout="editor"]');
  await sleep(500);
  record("Editor only hides the PDF", await page(`document.getElementById("pdfpane").getBoundingClientRect().width < 2`));
  await click('.menu.right .menu-btn');
  await click('.menu.right [data-layout="split"]');
  await click('[data-rail="term"]');
  await sleep(400);
  record("the rail's Terminal shows the terminal", await page(`!document.getElementById("panel").classList.contains("collapsed") && document.querySelector("#panel .tab.active").dataset.pane === "term"`));
  // A collapsed file tree takes no room: the rail's button is its toggle here.
  await click('[data-rail="files"]');
  await sleep(300);
  record("the rail's File tree button collapses the tree to nothing, the editor at the rail",
    await page(`(() => { const s = document.getElementById("sidebar"), e = document.getElementById("editorpane"), r = document.querySelector(".rail");
      return s.classList.contains("collapsed") && s.getBoundingClientRect().width < 1 && Math.abs(e.getBoundingClientRect().left - r.getBoundingClientRect().right) < 2; })()`),
    await page(`JSON.stringify({ sidebar: document.getElementById("sidebar").getBoundingClientRect().width, editor: document.getElementById("editorpane").getBoundingClientRect().left, rail: document.querySelector(".rail").getBoundingClientRect().right })`));
  await click('[data-rail="files"]');
  await sleep(300);
  record("and brings it back", await page(`!document.getElementById("sidebar").classList.contains("collapsed") && document.getElementById("sidebar").getBoundingClientRect().width > 100`));
  // The tree and the outline fold as VS Code's sections do.
  const sections = `(() => { const h = (id) => Math.round(document.getElementById(id).getBoundingClientRect().height);
    return { tree: h("filetree"), outline: h("outline"), pane: h("outlinePane"), sidebar: h("sidebar"),
      treeOpen: document.getElementById("treeFold").getAttribute("aria-expanded"), outlineOpen: document.getElementById("outlineFold").getAttribute("aria-expanded") }; })()`;
  const unfolded = await page(sections);
  await click("#outlineFold");
  const outlineFolded = await page(sections);
  record("the outline's chevron folds it to its header, and the tree takes the height",
    outlineFolded.outline === 0 && outlineFolded.pane <= 40 && outlineFolded.tree > unfolded.tree && outlineFolded.outlineOpen === "false",
    JSON.stringify({ unfolded, outlineFolded }));
  await click("#treeFold");
  const bothFolded = await page(sections);
  record("the tree's folds it too: both headers alone", bothFolded.tree === 0 && bothFolded.outline === 0 && bothFolded.treeOpen === "false",
    JSON.stringify(bothFolded));
  await click("#outlineFold");
  const outlineOnly = await page(sections);
  record("the outline open alone takes the sidebar's height", outlineOnly.tree === 0 && outlineOnly.pane > outlineOnly.sidebar - 80,
    JSON.stringify(outlineOnly));
  await click("#treeFold");
  record("both open again as they were", JSON.stringify(await page(sections)) === JSON.stringify(unfolded),
    JSON.stringify({ unfolded, now: await page(sections) }));
  // The grip between them shares the height, kept in this browser; a double click gives it back.
  const grip = await page(`(() => { const r = document.getElementById("outlineGrip").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: grip.x, y: grip.y, button: "left", clickCount: 1 });
  for (let step = 1; step <= 5; step++) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: grip.x, y: grip.y - step * 20, button: "left", buttons: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: grip.x, y: grip.y - 100, button: "left", clickCount: 1 });
  await sleep(200);
  const dragged = await page(sections);
  const kept = await page(`(JSON.parse(localStorage.getItem("editor.sidebarFolds") || "{}") || {}).outlineHeight || 0`);
  record("dragging the grip between them moves the share, and it is kept",
    Math.abs(dragged.pane - (unfolded.pane + 100)) <= 3 && Math.abs(kept - dragged.pane) <= 1, JSON.stringify({ unfolded: unfolded.pane, dragged: dragged.pane, kept }));
  await page(`document.getElementById("outlineGrip").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); true`);
  record("and a double click on it gives the outline its own height back", (await page(sections)).pane === unfolded.pane,
    JSON.stringify({ unfolded: unfolded.pane, now: (await page(sections)).pane }));
  await contrastIn("the sidebar's sections", { root: "#sidebar" });
  record("Install TeX on this machine is not in the File menu while it cannot run",
    await page(`document.getElementById("provision").disabled === (getComputedStyle(document.getElementById("provision")).display === "none")`));
  // The bottom panel, likewise: folded, it takes no room; the rail opens it.
  await click('[data-rail="term"]');
  await sleep(300);
  record("the rail folds the bottom panel away, taking no room",
    await page(`document.getElementById("panel").classList.contains("collapsed") && document.getElementById("panel").getBoundingClientRect().height === 0`));
  await click('[data-rail="console"]');
  await sleep(300);
  record("and opens it at the tab asked for", await page(`!document.getElementById("panel").classList.contains("collapsed") && document.getElementById("panel").getBoundingClientRect().height > 50 && document.querySelector("#panel .tab.active").dataset.pane === "console"`));
  await click('[data-rail="term"]');

  section("the status bar");
  const inBar = (id) => page(`!!document.getElementById(${JSON.stringify(id)})?.closest("#statusbar")`);
  record("the message, sync, save and compile states are in it, not in the top bar or the panes",
    (await inBar("status")) && (await inBar("syncstate")) && (await inBar("savestate")) && (await inBar("compilestate")) && (await inBar("passes")));
  record("it sits along the bottom of the window",
    await page(`(() => { const r = document.getElementById("statusbar").getBoundingClientRect(); return r.height >= 20 && r.height <= 28 && Math.abs(r.bottom - window.innerHeight) < 2; })()`));
  // The URL's branch, not the top bar's line: that one is empty when the
  // branch reads as the title, and the status bar showed nothing then.
  record("the branch is the project's", await page(`document.querySelector("#sbBranch span").textContent === new URLSearchParams(location.search).get("branch") && !document.getElementById("sbBranch").hidden`));
  // And a click opens its project folder on the host's site, in a new tab.
  record("the branch opens its project folder on the host's site, in a new tab",
    await waitFor("branch link", `(() => { const a = document.getElementById("sbBranch"); const b = new URLSearchParams(location.search).get("branch");
      return a.tagName === "A" && a.href.endsWith("/tree/" + b.split("/").map(encodeURIComponent).join("/") + "/project") &&
        a.target === "_blank" && /noopener/.test(a.rel) && /^Open the project's files on /.test(a.title); })()`, 5000),
    await page(`document.getElementById("sbBranch").href + " | " + document.getElementById("sbBranch").title`));
  // Who can read the repository, beside the title: the in-memory host's
  // repository is private. A public one is drawn in the warning colour,
  // shown for a moment here for the contrast audit, both themes.
  record("the top bar says the repository is private, with a lock and why",
    await page(`(() => { const v = document.getElementById("repoVis"); return !v.hidden && v.textContent.trim() === "Private" && /only the people it is shared with/.test(v.title) && v.closest(".title") && v.querySelector("svg rect"); })()`),
    await page(`document.getElementById("repoVis").outerHTML`));
  await page(`document.documentElement.dataset.repoVisibility = "public"`);
  record("a public one says so in the warning colour",
    await waitFor("public pill", `(() => { const v = document.getElementById("repoVis"); return v.textContent.trim() === "Public" && v.classList.contains("public") && /anyone can read/.test(v.title); })()`, 3000));
  await contrastIn("the title, its repository public", { root: ".topbar .title" });
  await page(`document.documentElement.dataset.repoVisibility = "private"`);
  // The PDF search's count takes no room until there is something to count.
  const gap = () => page(`document.getElementById("searchPrev").getBoundingClientRect().left - document.getElementById("pdfSearch").getBoundingClientRect().right`);
  const idle = await gap();
  record("with no search, the arrows sit next to the box (no space held for a count)",
    idle <= 6 && await page(`getComputedStyle(document.getElementById("searchCount")).display === "none"`), `${idle}px`);
  await page(`(() => { const s = document.getElementById("pdfSearch"); s.value = "e"; document.getElementById("searchNext").click(); })()`);
  record("a search's count shows before the box, as wide as it is",
    await waitFor("search count", `(() => { const c = document.getElementById("searchCount"); return c.textContent.length > 0 && Math.abs(c.getBoundingClientRect().width - c.scrollWidth) <= 1 && c.getBoundingClientRect().right <= document.getElementById("pdfSearch").getBoundingClientRect().left; })()`, 10000),
    await page(`document.getElementById("searchCount").textContent`));
  await page(`(() => { const s = document.getElementById("pdfSearch"); s.value = ""; s.dispatchEvent(new Event("input")); })()`);
  record("cleared, it goes, and the gap with it", await waitFor("count cleared", `getComputedStyle(document.getElementById("searchCount")).display === "none"`, 3000) && (await gap()) <= 6);
  // Searched as it is typed, no Enter: two characters, a pause, the matches
  // highlighted. One character searches nothing and takes the highlights away.
  const typeSearch = (value) => page(`(() => { const s = document.getElementById("pdfSearch"); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("input")); })()`);
  await typeSearch("in");
  record("typing in the PDF's search highlights the matches, with no Enter",
    await waitFor("typed search", `/^\\d+ \\/ \\d+$/.test(document.getElementById("searchCount").textContent) && document.querySelectorAll("#pdfpages .pdfhit").length > 0 && document.querySelectorAll("#pdfpages .pdfhit.current").length > 0`, 5000),
    await page(`document.getElementById("searchCount").textContent + " | " + document.querySelectorAll("#pdfpages .pdfhit").length + " boxes"`));
  await typeSearch("i");
  record("one character searches nothing, and the highlights go",
    await waitFor("short search", `document.querySelectorAll("#pdfpages .pdfhit").length === 0 && getComputedStyle(document.getElementById("searchCount")).display === "none"`, 3000));
  await typeSearch("");
  // The Compile button's arrow turns while a compile runs: the button as
  // compileButton(true) leaves it (Stop, not primary), then as it ends.
  const spinning = () => page(`document.getAnimations().some((a) => a.animationName === "compile-spin" && a.playState === "running")`);
  const idleSpin = await spinning();
  await page(`document.getElementById("compile").classList.remove("primary"); true`);
  const runSpin = await spinning();
  await page(`document.getElementById("compile").classList.add("primary"); true`);
  record("the Compile arrow turns while a compile runs, and only then", !idleSpin && runSpin && !(await spinning()),
    JSON.stringify({ idleSpin, runSpin }));
  // The logo shows where it leads under the pointer: a person's hover.
  const logoShows = (which) => page(`getComputedStyle(document.querySelector("#home .${which}")).opacity === "1"`);
  const home = await page(`(() => { const r = document.getElementById("home").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const atRest = (await logoShows("logo")) && !(await logoShows("house"));
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: home.x, y: home.y });
  const hovered = await waitFor("the house", `getComputedStyle(document.querySelector("#home .house")).opacity === "1" && getComputedStyle(document.querySelector("#home .logo")).opacity === "0"`, 3000);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: home.x + 600, y: home.y + 300 });
  const back = await waitFor("the mark", `getComputedStyle(document.querySelector("#home .logo")).opacity === "1"`, 3000);
  record("the logo becomes a house under the pointer, and the mark again after", atRest && hovered && back, JSON.stringify({ atRest, hovered, back }));
  // The open file's row, an action under the pointer: the row's accent ink
  // used to outrank the hover, the icon the colour of its own background.
  const rowAt = await page(`(() => { const r = document.querySelector("#filetree .tree-row:has(.tree-file.on)"); if (!r) return null; r.scrollIntoView({ block: "center" }); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  if (rowAt) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rowAt.x, y: rowAt.y });
  const actAt = await page(`(() => { const a = document.querySelector("#filetree .tree-row:has(.tree-file.on) .acts button"); if (!a || !a.offsetWidth) return null; const b = a.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  if (actAt) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: actAt.x, y: actAt.y });
  await sleep(200);
  record("an action hovered on the open file's row is ink on the surface, not the row's ink",
    !!actAt && await page(`(() => { const a = document.querySelector("#filetree .tree-row:has(.tree-file.on) .acts button:hover"); if (!a) return false; const s = getComputedStyle(a); return s.color !== s.backgroundColor && a.matches(":hover"); })()`),
    await page(`(() => { const a = document.querySelector("#filetree .tree-row:has(.tree-file.on) .acts button"); const s = a && getComputedStyle(a); return s ? s.color + " on " + s.backgroundColor : "no action"; })()`));
  await contrastIn("the open file's row, an action hovered", { root: "#filetree .tree-row:has(.tree-file.on)" });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  // Find and replace, from the toolbar: the page's own 12.5px, not
  // CodeMirror's 70% and 80% of the editor's 13.5px.
  await click('.edtools button[data-cmd="find"]');
  record("Find and replace opens in the page's font size",
    await waitFor("the search panel", `(() => { const p = document.querySelector("#editor .cm-search"); if (!p) return false; const sizes = [...p.querySelectorAll(".cm-textfield, .cm-button, label")].map((e) => getComputedStyle(e).fontSize); return sizes.length >= 6 && sizes.every((s) => s === "12.5px"); })()`, 5000),
    await page(`[...document.querySelectorAll("#editor .cm-search .cm-textfield, #editor .cm-search .cm-button, #editor .cm-search label")].map((e) => e.className || e.tagName).slice(0, 3).join(",") + " " + [...document.querySelectorAll("#editor .cm-search .cm-textfield, #editor .cm-search .cm-button, #editor .cm-search label")].map((e) => getComputedStyle(e).fontSize).join(",")`));
  await contrastIn("Find and replace", { root: "#editor .cm-search" });
  await click('#editor .cm-search button[name=close]');
  record("and closes", await waitFor("the panel closed", `!document.querySelector("#editor .cm-search")`, 3000));

  // Visual mode (app/visual.js): the same source, drawn. A heading's markup
  // is hidden while the cursor is elsewhere and shown when it comes in, an
  // item is its bullet, a citation a chip, a figure its picture (the
  // compile's own PDF, page 1, drawn by tex.js); Code shows the source again,
  // and the text never changed.
  const visualBefore = await page(`window.__smoke.view.state.doc.toString()`);
  const visualText = "\n\\section{Visual heading}\n\\begin{itemize}\n\\item first \\textbf{bold} \\cite{knuth84}\n\\end{itemize}\n" +
    "\\includegraphics[width=3cm]{main.pdf}\n\\includegraphics{no-such-figure}\n";
  await page(`(() => { const v = window.__smoke.view; const end = v.state.doc.length; v.dispatch({ changes: { from: end, insert: ${JSON.stringify(visualText)} } });
    v.dispatch({ selection: { anchor: v.state.doc.length }, scrollIntoView: true }); return true; })()`);
  await click("#modeVisual");
  // The template has a heading and a citation of its own: the inserted ones are the last.
  const headingLine = () => page(`(() => { const h = [...document.querySelectorAll("#editor .cm-line.cm-vis-h2")].pop(); return h ? h.textContent : null; })()`);
  record("Visual draws a section as a heading, its markup hidden",
    await waitFor("the heading", `(() => { const h = [...document.querySelectorAll("#editor .cm-line.cm-vis-h2")].pop(); return !!h && h.textContent === "Visual heading" && parseFloat(getComputedStyle(h).fontSize) > parseFloat(getComputedStyle(document.querySelector("#editor .cm-content")).fontSize); })()`, 5000),
    String(await headingLine()));
  record("an item is its bullet, bold is bold, a citation a chip",
    await page(`(() => { const m = document.querySelector("#editor .cm-vis-marker"); const b = document.querySelector("#editor .cm-vis-bold"); const c = [...document.querySelectorAll("#editor .cm-vis-cite")].pop();
      return !!m && m.textContent === "\u2022" && !!b && b.textContent === "bold" && getComputedStyle(b).fontWeight >= 600 && !!c && c.textContent === "[knuth84]"; })()`),
    await page(`[...document.querySelectorAll("#editor .cm-vis-marker, #editor .cm-vis-bold, #editor .cm-vis-cite")].map((e) => e.className + ":" + e.textContent).join(" | ")`));
  record("a figure shows the compiled PDF's first page, and a missing one says so",
    await waitFor("the figure", `(() => { const img = document.querySelector("#editor .cm-vis-figure img"); const miss = document.querySelector("#editor .cm-vis-figure.missing");
      return !!img && img.complete && img.naturalWidth > 0 && !!miss && /no-such-figure: not in the project/.test(miss.textContent); })()`, 15000),
    await page(`[...document.querySelectorAll("#editor .cm-vis-figure")].map((e) => e.className + ":" + e.textContent).join(" | ")`));
  await contrastIn("the editor in Visual mode", { root: "#editor .cm-content" });
  await page(`(() => { const v = window.__smoke.view; const at = v.state.doc.toString().lastIndexOf("Visual heading"); v.dispatch({ selection: { anchor: at + 3 } }); return true; })()`);
  record("the cursor in the heading shows its markup",
    await waitFor("markup shown", `(() => { const h = [...document.querySelectorAll("#editor .cm-line.cm-vis-h2")].pop(); return !!h && h.textContent === "\\\\section{Visual heading}"; })()`, 3000),
    String(await headingLine()));
  await click("#modeCode");
  record("Code shows the source as typed, and Visual changed none of it",
    await waitFor("code mode", `!document.querySelector("#editor .cm-vis-h, #editor .cm-vis-marker, #editor .cm-vis-chip, #editor .cm-vis-figure")`, 3000) &&
    (await page(`window.__smoke.view.state.doc.toString()`)) === visualBefore + visualText);
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(visualBefore)} } }); return true; })()`);
  await writingToolsSection("with the machine");

  // A phone (390 x 844): one pane at a time, chosen from the bar along the
  // bottom. The narrow layout used to show the editor or the PDF with no
  // way to the file tree, and the File menu alone.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  const panesShown = () => page(`(() => { const shown = (id) => { const e = document.getElementById(id); return getComputedStyle(e).visibility === "visible" && e.getBoundingClientRect().width > 200; }; return [document.querySelector("main").dataset.pane, shown("sidebar"), shown("editorpane"), shown("pdfpane")].join(); })()`);
  record("at phone width the pane bar shows, and the editor alone fills the window",
    (await page(`getComputedStyle(document.getElementById("paneBar")).display === "flex"`)) && (await panesShown()) === "editor,false,true,false",
    await panesShown());
  record("nothing is wider than the window",
    await page(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(".topbar, #paneBar, #statusbar")].every((e) => e.getBoundingClientRect().right <= innerWidth + 1)`));
  await click('#paneBar [data-pane="files"]');
  record("Files shows the tree, its files there to tap",
    (await panesShown()) === "files,true,false,false" && await page(`document.querySelectorAll("#filetree .tree-file").length > 0`), await panesShown());
  const fileAt = await page(`(() => { const f = document.querySelector('#filetree .tree-file[data-path="main.tex"]') || document.querySelector("#filetree .tree-file"); const r = f.getBoundingClientRect(); return { x: r.x + 24, y: r.y + r.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: fileAt.x, y: fileAt.y, button: "left", clickCount: 1 });
  record("a tap on a file opens it in the editor", await waitFor("the editor pane", `document.querySelector("main").dataset.pane === "editor"`, 3000));
  await click('#paneBar [data-pane="pdf"]');
  record("PDF shows the PDF, Compile within reach",
    (await panesShown()) === "pdf,false,false,true" &&
    await page(`(() => { const r = document.getElementById("compile").getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth; })()`),
    await panesShown());
  record("every menu can still be reached, the strip scrolling sideways",
    await page(`(() => { const bs = [...document.querySelectorAll(".menus .menu > .menu-btn")]; return bs.length >= 6 && bs.every((b) => { b.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = b.getBoundingClientRect(); return r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1; }); })()`));
  await contrastIn("the pane bar at phone width", { root: "#paneBar" });
  await click('#paneBar [data-pane="editor"]');
  await send("Emulation.clearDeviceMetricsOverride");
  await sleep(500);
  record("back at full width, the editor and the PDF side by side again",
    await page(`["editorpane", "pdfpane"].every((id) => { const e = document.getElementById(id); return getComputedStyle(e).visibility === "visible" && e.getBoundingClientRect().width > 200; }) && getComputedStyle(document.getElementById("paneBar")).display === "none"`));
  // Format document (src/tex/format.js), by its key on the selected lines:
  // a real Shift+Alt+F, one undo for the formatting, the file as it was after.
  const docBefore = await page(`window.__smoke.view.state.doc.toString()`);
  // The editor takes keys once it has the focus: a person's click in it
  // (a script's focus() does not hold in a headless window).
  // The middle of what the editor shows: the content's own box starts above
  // the window once the file has scrolled.
  const textAt = await page(`(() => { const r = document.querySelector("#editor .cm-scroller").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: textAt.x, y: textAt.y, button: "left", clickCount: 1 });
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: "\\n\\\\begin{itemize}\\n\\\\item formatted   \\n\\\\end{itemize}" } });
    const n = v.state.doc.lines; v.dispatch({ selection: { anchor: v.state.doc.line(n - 2).from, head: v.state.doc.length } }); return true; })()`);
  for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, modifiers: 9, key: "F", code: "KeyF", windowsVirtualKeyCode: 70 });
  const lastLines = () => page(`window.__smoke.view.state.doc.toString().split("\\n").slice(-3)`);
  const formatted = await lastLines();
  const didFormat = JSON.stringify(formatted) === JSON.stringify(["\\begin{itemize}", "  \\item formatted", "\\end{itemize}"]);
  record("Shift+Alt+F formats the selected lines, by their structure",
    didFormat && /Formatted lines/.test(await page(`document.getElementById("status").textContent`)), JSON.stringify(formatted));
  let undone = null;
  if (didFormat) {
    await click('[data-cmd="undo"]');
    undone = await lastLines();
    await click('[data-cmd="undo"]');
  }
  // Whatever happened above, the file goes back as it was: never an undo
  // too many, which would take back an earlier step of this test.
  if ((await page(`window.__smoke.view.state.doc.toString()`)) !== docBefore) {
    await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(docBefore)} } }); return true; })()`);
  }
  record("one undo takes the formatting back, and the file is as it was after the next",
    didFormat && JSON.stringify(undone) === JSON.stringify(["\\begin{itemize}", "\\item formatted   ", "\\end{itemize}"]), JSON.stringify(undone));
  record("the Format menu offers it, with its key", await page(`(() => { const b = document.getElementById("formatDocument"); return !!b && b.closest("#formatMenu") && /Shift\\+Alt\\+F/.test(b.textContent); })()`));
  record("the machine says what it is", await page(`(() => { const m = document.getElementById("sbMachine"); return !m.hidden && m.textContent.trim() === ({ off: "Machine off", starting: "Machine starting", on: "Machine on" })[document.documentElement.dataset.machine]; })()`));
  record("where and how Compile builds", await waitFor("compile setup", `(() => { const t = document.getElementById("sbCompile").textContent; return t.includes(document.getElementById("compiler").selectedOptions[0].textContent.replace(/\\s*\\(.*\\)$/, "")) && t.endsWith(document.getElementById("mainDoc").value); })()`, 3000),
    await page(`document.getElementById("sbCompile").textContent`));
  // The count as the engine ran it, why that many first in the tooltip,
  // then each row: "1 pass" alone read as a setting of one pass.
  record("the last compile's passes, why that many, then each in its tooltip",
    await page(`(() => { const p = document.getElementById("sbPasses"); const [why, rows] = p.title.split("\\n\\n");
      return !p.hidden && /^(\\d+ (pass|passes|TeX runs?)|up to date|no TeX run)$/.test(p.textContent) &&
        /enough|Stopped|runs TeX|Nothing changed|found nothing/.test(why || "") && /pass 1|in the tab|on GitHub|up to date/.test(rows || ""); })()`),
    await page(`document.getElementById("sbPasses").textContent + " | " + document.getElementById("sbPasses").title`));
  await page(`(() => { const v = window.__smoke.view; const l = v.state.doc.line(Math.min(5, v.state.doc.lines)); v.dispatch({ selection: { anchor: l.from + Math.min(2, l.length) } }); v.focus(); document.getElementById("editor").dispatchEvent(new KeyboardEvent("keyup", { bubbles: true })); return true; })()`);
  record("the cursor's line and column", await waitFor("cursor", `/^Ln 5, Col 3$/.test(document.getElementById("sbCursor").textContent)`, 3000),
    await page(`document.getElementById("sbCursor").textContent`));
  await click("#sbCursor");
  record("and its click asks for a line to go to", await waitFor("go to line", `!!document.querySelector("#editor .cm-goto-line")`, 3000));
  await page(`(() => { const p = document.querySelector("#editor .cm-goto-line"); p?.querySelector("input")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true; })()`);
  await page(`document.getElementById("termInput").value = "ls"; document.getElementById("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
  record("the terminal runs a command", await waitFor("ls", `document.getElementById("term").textContent.includes("references.bib")`, 15000));
  const visibleRows = () => page(`[...document.querySelectorAll("#filetree .tree-row")].filter(r => r.offsetParent).map(r => r.querySelector(".tree-file, .tree-head").textContent).join("|")`);
  record("build files stay out of the tree", !/\.(aux|log|bbl|blg)\b/.test(await visibleRows()), await visibleRows());
  await click('[data-view="build"]');
  await sleep(300);
  record("View > Build files shows them", /\.aux/.test(await visibleRows()));
  await click('[data-view="build"]');
  await page(`document.querySelector(".rail .menu-btn").click(); true`);
  record("the settings show BusyTeX's storage", await waitFor("storage", `/BusyTeX/.test(document.getElementById("busytexStore").textContent)`, 5000));
  await page(`document.body.click(); true`);

  await click("#home");
  record("Home syncs and goes back to the projects page", await waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000));
  record("the first sync carried the template's files and the machine", await until(async () => {
    const paths = await branchPaths(articleBranch);
    return !!paths && ["manifest.json", "project/main.tex", "project/references.bib"].every((p) => paths.includes(p));
  }, REAL ? 60000 : 10000));

  section("the lease between tabs and devices");
  await leaseSection(articleBranch);

  section("the GitHub engine (Actions)");
  await githubSection(articleBranch);

  section("a project compiled on GitHub opens without its machine");
  await branchSessionSection(articleBranch);

  section("the opening screen's Open, with no sign-in kept");
  await openButtonSection(articleBranch);

  section("a new project made without the machine");
  await newProjectSection();

  if (BUSYTEX) {
    section("the tab's engine without the machine");
    await tabSessionSection(articleBranch);
  }

  section("a new project from a .zip, titled in another script");
  await go(projectsUrl);
  await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0`, 30000);
  await page(`(async () => {
    const { zip } = await import("/src/tex/zip.js");
    const enc = new TextEncoder();
    const bs = String.fromCharCode(92);
    const bytes = await zip([
      { path: "paper/main.tex", bytes: enc.encode(bs + "documentclass{article}\\n" + bs + "begin{document}\\nZip paper.\\n" + bs + "input{sections/intro}\\n" + bs + "end{document}\\n") },
      { path: "paper/sections/intro.tex", bytes: enc.encode("Intro from a zip.\\n") }
    ]);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "overleaf-export.zip", { type: "application/zip" }));
    const input = document.getElementById("zipInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
    return true;
  })()`);
  await waitFor("dialog", `document.getElementById("askDialog").open`, 10000);
  record("the zip's name is offered as the title", (await page(`document.getElementById("askInput").value`)) === "overleaf-export");
  const zipTitle = `论文 draft ${RUN}`;
  const zipBranch = `draft-${RUN}`;
  await typeInto("#askInput", zipTitle);
  record("a title in another script gets a branch git can take", (await page(`document.getElementById("askPreview").textContent`)) === `Branch: ${zipBranch}`);
  await page(`setTimeout(() => document.getElementById("askGo").click(), 50); true`);
  made.add(zipBranch);
  await waitFor("editor", `location.pathname.endsWith("/editor.html")`, 30000);
  // Waited for: the shell sets it when its module runs, which a slow start
  // (github.com, a busy machine) puts after any fixed pause.
  record("the editor shows the title", await waitFor("the title",
    `document.getElementById("projTitle").textContent === ${JSON.stringify(zipTitle)}`, 15000),
    await page(`document.getElementById("projTitle").textContent`));
  await waitFor("boot", `!document.getElementById("switch").disabled`, 240000);
  await waitFor("tree", `document.querySelectorAll("#filetree .tree-file").length >= 2`, 15000);
  const ztree = await page(`[...document.querySelectorAll("#filetree .tree-file")].map(f => f.dataset.path).sort().join()`);
  record("the zip's files, its wrapping folder taken off", ztree === "main.tex,sections/intro.tex", ztree);
  await click("#home");
  await waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000);
  const shown = await until(async () => {
    await go(projectsUrl);
    await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0`, 30000);
    await narrow();
    return (await rowTitles()).includes(zipTitle);
  }, REAL ? 60000 : 10000);
  record("the list shows the zip project by its title", shown, (await rowTitles()).join(" | "));

  if (BUSYTEX) await busytexSection();

  // Last: it signs this browser out.
  section("signing out");
  await signOutSection();
}

/**
 * Signing out (src/tex/signout.js) took the sign-in alone; the Suggest fix
 * key and this browser's copies of private projects stayed, readable by the
 * next person at the computer. Now they go too, and an edit that never
 * reached its branch is named and asked about first; Cancel keeps it all.
 */
async function signOutSection() {
  await go(projectsUrl);
  await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0`, 30000);
  // A remembered key, and an unsent edit as a crashed editor leaves one.
  await page(`(async () => {
    localStorage.setItem("rrd.fix.key", "sk-smoke-not-a-key");
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open("rrd-journal", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("edits", { keyPath: "key" });
      r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    await new Promise((resolve, reject) => { const tx = db.transaction("edits", "readwrite");
      tx.objectStore("edits").put({ key: "smoke unsent.tex", scope: "http://x/me/papers#smoke-signout", path: "unsent.tex", id: "0", bytes: new Uint8Array([1]), at: Date.now() });
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    db.close();
    return true;
  })()`);
  // Rows in a store, -1 when the database or the store is not there (never made by asking).
  const rows = (name, store) => page(`new Promise((resolve) => { const r = indexedDB.open(${JSON.stringify(name)});
    r.onupgradeneeded = () => r.transaction.abort();
    r.onerror = () => resolve(-1);
    r.onsuccess = () => { const db = r.result;
      if (!db.objectStoreNames.contains(${JSON.stringify(store)})) { db.close(); resolve(-1); return; }
      const q = db.transaction(${JSON.stringify(store)}).objectStore(${JSON.stringify(store)}).count();
      q.onsuccess = () => { db.close(); resolve(q.result); }; q.onerror = () => { db.close(); resolve(-1); }; }; })`);
  const chunksBefore = await rows("rrd-objects", "bytes");
  const signedIn = `!!(localStorage.getItem("rrd.auth") || sessionStorage.getItem("rrd.auth"))`;

  await click("#signOut");
  const asked = await waitFor("the question", `document.getElementById("confirmDialog").open`, 10000);
  const listed = await page(`document.getElementById("confirmList").textContent`);
  record("an unsent edit is named before anything is removed", asked && /me\/papers smoke-signout: unsent\.tex/.test(listed), listed);
  await page(`document.getElementById("confirmDialog").close("cancel"); true`);
  await sleep(500);
  record("Cancel keeps the sign-in, the edit and the key",
    (await page(signedIn)) && (await rows("rrd-journal", "edits")) === 1 && (await page(`localStorage.getItem("rrd.fix.key")`)) === "sk-smoke-not-a-key");

  await click("#signOut");
  await waitFor("the question", `document.getElementById("confirmDialog").open`, 10000);
  await click("#confirmGo");
  const out = await waitFor("the sign-in card", `!document.getElementById("signin").hidden && /^Signed out/.test(document.getElementById("signinMsg").textContent)`, 15000);
  record("signing out shows the sign-in card and says so", out, await page(`document.getElementById("signinMsg").textContent`));
  record("the sign-in is gone from both stores", !(await page(signedIn)));
  record("the Suggest fix key is gone", (await page(`localStorage.getItem("rrd.fix.key") === null && sessionStorage.getItem("rrd.fix.key") === null`)) === true);
  record("the unsent edit is gone", (await rows("rrd-journal", "edits")) === 0);
  const chunksAfter = await rows("rrd-objects", "bytes");
  record("the machines' chunks kept in this browser are gone", chunksBefore > 0 && chunksAfter === 0, `before ${chunksBefore}, after ${chunksAfter}`);
}

/**
 * Who may write a project. A tab closed or crashed while holding the lease
 * cannot be counted on to release it, and the same project opened in another
 * tab could not sync ("is held by tab-x, not by tab-y") until the lease
 * lapsed and the page was reloaded. Now: another device's lease is shown and
 * waited out (or taken over by hand), and this browser's own gone tab is
 * taken over at once.
 */
async function leaseSection(branch) {
  const editorUrl = `${origin}/app/editor.html?host=github&repo=${encodeURIComponent(`${owner}/${repo}`)}&branch=${encodeURIComponent(branch)}`;
  const holderNow = async () => { const l = await new Lease({ host, branch, holder: "smoke-reader" }).read(); return l && l.state === "held" ? l.holder : null; };
  // A real host's reads lag its writes: the device's acquire is asked until it lands.
  const deviceTakes = async (holder, ttlMs) => until(async () => { await new Lease({ host, branch, holder, ttlMs }).acquire(); return true; });
  // Booted: the console's "booted in" line, after the boot's last status line.
  const openEditor = async () => { await go(editorUrl); return waitFor("boot", `!document.getElementById("switch").disabled && /booted in/.test(document.getElementById("log").textContent)`, 240000); };
  const banner = () => page(`(() => { const b = document.getElementById("leasebar"); return b && b.style.display !== "none" ? document.getElementById("leaseText").textContent : ""; })()`);
  const consoleText = () => page(`document.getElementById("log").textContent`);
  const tabName = () => page(`sessionStorage.getItem("machine-holder")`);
  const goHome = async () => { await click("#home"); return waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000); };

  // 1. Another device holds it, and its lease lapses: waited out, then taken.
  // 90 s, not less: the lease must outlast the boot and the three checks
  // after it, and a boot on a busy host took over 25 s, so the tab found
  // the lease lapsed at boot and the notice never showed (two runs of four
  // on 2026-12-04, when it was 25 s). The page waits until the expiry it
  // read, so the take-over is waited for until then, plus its 3 s and slack.
  const DEVICE_TTL_MS = 90000;
  const heldAt = Date.now();
  record("another device takes the lease (90 s)", await deviceTakes("laptop-smoke", DEVICE_TTL_MS));
  record("the project still opens", await openEditor());
  const text = await banner();
  record("above the editor it says another device holds it, naming it", /laptop-smoke/.test(text), text);
  record("the sync line says not syncing", await waitFor("not syncing", `document.getElementById("syncstate").textContent === "not syncing"`, 5000));
  await click("#sync");
  await sleep(300);
  const said = await page(`document.getElementById("status").textContent`);
  record("Sync explains instead of failing", /held by laptop-smoke/.test(said) && !/ERROR/.test(await consoleText()), said);
  const lapsed = await waitFor("take-over at expiry", `document.getElementById("leasebar").style.display === "none"`,
    Math.max(10000, heldAt + DEVICE_TTL_MS - Date.now()) + (REAL ? 90000 : 30000));
  record("when that lease lapses, the tab takes over by itself", lapsed && /now holds/.test(await consoleText()));
  const first = await tabName();
  record("and the lease names this tab", await until(async () => (await holderNow()) === first));
  record("Home lets it go", await goHome());

  // 2. Another device holds it for the full ten minutes: Take over.
  record("another device takes the lease (10 min)", await deviceTakes("desktop-smoke"));
  await openEditor();
  record("the notice names that device", /desktop-smoke/.test(await banner()));
  await click("#leaseTakeOver"); // its confirm() is accepted by the driver
  const took = await waitFor("taken over", `document.getElementById("leasebar").style.display === "none"`, 60000);
  record("Take over makes this tab the writer", took && await until(async () => (await holderNow()) === first));
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: "% written after a take-over\\n" } }); return true; })()`);
  await click("#sync");
  // The sync line is redrawn once a second: read right after the click it
  // still said "synced" from before the edit. The sync's own flag is not.
  await waitFor("the sync to start", `window.__smoke.state.syncing || !document.getElementById("sync").disabled`, 30000);
  const synced = await waitFor("synced", `!window.__smoke.state.syncing && !document.getElementById("sync").disabled &&
    document.getElementById("syncstate").textContent === "synced"`, REAL ? 240000 : 120000);
  const onBranch = await until(async () => {
    const ref = await host.resolveRef(branch);
    const entry = ref && (await host.readTree(ref.tree)).find((e) => e.path === "project/main.tex");
    return !!entry && new TextDecoder().decode(await host.readObject(entry.id)).includes("% written after a take-over");
  }, REAL ? 60000 : 5000);
  const errorLines = (await page(`[...document.querySelectorAll("#log div")].map((d) => d.textContent).filter((t) => /ERROR/.test(t)).join(" | ")`));
  const lastLines = synced && onBranch ? "" : await page(`[...document.querySelectorAll("#log div")].slice(-8).map((d) => d.textContent).join(" | ")`);
  record("and an edit syncs from it", synced && onBranch && !errorLines,
    `synced ${synced}, on the branch ${onBranch}, sync line "${await page(`document.getElementById("syncstate").textContent`)}"` +
    `${errorLines ? `, ${errorLines}` : ""}${lastLines ? `; console: ${lastLines}` : ""}`);

  // 3. This browser's tab crashes holding it; the project is opened in a new tab.
  ws.send(JSON.stringify({ id: ++nextId, method: "Page.crash" })); // no answer comes from a crashed page
  await sleep(2000);
  record("the tab holding it crashed without letting go", (await holderNow()) === first);
  const created = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" })).json();
  await attach(created.webSocketDebuggerUrl);
  await send("Page.enable");
  await send("Runtime.enable");
  // sessionStorage is per tab: the new one signs in again.
  await go(projectsUrl);
  await page(`sessionStorage.setItem("rrd.auth", ${JSON.stringify(JSON.stringify({ kind: "github", token, repo: `${owner}/${repo}`, login: REAL ? owner : "smoke-tester" }))}); true`);
  record("the project opens in a new tab", await openEditor());
  record("which takes over at once: the crashed tab was this browser's and does not answer",
    /has closed; this tab takes it over/.test(await consoleText()) && !(await banner()));
  const second = await tabName();
  record("the lease names the new tab", second !== first && await until(async () => (await holderNow()) === second));
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: "% written in the new tab\\n" } }); return true; })()`);
  await click("#sync");
  record("and Sync works from it, with no error", await waitFor("synced", `document.getElementById("syncstate").textContent === "synced"`, 120000) && !/ERROR/.test(await consoleText()));
  record("Home lets it go", await goHome());
}

/**
 * A compile on GitHub's runner (src/tex/actions.js): the engine is offered
 * for a GitHub host, the workflow is installed after the page asks (the
 * driver accepts), the edit reaches the branch before the build, the build
 * lands on <branch>-pdf and nowhere else, its PDF is shown, and the
 * projects page does not list the -pdf ref. In memory the fake's runner
 * makes a one-page PDF and records what it read; with --real, GitHub
 * compiles (about a minute and a half, and the repository's minutes).
 */
async function githubSection(branch) {
  const editorUrl = `${origin}/app/editor.html?host=github&repo=${encodeURIComponent(`${owner}/${repo}`)}&branch=${encodeURIComponent(branch)}`;
  const consoleText = () => page(`document.getElementById("log").textContent`);
  const booted = `!document.getElementById("switch").disabled && /booted in/.test(document.getElementById("log").textContent)`;
  // The console says what came first: the glance's line, then the boot's.
  const before = async (line) => { const t = await consoleText(); const at = t.indexOf(line); return at >= 0 && at < t.indexOf("booted in"); };
  // What the console said of the glance and the boot, in order, for a check that fails.
  const glanceLines = () => page(`[...document.querySelectorAll("#log div")].map((d) => d.textContent)
    .filter((t) => /from the branch|before the boot|GitHub build|machine was up|nothing of the branch|could not show|booted in|restoring|restored/.test(t)).join(" | ")`);
  await go(editorUrl);
  record("the project opens", await waitFor("boot", booted, 240000));
  console.log(`      | ${await glanceLines()}`);
  record("its files showed from the branch before the machine was up (src/tex/glance.js)",
    await before("project files from the branch"), await glanceLines());
  record("and the editor is editable once it is", (await page(`window.__smoke.view.state.readOnly`)) === false);
  record("the engine menu offers GitHub, the host being GitHub",
    await page(`[...document.getElementById("engineKind").options].some((o) => o.value === "github")`));
  const engines = await page(`[...document.getElementById("engineKind").options].map((o) => o.value).join()`);
  record("in the order GitHub, this tab, the machine", engines === "github,wasm,machine", engines);
  await page(`(() => { const s = document.getElementById("engineKind"); s.value = "github"; s.dispatchEvent(new Event("change")); return true; })()`);
  const compilers = await page(`[...document.getElementById("compiler").options].map((o) => o.value).join()`);
  record("its compilers are pdfLaTeX, XeLaTeX and LuaLaTeX", compilers === "pdflatex,xelatex,lualatex", compilers);
  const mark = `% compiled on GitHub ${RUN}`;
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: ${JSON.stringify(`${mark}\n`)} } }); return true; })()`);
  // A repository with the workflow under its old name (rrd-compile.yml):
  // the page moves it to tex-compile.yml, in one commit.
  const seeded = fake ? fake.seedMain({ "README.md": "papers\n", ".github/workflows/rrd-compile.yml": "name: rrd compile\n# an older copy\n" }) : null;
  const t0 = Date.now();
  await click("#compile"); // the workflow's confirm() is accepted by the driver
  const done = await waitFor("the GitHub build", `/GitHub build: [0-9.]+ s from the dispatch/.test(document.getElementById("log").textContent) && document.getElementById("compile").textContent !== "Stop" && !/GitHub|compiling|stopping/i.test(document.getElementById("compilestate").textContent)`, REAL ? 900000 : 120000);
  const shown = await page(`document.getElementById("compilestate").textContent`);
  const backend = await page(`window.__smoke.state.lastResult && window.__smoke.state.lastResult.backend`);
  record("Recompile on GitHub shows the build's PDF", done && backend === "github" && /page/.test(shown) &&
    (await page(`document.getElementById("pdfpages").childElementCount`)) > 0,
    `${shown}, ${backend}, ${((Date.now() - t0) / 1000).toFixed(1)} s${done ? "" : `; ${(await consoleText()).slice(-300)}`}`);

  const repoInfo = await host.request("GET", host.base(""));
  const file = await host.request("GET", host.base(`/contents/.github/workflows/tex-compile.yml?ref=${repoInfo.default_branch}`)).catch(() => null);
  const ours = readFileSync(join(ROOT, "tools/actions/tex-compile.yml"), "utf8").replace(/\r\n/g, "\n");
  record("the workflow is on the default branch, the app's own copy",
    !!file && Buffer.from(file.content, "base64").toString("utf8").replace(/\r\n/g, "\n") === ours);
  if (fake) {
    const old = await host.request("GET", host.base(`/contents/.github/workflows/rrd-compile.yml?ref=${repoInfo.default_branch}`)).catch(() => null);
    const head = fake.mainHead();
    record("the old rrd-compile.yml was moved to it, in one commit on the default branch",
      !old && !!head && head.parents.length === 1 && head.parents[0] === seeded && /move the GitHub build workflow to tex-compile\.yml/.test(head.message) &&
      /moved \.github\/workflows\/rrd-compile\.yml to \.github\/workflows\/tex-compile\.yml/.test(await consoleText()),
      JSON.stringify({ old: !!old, message: head && head.message, parents: head && head.parents }));
  }

  const pdfHead = await host.resolveRef(`${branch}-pdf`);
  const entries = pdfHead ? new Map((await host.readTree(pdfHead.tree)).map((e) => [e.path, e.id])) : new Map();
  const build = entries.has("build.json") ? JSON.parse(new TextDecoder().decode(await host.readObject(entries.get("build.json")))) : null;
  record("the build is on <branch>-pdf: build.json, the PDF and the log",
    !!build && build.branch === branch && entries.has("main.pdf") && entries.has("main.log"), [...entries.keys()].join(", "));
  let compiled = "";
  if (build) {
    const commit = await host.readCommit(build.commit);
    const source = (await host.readTree(commit.tree)).find((e) => e.path === "project/main.tex");
    compiled = source ? new TextDecoder().decode(await host.readObject(source.id)) : "";
  }
  record("the runner compiled the edit: the project lane put it on the branch first", compiled.includes(mark));
  const projectPaths = await branchPaths(branch);
  record("the project branch holds no build output of it", !!projectPaths && !projectPaths.some((p) => /^project\/main\.(pdf|log)$/.test(p)));
  if (fake) record("one build was dispatched", fake.builds.length === 1, String(fake.builds.length));

  // Compile again with nothing changed: the last build is the answer, read
  // back from <branch>-pdf, and no build runs (lastBuildIfCurrent()).
  const t1 = Date.now();
  await click("#compile");
  const reusedDone = await waitFor("the last build's PDF", `/GitHub build: the last build's PDF read back/.test(document.getElementById("log").textContent) && document.getElementById("compile").textContent !== "Stop" && !/GitHub|compiling|stopping|checking/i.test(document.getElementById("compilestate").textContent)`, REAL ? 120000 : 30000);
  const reusedState = await page(`document.getElementById("compilestate").textContent`);
  record("Compile with nothing changed shows the last build's PDF, building nothing",
    reusedDone && /page/.test(reusedState) && (await page(`document.getElementById("pdfpages").childElementCount`)) > 0 &&
    (!fake || fake.builds.length === 1), `${reusedState}, ${((Date.now() - t1) / 1000).toFixed(1)} s${fake ? `, ${fake.builds.length} builds` : ""}`);

  // The project remembers where it was compiled (src/tex/meta.js), so it opens that way anywhere.
  const kept = await until(async () => (await meta()).projects[branch]?.engine === "github", REAL ? 60000 : 10000);
  record("the projects record keeps its engine, compiler and main document",
    kept && (await meta()).projects[branch].compiler === "pdflatex" && (await meta()).projects[branch].main === "main.tex",
    JSON.stringify((await meta()).projects[branch] || null));
  record("and the page's URL, for a reload", /[?&]engine=github&compiler=pdflatex/.test(await page(`location.search`)),
    await page(`location.search`));
  const runLink = await page(`(() => { const a = document.querySelector('#log a[href^="https://github.com/"]'); return a ? a.href : ""; })()`);
  record("the build's run is a link in the console", /\/actions\/runs\/\d+/.test(runLink), runLink);

  // Opened again with the machine's engine (with GitHub's it opens without
  // the machine, branchSessionSection()): the build's PDF is on screen
  // before the machine is up.
  await page(`localStorage.setItem("tex.engineKind", "machine"); true`);
  await go(editorUrl);
  record("reopened, it boots", await waitFor("boot", booted, 240000));
  console.log(`      | ${await glanceLines()}`);
  record("and showed the last GitHub build's PDF before the machine was up", await before("the last GitHub build's PDF"), await glanceLines());

  // Back to the machine for whatever follows: the choice is kept per browser.
  await page(`(() => { const s = document.getElementById("engineKind"); s.value = "machine"; s.dispatchEvent(new Event("change")); return true; })()`);
  await click("#home");
  await waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000);
  // Home's link has no ?api=, which points the page at the in-memory host.
  await go(projectsUrl);
  await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0`, 30000);
  await narrow();
  const titles = await rowTitles();
  record("the projects page does not list the build's ref", titles.length > 0 && !titles.some((t) => / pdf$/i.test(t)), titles.join(" | "));
  // Changing the menu without compiling keeps the record as it was.
  const link = await page(`[...document.querySelectorAll("#rows a.title")].map((a) => a.href)
    .find((h) => new URL(h).searchParams.get("branch") === ${JSON.stringify(branch)}) || ""`);
  record("and opens the project with its engine and compiler", /[?&]engine=github&compiler=pdflatex/.test(link), link);
  const pill = await page(`(() => { const a = [...document.querySelectorAll("#rows a.title")].find((x) => new URL(x.href).searchParams.get("branch") === ${JSON.stringify(branch)});
    const p = a && a.closest("tr").querySelector(".tag-pill.engine"); return p ? p.textContent : ""; })()`);
  record("and its row says where it compiles", pill === "GitHub", pill);
  // As on another device: this browser's own choice is the machine, the project's GitHub.
  await page(`localStorage.setItem("tex.engineKind", "machine"); true`);
  await go(link);
  const opened = await waitFor("the session", `/opened .* without its machine/.test(document.getElementById("log").textContent)`, REAL ? 120000 : 60000);
  const onGithub = await page(`({ engine: document.getElementById("engineKind").value, compiler: document.getElementById("compiler").value,
    machine: document.documentElement.dataset.machine })`);
  record("opened from it, the project is on GitHub without the machine, though the browser chose the machine",
    opened && onGithub.engine === "github" && onGithub.compiler === "pdflatex" && onGithub.machine === "off", JSON.stringify(onGithub));
}

/**
 * A branch session (app/tex.js openBranchSession()): with GitHub the
 * engine, an existing machine's project opens without booting it, edits
 * reach the branch through the project lane (the machine lane carried),
 * GitHub compiles, and the terminal starts the machine, whose disk then
 * has the session's edits.
 */
async function branchSessionSection(branch) {
  const editorUrl = `${origin}/app/editor.html?host=github&repo=${encodeURIComponent(`${owner}/${repo}`)}&branch=${encodeURIComponent(branch)}`;
  const consoleText = () => page(`document.getElementById("log").textContent`);
  await page(`localStorage.setItem("tex.engineKind", "github"); true`);
  // A session takes no lease: the lease's ref must not move while it runs.
  const leaseBefore = (await host.resolveRef(`${branch}-lease`))?.commit ?? null;
  const t0 = Date.now();
  await go(editorUrl);
  const opened = await waitFor("the session", `/without its machine/.test(document.getElementById("log").textContent)`, 60000);
  record("it opens without booting the machine", opened && !(await page(`window.__smoke.state.booted`)) &&
    !/booted in/.test(await consoleText()), `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  record("the opening screen is gone and the editor editable",
    await page(`document.getElementById("opening").hidden && window.__smoke.view.state.readOnly === false && document.querySelectorAll("#filetree .tree-file").length > 0`));
  await sleep(3000);
  record("and the machine stays off", !(await page(`window.__smoke.state.booted`)) && !/booted in/.test(await consoleText()));
  const machineUi = () => page(`({ machine: document.documentElement.dataset.machine,
    dot: document.getElementById("machineDot").title,
    start: !!document.getElementById("startMachine") && !document.getElementById("startMachine").hidden,
    bootlog: document.getElementById("bootlog").textContent, lint: document.getElementById("lint").title })`);
  const offUi = await machineUi();
  record("the page says the machine is off: the rail's dot, a Start button by the terminal, the boot log, chktex",
    offUi.machine === "off" && /machine is off/.test(offUi.dot) && offUi.start && /has not started/.test(offUi.bootlog) && /Needs the machine/.test(offUi.lint),
    JSON.stringify(offUi));

  // Uploading needs no machine: the files join the session's copy and the branch.
  const uploaded = `appendix-${RUN}.tex`;
  await page(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["An appendix uploaded without the machine."], ${JSON.stringify(uploaded)}, { type: "text/plain" }));
    const input = document.getElementById("uploadFilesInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
    return true;
  })()`);
  record("an upload lands in the tree with the machine off", await waitFor("the upload",
    `[...document.querySelectorAll("#filetree .tree-file")].some((f) => f.dataset.path === ${JSON.stringify(uploaded)})`, 15000) &&
    !(await page(`window.__smoke.state.booted`)) && !(await page(`document.getElementById("uploadFiles").disabled`)),
    (await consoleText()).slice(-200));
  await click("#sync");
  record("and reaches the branch", await until(async () => (await branchPaths(branch) || []).includes(`project/${uploaded}`), REAL ? 60000 : 10000));

  // The file tree's own actions, with the machine off: they were offered
  // only once a machine was up, so where editor.html opens most projects,
  // every one of them was greyed out.
  const treePaths = () => page(`[...document.querySelectorAll("#filetree .tree-file")].map((f) => f.dataset.path)`);
  const press = (title) => page(`(() => { const b = [...document.querySelectorAll("#filetree .tree-row .acts button")].find((x) => x.title === ${JSON.stringify(title)});
    if (!b) return "no such button"; if (b.disabled) return "disabled"; b.click(); return "clicked"; })()`);
  record("the file tree's actions are offered with the machine off",
    await page(`(() => { const b = [...document.querySelectorAll("#filetree .acts button")]; return b.length > 0 && b.every((x) => !x.disabled); })()`));
  await page(`(() => { window.__downloads = []; const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push({ name: this.download, href: this.href }); return; } return click.call(this); }; return true; })()`);
  record("Download hands over the file", await press(`Download ${uploaded}`) === "clicked" &&
    await waitFor("the download", `window.__downloads.length === 1`, 10000) &&
    await page(`fetch(window.__downloads[0].href).then((r) => r.text()).then((t) => window.__downloads[0].name === ${JSON.stringify(uploaded)} && t === "An appendix uploaded without the machine.")`));
  await page(`delete HTMLAnchorElement.prototype.click; true`);
  // The rest on a file of their own: the appendix is opened in a tab below.
  const scratch = `scratch-${RUN}.tex`;
  await page(`(() => { const dt = new DataTransfer(); dt.items.add(new File(["A scratch file."], ${JSON.stringify(scratch)}, { type: "text/plain" }));
    const input = document.getElementById("uploadFilesInput"); input.files = dt.files; input.dispatchEvent(new Event("change")); return true; })()`);
  await until(async () => (await treePaths()).includes(scratch), 15000);
  const folder = `extra-${RUN}`, moved = `${folder}/${scratch}`, made = `${folder}/more-${RUN}.tex`, renamed = `kept-${RUN}`;
  dialogAnswer = moved;
  record("Rename moves a file, into a folder it makes", await press(`Rename ${scratch}`) === "clicked" &&
    await until(async () => { const p = await treePaths(); return p.includes(moved) && !p.includes(scratch); }, 15000), (await treePaths()).join(","));
  dialogAnswer = made;
  record("New file makes one in that folder", await press(`New file in ${folder}/`) === "clicked" &&
    await until(async () => (await treePaths()).includes(made), 15000), (await treePaths()).join(","));
  dialogAnswer = renamed;
  record("Rename moves a folder with its files", await press(`Rename ${folder}/`) === "clicked" &&
    await until(async () => { const p = await treePaths(); return p.includes(`${renamed}/${scratch}`) && p.includes(`${renamed}/more-${RUN}.tex`) && !p.some((x) => x.startsWith(`${folder}/`)); }, 15000),
    (await treePaths()).join(","));
  dialogAnswer = false;
  await press(`Delete ${renamed}/more-${RUN}.tex`);
  await sleep(800);
  record("Delete answered No deletes nothing", (await treePaths()).includes(`${renamed}/more-${RUN}.tex`));
  dialogAnswer = null;
  record("Delete removes a file", await press(`Delete ${renamed}/more-${RUN}.tex`) === "clicked" &&
    await until(async () => !(await treePaths()).includes(`${renamed}/more-${RUN}.tex`), 15000));
  record("and a folder with what is in it", await press(`Delete ${renamed}/ and everything in it`) === "clicked" &&
    await until(async () => !(await treePaths()).some((x) => x.startsWith(`${renamed}/`)), 15000), (await treePaths()).join(","));
  await click("#sync");
  record("and a sync leaves the branch as the tree is", await until(async () => {
    const paths = await branchPaths(branch) || [];
    return paths.includes(`project/${uploaded}`) && !paths.some((p) => p.includes(scratch) || p.includes(`more-${RUN}`));
  }, REAL ? 60000 : 15000), (await branchPaths(branch) || []).filter((p) => p.startsWith("project/")).join(","));

  const mark = `% edited without the machine ${RUN}`;
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: ${JSON.stringify(`${mark}\n`)} } }); return true; })()`);
  await sleep(2500);
  await click("#sync");
  const synced = await waitFor("synced", `document.getElementById("syncstate").textContent === "synced"`, 60000);
  let onBranch = false, carried = false;
  await until(async () => {
    const ref = await host.resolveRef(branch);
    const tree = ref ? await host.readTree(ref.tree) : [];
    const entry = tree.find((e) => e.path === "project/main.tex");
    onBranch = !!entry && new TextDecoder().decode(await host.readObject(entry.id)).includes(mark);
    carried = tree.some((e) => e.path === "manifest.json");
    return onBranch;
  }, REAL ? 60000 : 10000);
  record("an edit reaches the branch through the project lane", synced && onBranch);
  record("and the machine lane is carried, the branch still a machine", carried);

  // Another device saves main.tex and references.bib; this tab then saves
  // main.tex. Its references.bib stands, and main.tex is asked about.
  const projectIndex = async () => {
    const ref = await host.resolveRef(branch);
    return new Map((await host.readTree(ref.tree)).filter((e) => e.path.startsWith("project/")).map((e) => [e.path.slice(8), e.id]));
  };
  const deviceMain = `% the other device's main.tex ${RUN}\n`;
  const deviceBib = `% the other device's references ${RUN}\n`;
  await projectCommit(host, { branch, index: await projectIndex(), message: "project: another device",
    writes: [{ path: "main.tex", bytes: new TextEncoder().encode(deviceMain) }, { path: "references.bib", bytes: new TextEncoder().encode(deviceBib) }] });
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: 0, insert: "% this tab's edit after the other device's\\n" } }); return true; })()`);
  await sleep(2500);
  await click("#sync");
  const asked = await waitFor("the conflict bar", `!!document.querySelector('#conflictbar .conflict[data-path="main.tex"]')`, REAL ? 60000 : 20000);
  const branchText = async (path) => {
    const ref = await host.resolveRef(branch);
    const entry = ref && (await host.readTree(ref.tree)).find((e) => e.path === `project/${path}`);
    return entry ? new TextDecoder().decode(await host.readObject(entry.id)) : null;
  };
  record("a file changed on both sides is asked about, not overwritten", asked && (await branchText("main.tex")) === deviceMain);
  record("the other device's other file is untouched", (await branchText("references.bib")) === deviceBib);
  await click('#conflictbar .conflict[data-path="main.tex"] [data-choice="both"]');
  const both = await until(async () => {
    const mine = await branchText("main-mine.tex");
    return (await branchText("main.tex")) === deviceMain && !!mine && mine.includes("this tab's edit after the other device's");
  }, REAL ? 90000 : 20000);
  if (!both) { await click("#sync"); await sleep(REAL ? 5000 : 1000); }
  record("Keep both: theirs in place, this tab's beside it as main-mine.tex", both || await until(async () =>
    !!(await branchText("main-mine.tex")) && (await branchText("main.tex")) === deviceMain, REAL ? 60000 : 10000));
  record("and the editor shows theirs, the bar gone", await waitFor("theirs in the editor",
    `window.__smoke.view.state.doc.toString() === ${JSON.stringify(deviceMain)} && !document.querySelector("#conflictbar .conflict")`, 15000));
  record("the session made no lease commit", ((await host.resolveRef(`${branch}-lease`))?.commit ?? null) === leaseBefore);

  // Working together: another person's saves arrive by themselves -- a file
  // this tab has not touched, and the open one in place -- and a save of a
  // file they changed too merges when the two changed different lines.
  const enc = (t) => new TextEncoder().encode(t);
  if (fake) fake.actAs("Ana Other");
  const anaBib = `% Ana's references ${RUN}\n`;
  await projectCommit(host, { branch, index: await projectIndex(), message: "project: Ana's references", writes: [{ path: "references.bib", bytes: enc(anaBib) }] });
  await page(`document.dispatchEvent(new CustomEvent("rrd-check-branch")); true`);
  record("another person's save to a file this tab has not touched arrives by itself", await waitFor("their file",
    `(() => { const s = window.__smoke.state.branchSession; const b = s && s.edits.get("references.bib"); return !!b && new TextDecoder().decode(b) === ${JSON.stringify(anaBib)}; })()`, REAL ? 60000 : 15000),
    (await consoleText()).slice(-300));
  if (fake) {
    record("and the status bar says who edited", await waitFor("activity",
      `!document.getElementById("sbActivity").hidden && /Ana Other edited/.test(document.getElementById("sbActivity").textContent)`, 10000),
      await page(`document.getElementById("sbActivity").textContent`));
  }
  const anaLine = `% Ana's line ${RUN}\n`;
  await projectCommit(host, { branch, index: await projectIndex(), message: "project: Ana's line", writes: [{ path: "main.tex", bytes: enc(deviceMain + anaLine) }] });
  await page(`document.dispatchEvent(new CustomEvent("rrd-check-branch")); true`);
  record("to the open file, into the editor in place, owing nothing", await waitFor("their line",
    `window.__smoke.view.state.doc.toString() === ${JSON.stringify(deviceMain + anaLine)}`, REAL ? 60000 : 15000) &&
    await page(`window.__smoke.state.dirty === false && ![...window.__smoke.state.project.dirty].includes("main.tex")`),
    await page(`window.__smoke.view.state.doc.toString()`));
  const anaLine2 = `% Ana's line, rewritten ${RUN}\n`;
  await projectCommit(host, { branch, index: await projectIndex(), message: "project: Ana again", writes: [{ path: "main.tex", bytes: enc(deviceMain + anaLine2) }] });
  if (fake) fake.actAs(null);
  const tabLine = `% this tab's line ${RUN}\n`;
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: ${JSON.stringify(tabLine)} } }); return true; })()`);
  await sleep(2500);
  await click("#sync");
  const mergedText = deviceMain + anaLine2 + tabLine;
  record("a save of a file they changed too, on other lines, merges both: no question", await until(async () =>
    (await branchText("main.tex")) === mergedText, REAL ? 60000 : 15000) && !(await page(`!!document.querySelector("#conflictbar .conflict")`)),
    JSON.stringify(await branchText("main.tex")));
  record("and the editor shows the merge", await waitFor("the merge", `window.__smoke.view.state.doc.toString() === ${JSON.stringify(mergedText)}`, 15000),
    await page(`window.__smoke.view.state.doc.toString()`));

  // Review: a comment on selected text, and another person's suggestion
  // accepted -- the record on the project's -review ref, never its branch.
  const quote = "the other device's main.tex";
  await page(`(() => { const v = window.__smoke.view; const at = v.state.doc.toString().indexOf(${JSON.stringify(quote)});
    v.dispatch({ selection: { anchor: at, head: at + ${quote.length} } }); return true; })()`);
  await click("#addComment");
  record("Comment opens Review with the selection quoted", await waitFor("the composer",
    `!document.getElementById("reviewView").hidden && document.getElementById("reviewCompose").textContent.includes(${JSON.stringify(quote)})`, 10000));
  await page(`(() => { document.querySelector('#reviewCompose textarea[aria-label="Comment"]').value = "Is this line needed?"; return true; })()`);
  await page(`[...document.querySelectorAll("#reviewCompose button")].find((b) => b.textContent === "Comment").click(); true`);
  record("the comment is kept on the project's -review ref, not on its branch", await until(async () =>
    (await readReview(host, branch)).review.threads.some((t) => t.messages[0] && t.messages[0].text === "Is this line needed?"), REAL ? 60000 : 15000) &&
    !(await branchPaths(branch) || []).some((p) => /review/.test(p)));
  record("its text is highlighted in the editor, and its card listed", await waitFor("the highlight",
    `!!document.querySelector("#editor .review-mark") && document.querySelectorAll("#reviewList .rv-card").length === 1 && document.getElementById("reviewBadge").textContent === "1"`, 10000));
  // Half a reply when the list is drawn again (someone else wrote, below):
  // it went with the card it was typed in.
  const draft = "Half a reply, still being typed";
  const replyBox = `[...document.querySelectorAll("#reviewList .rv-card")].find((c) => !c.classList.contains("suggest"))?.querySelector('textarea[aria-label="Reply"]')`;
  await page(`(() => { const a = ${replyBox}; a.focus(); a.value = ${JSON.stringify(draft)}; a.dispatchEvent(new Event("input")); a.setSelectionRange(4, 4); return true; })()`);
  const reviewed = await branchText("main.tex");
  const target = "Ana's line, rewritten";
  const spot = reviewed.indexOf(target);
  if (fake) fake.actAs("Ana Other");
  await updateReview(host, branch, (r) => addThread(r, { id: `suggestion-${RUN}`, kind: "suggestion", file: "main.tex",
    anchor: anchorAt(reviewed, spot, spot + target.length), replacement: "Ana's line, improved", text: "Clearer.", author: "ana-other",
    when: new Date().toISOString() }), { message: "suggest a change in main.tex" });
  if (fake) fake.actAs(null);
  await page(`document.dispatchEvent(new CustomEvent("rrd-check-branch")); true`);
  record("another person's suggestion arrives, its change shown", await waitFor("the suggestion",
    `[...document.querySelectorAll("#reviewList .rv-card.suggest")].some((c) => c.querySelector("del")?.textContent === ${JSON.stringify(target)} && c.querySelector("ins")?.textContent === "Ana's line, improved")`, REAL ? 60000 : 15000),
    await page(`document.getElementById("reviewList").textContent.slice(0, 300)`));
  if (fake) {
    // A round where nothing moved: the listing asked with its ETag, a 304
    // that GitHub's rate limit does not count, taken by Chrome's fetch as an
    // answer (the request is no-store) and not as a failed check.
    const before = fake.notModified();
    const quiet = await until(async () => {
      await page(`document.dispatchEvent(new CustomEvent("rrd-check-branch")); true`);
      await sleep(400);
      return fake.notModified() > before;
    }, 10000);
    record("a check with nothing moved is one 304, and no warning", quiet &&
      !/could not be checked for others' changes/.test(await consoleText()), `${fake.notModified() - before} 304s`);
  }
  record("a reply being typed survives the list drawn again, its cursor where it was",
    await page(`(() => { const a = ${replyBox}; return !!a && a.value === ${JSON.stringify(draft)} && document.activeElement === a && a.selectionStart === 4; })()`),
    await page(`(() => { const a = ${replyBox}; return a ? JSON.stringify({ value: a.value, focused: document.activeElement === a, at: a.selectionStart }) : "no reply box"; })()`));
  await contrastIn("Review, a comment and a suggestion listed", { root: "#reviewView" });
  // Unsent text is work "Leave site?" counts: cleared, so the steps after leave freely.
  await page(`(() => { const a = ${replyBox}; a.value = ""; a.dispatchEvent(new Event("input")); a.blur(); return true; })()`);
  await shot("review");
  await page(`[...document.querySelector("#reviewList .rv-card.suggest").querySelectorAll("button")].find((b) => b.textContent === "Accept").click(); true`);
  const accepted = mergedText.replace(target, "Ana's line, improved");
  record("Accept makes the change in the editor", await waitFor("the change", `window.__smoke.view.state.doc.toString() === ${JSON.stringify(accepted)}`, 15000),
    await page(`window.__smoke.view.state.doc.toString()`));
  await sleep(2500);
  await click("#sync");
  record("as an ordinary edit, which reaches the branch", await until(async () => (await branchText("main.tex")) === accepted, REAL ? 60000 : 15000));
  record("and the suggestion is resolved, accepted", await until(async () =>
    ((await readReview(host, branch)).review.threads.find((t) => t.id === `suggestion-${RUN}`) || {}).resolved?.outcome === "accepted", REAL ? 60000 : 15000));
  await page(`[...document.querySelector("#reviewList .rv-card").querySelectorAll("button")].find((b) => b.textContent === "Resolve").click(); true`);
  record("Resolve moves the comment to Resolved", await waitFor("resolved",
    `!document.querySelector("#reviewList .rv-card") && document.querySelector('.review-tabs [data-show="resolved"] span').textContent === "2" && document.getElementById("reviewBadge").hidden`, REAL ? 25000 : 15000));
  await click("#reviewBack");

  // Theirs is one comment line: a document again, for the build and for the
  // tabs below, where only a document of its own takes the main document.
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length,
    insert: "\\\\documentclass{article}\\n\\\\begin{document}Main.\\\\end{document}\\n" } }); return true; })()`);
  await sleep(2500);
  await click("#compile");
  const built = await waitFor("the GitHub build", `/GitHub build: [0-9.]+ s from the dispatch/.test(document.getElementById("log").textContent) && document.getElementById("compile").textContent !== "Stop"`, REAL ? 900000 : 120000);
  record("GitHub compiles it, the machine still off", built && !(await page(`window.__smoke.state.booted`)) &&
    (await page(`document.getElementById("pdfpages").childElementCount`)) > 0, await page(`document.getElementById("compilestate").textContent`));

  // File tabs (editor-shell.js), and the main document following a tab
  // that is a document of its own, the PDF pane with it.
  const second = `second-${RUN}.tex`;
  await page(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["\\\\documentclass{article}\\n\\\\begin{document}A second document.\\\\end{document}\\n"], ${JSON.stringify(second)}, { type: "text/plain" }));
    const input = document.getElementById("uploadFilesInput");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
    return true;
  })()`);
  await waitFor("the second document", `[...document.querySelectorAll("#filetree .tree-file")].some((f) => f.dataset.path === ${JSON.stringify(second)})`, 15000);
  const tabsNow = () => page(`[...document.querySelectorAll("#fileTabs .filetab")].map((t) =>
    (t.classList.contains("on") ? "*" : "") + t.dataset.path + (t.classList.contains("main") ? " (main)" : "")).join(", ")`);
  const mainNow = () => page(`document.getElementById("mainDoc").value`);
  await page(`document.dispatchEvent(new CustomEvent("rrd-open", { detail: { path: ${JSON.stringify(uploaded)} } })); true`);
  await waitFor("the appendix", `window.__smoke.view.state.doc.toString().startsWith("An appendix")`, 15000);
  const twoTabs = await tabsNow();
  record("a second file opens in a tab of its own beside main.tex",
    twoTabs.includes("main.tex (main)") && twoTabs.includes(`*${uploaded}`), twoTabs);
  record("a file with no \\documentclass leaves the main document as it was", (await mainNow()) === "main.tex", await mainNow());
  await click(`#filetree .tree-file[data-path="${second}"]`);
  const followed = await waitFor("the main document to follow", `document.getElementById("mainDoc").value === ${JSON.stringify(second)}`, 15000);
  record("a document of its own becomes the main document, its tab marked",
    followed && (await tabsNow()).includes(`*${second} (main)`), await tabsNow());
  record("and the PDF pane follows: no PDF of it yet", await waitFor("the notice",
    `/No PDF of second-/.test(document.getElementById("pdfnotice").textContent) && document.getElementById("downloadPdf").disabled`, 10000),
    await page(`document.getElementById("pdfnotice").textContent`));
  await click(`#fileTabs .filetab[data-path="main.tex"] .name`);
  const back = await waitFor("main.tex again", `document.getElementById("mainDoc").value === "main.tex"`, 15000);
  record("main.tex's tab makes it the main document again, with its last compile's PDF",
    back && await waitFor("its PDF", `/last compile of main\\.tex/.test(document.getElementById("pdfnotice").textContent) &&
      document.getElementById("pdfpages").childElementCount > 0 && !document.getElementById("downloadPdf").disabled`, 10000),
    await page(`document.getElementById("pdfnotice").textContent`));
  await click(`#fileTabs .filetab[data-path="${uploaded}"] .close`);
  const left = await tabsNow();
  record("a tab closes, the others stay", !left.includes(uploaded) && left.includes("*main.tex") && left.includes(second), left);
  record("and the open tabs are kept for the project, in order",
    (await page(`localStorage.getItem("editor.tabs:" + ${JSON.stringify(`${owner}/${repo}`)} + ":" + ${JSON.stringify(branch)})`)) ===
      JSON.stringify(["main.tex", second]));
  await page(`(() => { const f = document.getElementById("mainFollows"); f.checked = false; f.dispatchEvent(new Event("change")); return true; })()`);
  await click(`#fileTabs .filetab[data-path="${second}"] .name`);
  await waitFor("the second tab", `window.__smoke.view.state.doc.toString().includes("A second document")`, 15000);
  await sleep(500);
  record("unticked, the main document stays put", (await mainNow()) === "main.tex", await mainNow());
  await page(`(() => { const f = document.getElementById("mainFollows"); f.checked = true; f.dispatchEvent(new Event("change")); return true; })()`);
  await click(`#fileTabs .filetab[data-path="main.tex"] .name`);
  await waitFor("main.tex", `document.getElementById("mainDoc").value === "main.tex" && window.__smoke.view.state.doc.toString().includes("the other device")`, 15000);

  // The terminal needs the machine: it starts, and its disk has what the
  // session settled on -- the other device's main.tex, and this tab's
  // version, with its edit, beside it as main-mine.tex (Keep both above).
  await page(`document.getElementById("termInput").value = ${JSON.stringify(`grep -q "${mark}" main-mine.tex && grep -q "the other device" main.tex && echo "on-disk-$((40+2))"`)}; document.getElementById("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
  const up = await waitFor("the machine", `window.__smoke.state.booted && /booted in/.test(document.getElementById("log").textContent)`, 240000);
  record("the terminal starts the machine", up);
  // The session's lease passed to the machine's boot, not lost to it (measured on github.com).
  const onUi = await machineUi();
  record("then that it runs: the dot, no Start button, the boot log is the boot's",
    onUi.machine === "on" && /running/.test(onUi.dot) && !onUi.start && !/has not started/.test(onUi.bootlog), JSON.stringify(onUi).slice(0, 300));
  record("and this tab still holds the lease", await waitFor("the lease", `window.__smoke.state.syncable === true && !window.__smoke.state.leaseWait`, 30000));
  // The console shows the command as typed; only its output says 42.
  record("whose disk has the session's edit", await waitFor("grep", `document.getElementById("term").textContent.includes("on-disk-42")`, 60000),
    (await page(`document.getElementById("term").textContent`)).slice(-200));
  record("and the editor is the machine's, editable", (await page(`window.__smoke.view.state.readOnly`)) === false &&
    !/ERROR/.test(await consoleText()), (await consoleText()).match(/ERROR[^\n]*/)?.[0] || "");

  // The terminal's Shell (src/ui/shell.js): a login shell on the machine's
  // second serial port, typed into key by key, as a person does. A machine
  // restored from a state saved without the port has the Console only.
  if (await page(`!document.getElementById("termModeShell").disabled`)) {
    // In view, so the grid takes the pane's size.
    await page(`(() => { const p = document.getElementById("panel"); if (p.classList.contains("collapsed") ||
      document.querySelector("#panel .tab.active").dataset.pane !== "term") document.querySelector('[data-rail="term"]').click(); return true; })()`);
    await click("#termModeShell");
    const grid = `document.getElementById("shellView").querySelector(".sh-grid").innerText`;
    const opened = await waitFor("the shell's prompt", `(() => { const v = document.getElementById("shellView");
      return !!v && v.querySelector(".sh-note").hidden && /\\/project/.test(${grid}); })()`, 60000);
    record("the Shell opens a shell at /project on the machine's second port", opened,
      (await page(`(document.getElementById("shellView")?.textContent || "none").slice(-200)`)));
    const key = (k, mods = {}) => page(`document.getElementById("shellView").dispatchEvent(new KeyboardEvent("keydown",
      { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true, ...${JSON.stringify(mods)} })); true`);
    const type = async (text) => { for (const ch of text) await key(ch); await key("Enter"); };
    await type("echo shell-$((6*7)) > shell-made.txt; cat shell-made.txt");
    record("what is typed runs, and its output is drawn", await waitFor("shell-42", `${grid}.includes("shell-42")`, 30000),
      (await page(grid)).slice(-200));
    record("and a file it made reaches the tree", await waitFor("shell-made.txt in the tree",
      `!!document.querySelector('.tree-file[data-path="shell-made.txt"]')`, 30000));
    await type("sleep 30");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await key("c", { ctrlKey: true });
    await type("echo interrupted-$?");
    record("Ctrl+C interrupts the foreground program", await waitFor("interrupted-130", `${grid}.includes("interrupted-130")`, 20000),
      (await page(grid)).slice(-200));
    // The line editor's word keys (busybox's): Ctrl+Left to the start of
    // "three", Ctrl+Backspace takes "two " before it.
    const typeOnly = async (text) => { for (const ch of text) await key(ch); };
    await typeOnly("echo one two three");
    await key("ArrowLeft", { ctrlKey: true });
    await key("Backspace", { ctrlKey: true });
    await key("Enter");
    record("Ctrl+Left jumps a word and Ctrl+Backspace deletes the one before it",
      await waitFor("one three", `/^one three\\s*$/m.test(${grid})`, 20000), (await page(grid)).slice(-200));
    // Home, Ctrl+Right past "echo", Ctrl+Delete takes " four".
    await typeOnly("echo four five six");
    await key("Home");
    await key("ArrowRight", { ctrlKey: true });
    await key("Delete", { ctrlKey: true });
    await key("Enter");
    record("Ctrl+Right jumps a word and Ctrl+Delete deletes the one after it",
      await waitFor("five six", `/^five six\\s*$/m.test(${grid})`, 20000), (await page(grid)).slice(-200));
    // Ctrl+S was XOFF: the shell's output stopped until a Ctrl+Q.
    await key("s", { ctrlKey: true });
    await type("echo after-ctrl-$((2*4))");
    record("Ctrl+S does not freeze the Shell's output",
      await waitFor("after-ctrl-8", `${grid}.includes("after-ctrl-8")`, 15000), (await page(grid)).slice(-200));
    await type("seq 1 80");
    await waitFor("seq's end", `/^80\\s*$/m.test(${grid})`, 15000);
    const bottom = await page(`document.getElementById("shellView").scrollTop`);
    await key("PageUp", { shiftKey: true });
    const up = await page(`document.getElementById("shellView").scrollTop`);
    record("Shift+PageUp scrolls back through the Shell's history", up < bottom, JSON.stringify({ bottom, up }));
    await key("PageDown", { shiftKey: true });
    await key("PageDown", { shiftKey: true });
    await key("PageDown", { shiftKey: true });
    record("and Shift+PageDown back down to the prompt",
      await page(`(() => { const v = document.getElementById("shellView"); return v.scrollTop >= ${bottom} - 1; })()`));

    // An install syncs the machine at once, counting its upload in the status
    // bar, and leaving asks until it lands. Alpine's mirror is out of reach
    // here, so the disk changes by hand and the Shell sends what the Shell's
    // apk sends after an install that worked (src/guest/apk.sh).
    await page(`(() => {
      const el = document.getElementById("syncstate");
      window.__syncTexts = [];
      new MutationObserver(() => window.__syncTexts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
      return true;
    })()`);
    const leaveAsks = () => page(`(() => { const e = new Event("beforeunload", { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; })()`);
    const installsBefore = await page(`window.__smoke.state.installs`);
    // 12 MB, past PARTS_FROM_BYTES: on the in-memory GitHub the sync goes
    // as a chain of GraphQL commits (src/host/github.js), as an install's does.
    const chainBefore = fake ? fake.log.filter((r) => r.route === "/graphql").length : 0;
    const blobsBefore = fake ? fake.log.filter((r) => r.method === "POST" && r.route.endsWith("/git/blobs")).length : 0;
    await type("dd if=/dev/urandom of=/var/tmp/smoke-install bs=256k count=48 2>/dev/null; sync; printf '\\033]7701;installed\\007'; echo done-installing");
    const heard = await waitFor("the install's sync", `/an install in the Shell changed the machine's disk/.test(document.getElementById("log").textContent)`, 20000);
    record("the Shell's install signal starts a machine sync at once", heard &&
      await page(`window.__smoke.state.installs`) === installsBefore + 1, await page(`window.__smoke.state.installs`));
    record("leaving asks while the install is not on the branch", await leaveAsks());
    record("the signal draws nothing in the Shell",
      await waitFor("done-installing", `/^done-installing\\s*$/m.test(${grid}) && !/7701;/.test(${grid}.replace(/printf .*/, ""))`, 15000),
      (await page(grid)).slice(-200));
    const landed = await waitFor("the install synced",
      `window.__smoke.state.installsSynced === window.__smoke.state.installs && !window.__smoke.state.syncing`, 120000);
    const texts = await page(`window.__syncTexts`);
    const counted = texts.filter((t) => /^uploading the install: \d+ of \d+$/.test(t));
    record("the status bar counted the upload up to the whole of it",
      landed && counted.length >= 2 && (() => { const [, d, n] = /(\d+) of (\d+)/.exec(counted.at(-1)); return d === n && Number(n) >= 8; })(),
      JSON.stringify(texts.slice(-6)));
    if (fake) {
      const graphql = fake.log.filter((r) => r.route === "/graphql").length - chainBefore;
      const blobs = fake.log.filter((r) => r.method === "POST" && r.route.endsWith("/git/blobs")).length - blobsBefore;
      record("the install's sync went up as GraphQL commits of several chunks, not a blob a chunk",
        landed && graphql >= 3 && blobs < 8, JSON.stringify({ graphql, blobs }));
    }
    record("once it landed the status bar and the leave question let it go",
      !/install/.test(await page(`document.getElementById("syncstate").textContent`)) && !(await leaveAsks()),
      await page(`document.getElementById("syncstate").textContent`));
    await type("echo after-$((3*5))-install");
    record("and the Shell, held still while the sync read the disk, carries on",
      await waitFor("after-15-install", `${grid}.includes("after-15-install")`, 15000), (await page(grid)).slice(-200));
    // The sync takes the chroot's /proc and /dev down while the Shell's
    // programs are stopped; they must be back before the programs wake (an
    // apk woken without them failed its writes). A loop that looks for them
    // every 20 ms runs across a sync, which the file it wrote makes owed.
    await type("clear; dd if=/dev/urandom of=/root/smoke-mounts bs=64k count=2 2>/dev/null; sync; " +
      "while :; do [ -e /proc/self/stat ] && [ -c /dev/null ] || echo \"mounts-gone-$((2+3))\"; sleep 0.02; done");
    await sleep(1500);
    // The 128 KB written owe the machine, so this sync makes a commit, and the
    // machine's head says it landed: "synced" alone was still the label from
    // before the click, and on github.com the steps below ran while the
    // upload was going out.
    const headBefore = await page(`window.__smoke.state.machine.head`);
    await click("#sync");
    const syncLanded = await waitFor("the sync to land", `window.__smoke.state.machine.head !== ${JSON.stringify(headBefore)} &&
      !window.__smoke.state.syncing && document.getElementById("syncstate").textContent === "synced"`, 120000);
    await sleep(1500);
    // Pressed until it answers, as a person would: one that lands as a sleep
    // ends has no program in the foreground to take it (busybox's ash has not
    // taken the terminal back yet), and the loop ran on, holding every check
    // after it (seen once, on a busy computer; the next Ctrl+C ended it).
    for (let i = 0; i < 5; i++) {
      await key("c", { ctrlKey: true });
      if (await waitFor("the loop's end", `/machine:\\/project# *$/m.test(${grid})`, 3000)) break;
    }
    const across = `(document.getElementById("shellView").querySelector(".sh-back").innerText + "\\n" + ${grid})`;
    record("a program running across a sync finds /proc and /dev the whole time",
      syncLanded && await waitFor("the prompt after the loop", `/machine:\\/project# *$/m.test(${grid})`, 10000) &&
      !(await page(`${across}.includes("mounts-gone-5")`)), (await page(across)).slice(-300));
    await type("clear; rm -f /root/smoke-mounts");

    // What a command writes outside the project (pip, tlmgr, a file in the
    // home folder) was owed to no one: the status bar said synced, hiding the
    // tab synced nothing, and closing it lost the files. A command that only
    // reads (its history line aside) owes nothing to ask about.
    await type("ls / >/dev/null; echo read-only-done");
    await waitFor("read-only-done", `/^read-only-done\\s*$/m.test(${grid})`, 15000);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    record("a command that only reads leaves nothing to ask about",
      !/disk not synced/.test(await page(`document.getElementById("syncstate").textContent`)) && !(await leaveAsks()),
      await page(`document.getElementById("syncstate").textContent`));
    const changesBefore = await page(`window.__smoke.state.terminalChanges`);
    await type("dd if=/dev/urandom of=/root/smoke-note bs=64k count=8 2>/dev/null; echo wrote-home");
    await waitFor("wrote-home", `/^wrote-home\\s*$/m.test(${grid})`, 15000);
    const owed = await waitFor("the disk owed",
      `/disk not synced/.test(document.getElementById("syncstate").textContent)`, 15000);
    record("a command's write outside the project is owed and said in the status bar", owed &&
      await page(`window.__smoke.state.terminalChanges`) > changesBefore,
      await page(`document.getElementById("syncstate").textContent`));
    record("and leaving asks until it is on the branch", await leaveAsks());
    await page(`document.getElementById("sync").click(), true`);
    const carried = await waitFor("the home folder synced",
      `window.__smoke.state.terminalChangesSynced === window.__smoke.state.terminalChanges && !window.__smoke.state.syncing`, 120000);
    record("a sync carries it, and the status bar and the leave question let it go",
      carried && !/not synced/.test(await page(`document.getElementById("syncstate").textContent`)) && !(await leaveAsks()),
      await page(`document.getElementById("syncstate").textContent`));
    // A sync stopped the Shell's whole session while it read the disk, the
    // shell at its prompt included: nothing typed was echoed until the
    // capture ended. At an idle prompt only the Enter waits now
    // (src/guest/shellhold.js): what is typed while the sync holds the disk
    // is drawn then, and the command runs once the hold is over.
    await type("clear; dd if=/dev/urandom of=/root/smoke-hold bs=64k count=2 2>/dev/null; echo hold-ready");
    await waitFor("hold-ready", `/^hold-ready\\s*$/m.test(${grid})`, 15000);
    await sleep(2000);
    await page(`(() => {
      const v = document.getElementById("shellView"), g = v.querySelector(".sh-grid");
      window.__holdSeen = [];
      new MutationObserver(() => {
        const t = g.innerText;
        window.__holdSeen.push({ hold: window.__smoke.state.shellHold || null,
          echoed: t.includes("echo typed-in-sync"), ran: /^typed-in-sync-7\\s*$/m.test(t) });
      }).observe(g, { childList: true, subtree: true, characterData: true });
      window.__typedInHold = new Promise((resolve) => {
        const t = setInterval(() => {
          if (window.__smoke.state.shellHold !== "keys") return;
          clearInterval(t);
          for (const k of "echo typed-in-sync-$((3+4))") v.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
          v.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          resolve(true);
        }, 2);
        setTimeout(() => { clearInterval(t); resolve(false); }, 60000);
      });
      return true;
    })()`);
    await click("#sync");
    const typedInHold = await page(`window.__typedInHold`);
    const ranAfter = await waitFor("typed-in-sync-7", `/^typed-in-sync-7\\s*$/m.test(${grid})`, 120000);
    await waitFor("the hold's sync", `!window.__smoke.state.syncing`, 120000);
    const seen = await page(`window.__holdSeen`);
    const firstEcho = seen.find((s) => s.echoed), firstRun = seen.find((s) => s.ran);
    record("a sync leaves a Shell at its prompt taking keys: what is typed is drawn while the disk is held",
      typedInHold && firstEcho && firstEcho.hold === "keys", JSON.stringify(seen.slice(0, 8)));
    record("and the command typed then runs once the hold is over", ranAfter && firstRun && firstRun.hold === null,
      JSON.stringify(firstRun));
    await type("clear; rm -f /root/smoke-hold");

    // The File menu's commands (runInShell()) went to the port directly, past
    // the hold: one chosen while a sync held an idle Shell ran at once, with
    // /proc and /dev down. They wait for the hold's end as typed keys do.
    await type("clear; dd if=/dev/urandom of=/root/smoke-hold bs=64k count=2 2>/dev/null; echo hold-ready");
    await waitFor("hold-ready", `/^hold-ready\\s*$/m.test(${grid})`, 15000);
    await sleep(2000);
    await page(`(() => {
      const g = document.querySelector("#shellView .sh-grid");
      window.__menuSeen = [];
      new MutationObserver(() => {
        window.__menuSeen.push({ hold: window.__smoke.state.shellHold || null,
          ran: /^menu-in-sync-5\\s*$/m.test(g.innerText) });
      }).observe(g, { childList: true, subtree: true, characterData: true });
      window.__menuInHold = new Promise((resolve) => {
        const t = setInterval(() => {
          if (window.__smoke.state.shellHold !== "keys") return;
          clearInterval(t);
          document.dispatchEvent(new CustomEvent("rrd-shell-run", { detail: { command: "echo menu-in-sync-$((2+3))" } }));
          resolve(true);
        }, 2);
        setTimeout(() => { clearInterval(t); resolve(false); }, 60000);
      });
      return true;
    })()`);
    await click("#sync");
    const menuInHold = await page(`window.__menuInHold`);
    const menuRan = await waitFor("menu-in-sync-5", `/^menu-in-sync-5\\s*$/m.test(${grid})`, 120000);
    await waitFor("the menu's sync", `!window.__smoke.state.syncing`, 120000);
    const menuRun = (await page(`window.__menuSeen`)).find((s) => s.ran);
    record("a File menu command sent while a sync holds the Shell runs once the hold is over",
      menuInHold && menuRan && menuRun && menuRun.hold === null, JSON.stringify(menuRun));
    await type("clear; rm -f /root/smoke-hold");

    // `beep` made no sound: the kernel has no PC speaker driver. The Shell's
    // beep has the page play the tone (src/guest/beep.sh, src/ui/beep.js).
    await page(`(() => {
      window.__tones = [];
      const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
      window.AudioContext = class {
        constructor() { this.state = "running"; this.currentTime = 0; this.destination = {}; }
        resume() { return Promise.resolve(); }
        createGain() { return { gain: param(), connect: (n) => n, disconnect() {} }; }
        createOscillator() {
          const o = { type: "", frequency: param(), connect: (n) => n, start() {}, stop: (t) => window.__tones.push([o.type, o.frequency.value, t]) };
          return o;
        }
      };
      return true;
    })()`);
    await type("beep -f 750 -l 300 && echo beeped-$((1+1))");
    const beeped = await waitFor("beeped-2", `/^beeped-2\\s*$/m.test(${grid})`, 15000);
    const tones = await page(`window.__tones`);
    record("beep -f 750 -l 300 in the Shell plays a 750 Hz tone for 300 ms in the page, and draws nothing of its signal",
      beeped && tones.length === 1 && tones[0][0] === "square" && tones[0][1] === 750 && Math.abs(tones[0][2] - 0.3) < 1e-6 &&
      !/7701/.test(await page(grid)), JSON.stringify(tones));
    await type("clear");

    // The grid's size, as the view measured it, is the port's.
    const rows = await page(`document.querySelectorAll("#shellView .sh-grid .sh-row").length`);
    await type("stty size");
    const told = await until(() => page(`/stty size\\s*${rows} [1-9]/.test(${grid})`), 10000);
    record("the port has the grid's size, which fits the pane", told && rows >= 4 && rows < 24,
      `${(await page(grid)).slice(-80)} (grid rows ${rows})`);

    // Colours a program prints, in the page's theme: each scheme (light and
    // dark, src/ui/shell.js PALETTES) measured as drawn.
    await type("clear; printf '\\033[31mred \\033[32mgreen \\033[33myellow \\033[34mblue \\033[35mmagenta \\033[36mcyan " +
      "\\033[37mwhite \\033[1;33mbold \\033[0;44;37m status \\033[0;47m grey \\033[0;7m reverse \\033[0m\\n'");
    await waitFor("the colours", `${grid}.includes("reverse")`, 10000);
    await contrastIn("the Shell's colours", { root: "#shellView" });
    const themed = await page(`(() => { const v = document.getElementById("shellView"); const root = document.documentElement;
      const was = root.dataset.theme; const bg = (t) => { root.dataset.theme = t; return getComputedStyle(v).backgroundColor; };
      const out = [bg("light"), bg("dark")]; if (was) root.dataset.theme = was; else delete root.dataset.theme; return out; })()`);
    record("the Shell follows the page's theme", themed[0] !== themed[1] && /rgb\(247, 249, 248\)/.test(themed[0]),
      themed.join(" / "));

    // After `clear`, nothing of the line before the screen shows over it: the
    // pane's height less the grid's rows is blank space below the grid.
    await type("seq 1 60; clear");
    await waitFor("the cleared screen", `!${grid}.includes("60")`, 20000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const above = await page(`(() => { const v = document.getElementById("shellView"); const g = v.querySelector(".sh-grid");
      const pad = parseFloat(getComputedStyle(v).paddingTop);
      return { gap: g.getBoundingClientRect().top - (v.getBoundingClientRect().top + pad),
        back: v.querySelector(".sh-back").childElementCount, spare: v.querySelector(".sh-spare").offsetHeight }; })()`);
    record("after clear no old line shows above the prompt (the leftover height is below the grid)",
      above.gap >= -0.5 && above.spare >= 0 && above.spare < 18, JSON.stringify(above));
    // The prompt after the numbers: "60" alone is in the command's own echo,
    // and Clear pressed before the prompt was back left an empty line.
    await type("seq 1 60");
    await waitFor("the numbers", `/60\\s*\\n\\s*machine:\\/project#\\s*$/.test(${grid})`, 20000);
    await click("#panelClear");
    const cleared = await page(`(() => { const v = document.getElementById("shellView");
      return { back: v.querySelector(".sh-back").childElementCount, text: v.querySelector(".sh-grid").innerText.trim() }; })()`);
    record("the panel's Clear clears the Shell, leaving the prompt's line at the top",
      cleared.back === 0 && /^machine:\/project#\s*$/.test(cleared.text), JSON.stringify(cleared).slice(0, 200));
    await type("echo after-clear");
    record("and the shell carries on below it", await waitFor("after-clear", `/after-clear\\s*\\n\\s*machine:\\/project#/.test(${grid})`, 10000),
      (await page(grid)).slice(0, 200));
    const chosen = await page(`[...document.querySelectorAll("#termMode button")].map((b) => b.getAttribute("aria-pressed") + ":" + getComputedStyle(b).fontWeight)`);
    record("the chosen of Shell and Console looks chosen", chosen[0] === "true:600" && /^false:(400|normal)$/.test(chosen[1]), chosen.join(" "));
    await contrastIn("the terminal's row", { root: "#termrow" });

    // The internet is on by default, its switch in the settings; turned
    // off, a site asked for offers the switch where the command was typed,
    // naming it.
    record("the machine's internet is on by default, its switch in the settings and not beside the terminal",
      await page(`(() => { const b = document.getElementById("internetOn");
        return !!b && b.checked && !!b.closest(".menu-pop") && !b.closest("#termrow"); })()`));
    await page(`(() => { const b = document.getElementById("internetOn"); if (b && b.checked) b.click(); return true; })()`);
    await type("wget -q -O /dev/null http://example.com/; echo wget-$?");
    const offered = await waitFor("the internet bar", `(() => { const b = document.getElementById("internetbar");
      return !!b && b.style.display !== "none" && /example\\.com/.test(b.textContent); })()`, 20000);
    record("a site asked for with the internet off offers to turn it on, naming the site", offered,
      await page(`document.getElementById("internetbar")?.textContent || "no bar"`));
    if (offered) await contrastIn("the internet bar", { root: "#internetbar" });
    await click("#internetBarOn");
    record("Turn on the internet turns the project's switch on, and the bar goes",
      await page(`document.getElementById("internetOn").checked && document.getElementById("internetbar").style.display === "none"`));
    await click("#internetOn");
    record("and the switch turns it off again", await page(`!document.getElementById("internetOn").checked`));
    await type("wget -q -O /dev/null https://api.github.com/zen; echo wget-$?");
    record("an https:// site is named too, from the machine's hello (nothing leaves the tab)",
      await waitFor("the https bar", `/api\\.github\\.com/.test(document.getElementById("internetbar").textContent) &&
        document.getElementById("internetbar").style.display !== "none"`, 30000),
      await page(`document.getElementById("internetbar").textContent`));
    await click("#internetBarLater");
    await type("wget -q -O /dev/null http://example.org/; echo wget-again-$?");
    await waitFor("the second refusal", `${grid}.includes("wget-again-")`, 20000);
    record("Not now keeps it off and asks no more this session",
      await page(`document.getElementById("internetbar").style.display === "none" && !document.getElementById("internetOn").checked`));

    // The game the page puts on the shell's PATH (src/guest/latex-rain.sh).
    await type("clear; latex-rain");
    const playing = await waitFor("latex-rain", `/misses \\d\\/3|needs a terminal/.test(${grid})`, 20000);
    if (/needs a terminal/.test(await page(grid))) {
      record("latex-rain is on the shell's PATH (the pane is too small to play)", playing);
    } else {
      record("latex-rain plays on the second screen", playing, (await page(grid)).slice(0, 120));
      await key("Escape");
      record("Esc ends the game with the score", await waitFor("game over", `${grid}.includes("game over")`, 10000));
      await key("x");
      record("and a key gives the shell back, as it was", await waitFor("the score line",
        `/latex-rain: score \\d+, best \\d+/.test(${grid}) && /machine:\\/project# *$/m.test(${grid})`, 10000),
        (await page(grid)).slice(-160));
    }
    // alpine-repos (src/guest/alpine-repos.sh): with the internet off, the list
    // is written and apk update says where to turn it on; --off puts it back.
    await type("clear; alpine-repos; echo repos-$?");
    record("alpine-repos points apk at Alpine, and with the internet off says how to reach it",
      await waitFor("alpine-repos", `${grid}.includes("repos-1") && /could not reach Alpine/.test(${grid})`, 120000),
      (await page(grid)).slice(-240));
    await type("alpine-repos --off; head -1 /etc/apk/repositories");
    record("and --off gives the disk's own setting back",
      await waitFor("alpine-repos --off", `/files only again[\\s\\S]*no repository is configured/.test(${grid})`, 20000),
      (await page(grid)).slice(-200));
    // File > Install a Linux command…: a dialog, then `apk add` typed into
    // the Shell, whose apk (src/guest/apk.sh) sets up Alpine's repositories
    // first; the internet is still off here, so that is where it stops.
    await type("clear");
    await click("#installCommand");
    record("Install a Linux command opens its dialog, the package's field focused",
      await page(`document.getElementById("apkDialog").open && document.activeElement === document.getElementById("apkName")`));
    await contrastIn("the Install a Linux command dialog", { root: "#apkDialog" });
    await page(`document.getElementById("apkName").value = "rm -rf /"; document.getElementById("apkInstall").click(); true`);
    record("a name that is not a package's is refused there, with why",
      await page(`document.getElementById("apkDialog").open && !document.getElementById("apkMsg").hidden`));
    await click('#apkPicks [data-pkg="nano"]');
    record("a pick fills the field", await page(`document.getElementById("apkName").value === "nano"`));
    await page(`(window.__syncTexts = [], true)`);
    await click("#apkInstall");
    // The panel is a few rows: what scrolled off is in the view's scrollback.
    const shown = `(document.getElementById("shellView").querySelector(".sh-back").innerText + "\\n" + ${grid})`;
    record("Install types apk add into the Shell, whose apk sets up Alpine's repositories first",
      await waitFor("apk add nano", `/apk add nano[\\s\\S]*setting up Alpine's repositories first[\\s\\S]*could not reach Alpine/.test(${shown})`, 120000),
      (await page(shown)).slice(-400));
    await waitFor("the prompt again", `/could not reach[\\s\\S]*machine:\\/project# *$/m.test(${shown})`, 20000);
    // The Shell's apk (busybox's ash, its EXIT trap) said the install started
    // and that it ended: the status bar said so meanwhile, the idle sync was
    // held, and with it over neither is left behind.
    record("the install said it started: the status bar said installing, the log the idle sync waits",
      (await page(`window.__syncTexts`)).includes("installing…") &&
      await page(`/an install started in the Shell/.test(document.getElementById("log").textContent)`),
      JSON.stringify((await page(`window.__syncTexts`)).slice(-6)));
    record("and that it ended, though it failed: nothing installing is left, and leaving does not ask for it",
      await waitFor("the install's end", `window.__smoke.state.installing === null && document.getElementById("syncstate").textContent !== "installing…"`, 10000) &&
      !(await page(`(() => { const e = new Event("beforeunload", { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; })()`)),
      await page(`document.getElementById("syncstate").textContent`));
    await type("alpine-repos --off");
    await waitFor("alpine-repos --off", `/files only again/.test(${grid})`, 20000);
    // File > Play LaTeX rain: the game, typed into the Shell.
    await type("clear");
    await click("#playRain");
    const rained = await waitFor("latex-rain from the menu", `/misses \\d\\/3|needs a terminal/.test(${grid})`, 20000);
    record("Play LaTeX rain starts the game in the Shell", rained, (await page(grid)).slice(0, 160));
    if (/misses \d\/3/.test(await page(grid))) {
      await key("Escape");
      await waitFor("game over", `${grid}.includes("game over")`, 10000);
      await key("x");
      await waitFor("the prompt", `/machine:\\/project# *$/m.test(${grid})`, 10000);
    }
    await click("#termModeConsole");
    record("the Console is the line box again", await page(`getComputedStyle(document.getElementById("termInput")).display !== "none" &&
      getComputedStyle(document.getElementById("shellView")).display === "none"`));
    // The Console has the page's commands too: without them its apk was
    // /sbin/apk's "no such package", and File > Install falls back to it.
    // (busybox's command -v describes its first name only, so one each.)
    await page(`document.getElementById("termInput").value = 'echo "tools: $(command -v apk) $(command -v alpine-repos)"'; document.getElementById("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
    record("the Console's apk and alpine-repos are the page's",
      await waitFor("the Console's PATH", `/tools: \\/run\\/rrd-bin\\/apk \\/run\\/rrd-bin\\/alpine-repos/.test(document.getElementById("term").textContent)`, 30000),
      (await page(`document.getElementById("term").textContent`)).slice(-200));
  } else {
    console.log("  (the machine has no second serial port: a state saved before it; the Shell is not offered)");
  }

  // Stopping it (stopMachine()): it ran until the tab closed, though with
  // GitHub compiling only the terminal needs it.
  const setEngine = (value) => page(`(() => { const s = document.getElementById("engineKind"); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change")); return true; })()`);
  // The grep's output is on the screen before its command has returned the
  // guest (the prompt after it), and a stop asked meanwhile is refused for a
  // command still running: wait for the terminal to be idle.
  await waitFor("the terminal to be idle", `!/^(running|waiting)/.test(document.getElementById("termInput").placeholder)`, 60000);
  record("with GitHub compiling, the terminal offers to stop the machine", await page(`!document.getElementById("stopMachine").hidden`));
  await setEngine("machine");
  const stopOnMachine = await page(`document.getElementById("stopMachine").hidden`);
  await setEngine("github");
  record("not while Compile runs on the machine; turned away from it, the page offers the stop above the editor",
    stopOnMachine && await page(`getComputedStyle(document.getElementById("machinebar")).display !== "none" && !document.getElementById("stopMachine").hidden`));
  const stopFile = await page(`window.__smoke.state.currentFile`);
  const beforeStop = `% typed on the machine before the stop ${RUN}`;
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: ${JSON.stringify(`${beforeStop}\n`)} } }); return true; })()`);
  await click("#machineBarStop");
  const stopped = await waitFor("the stop", `document.documentElement.dataset.machine === "off" && !window.__smoke.state.booted &&
    !!window.__smoke.state.branchSession && /the machine is stopped/.test(document.getElementById("log").textContent)`, REAL ? 180000 : 60000);
  record("Stop syncs, and the page carries on without the machine, the bar gone",
    stopped && await page(`getComputedStyle(document.getElementById("machinebar")).display === "none" && document.getElementById("stopMachine").hidden &&
      !document.getElementById("startMachine").hidden`), (await consoleText()).slice(-300));
  record("what was typed on the machine is on the branch", await until(async () => ((await branchText(stopFile)) || "").includes(beforeStop), REAL ? 60000 : 10000));
  const leaseNow = await new Lease({ host, branch, holder: "smoke-reader" }).read();
  record("and the machine's lease is released", leaseNow?.state === "released", JSON.stringify(leaseNow && { state: leaseNow.state, holder: leaseNow.holder }));
  record("the same file stays open, editable", (await page(`window.__smoke.state.currentFile`)) === stopFile &&
    (await page(`window.__smoke.view.state.readOnly`)) === false && (await page(`window.__smoke.view.state.doc.toString()`)).includes(beforeStop));
  // Its undo history too: Ctrl+Z takes back what was typed before the stop, Ctrl+Y puts it back.
  const key = (k) => page(`(() => { window.__smoke.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, ctrlKey: true, bubbles: true, cancelable: true })); return true; })()`);
  await key("z");
  const undone = !(await page(`window.__smoke.view.state.doc.toString()`)).includes(beforeStop);
  await key("y");
  record("with its undo history", undone && (await page(`window.__smoke.view.state.doc.toString()`)).includes(beforeStop));
  const afterStop = `% typed after the stop ${RUN}`;
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: ${JSON.stringify(`${afterStop}\n`)} } }); return true; })()`);
  await sleep(2500);
  await click("#sync");
  record("an edit after the stop reaches the branch through the project lane", await until(async () =>
    ((await branchText(stopFile)) || "").includes(afterStop), REAL ? 60000 : 15000));
  await page(`document.getElementById("termInput").value = ${JSON.stringify(`grep -q "${afterStop}" ${stopFile} && echo "restarted-$((60+3))"`)}; document.getElementById("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
  record("a command starts it again, and its disk has the edit made without it", await waitFor("the second start",
    `window.__smoke.state.booted && document.getElementById("term").textContent.includes("restarted-63")`, 240000) &&
    await waitFor("the lease", `window.__smoke.state.syncable === true && !window.__smoke.state.leaseWait`, 30000),
    JSON.stringify({ booted: await page(`window.__smoke.state.booted`), machine: await page(`document.documentElement.dataset.machine`),
      term: (await page(`document.getElementById("term").textContent`)).slice(-200), log: (await consoleText()).slice(-600) }));

  // The machine's internet (src/net/bridge.js): v86's fetch relay, gated
  // per project. This page is on this computer, so the guest may reach the
  // smoke's own server, as http://<port>.external.
  // A command's marker is on the screen before the terminal is free (it
  // still rescans the project), and an Enter in between leaves the line in
  // the box, unrun ("A command is still running"). The page clears the box
  // when it takes a line, so Enter is pressed again until it does.
  const term = async (command) => {
    for (let tries = 0; tries < 120; tries++) {
      await page(`document.getElementById("termInput").value = ${JSON.stringify(command)}; document.getElementById("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
      if (await until(() => page(`document.getElementById("termInput").value === ""`), 1500)) return true;
    }
    return false;
  };
  const said = (marker, ms = 60000) => waitFor(marker, `document.getElementById("term").textContent.includes(${JSON.stringify(marker)})`, ms);
  const served = `http://${PORT}.external/AGENTS.md`;
  // The Shell's checks above turned it off for this project, which this
  // browser keeps; without them it is on, the default, and is turned off here.
  const offList = `JSON.parse(localStorage.getItem("tex.internetOff") || "[]").some((k) => k.endsWith("#" + ${JSON.stringify(branch)}))`;
  await page(`(() => { const b = document.getElementById("internetOn"); if (b && b.checked) b.click(); return true; })()`);
  record("the Internet switch, turned off, is kept off for this project in this browser",
    await page(`!!document.getElementById("internetOn") && document.getElementById("internetOn").checked === false && ${offList}`));
  await term(`wget -q -O /dev/null ${served} && echo "net-leaked-$((1+1))" || echo "net-off-$((3+4))"`);
  // The first command after the restart waits out the guest's background work (the probe, the warm-up's formats).
  record("off, a request of the machine's is refused in the tab", await said("net-off-7", 180000) &&
    /internet: the machine asked for .* and its internet is off/.test(await consoleText()) && !(await page(`document.getElementById("term").textContent.includes("net-leaked-2")`)),
    JSON.stringify({ term: (await page(`document.getElementById("term").textContent`)).slice(-300),
      input: await page(`document.getElementById("termInput").value + " | " + document.getElementById("termInput").placeholder`),
      status: await page(`document.getElementById("status").textContent`), log: (await consoleText()).slice(-800) }));
  await click("#internetOn");
  await term(`wget -q -O - ${served} | head -1 | grep -q '^# AGENTS.md' && echo "net-fetched-$((4+5))"`);
  record("on, the machine fetches through the tab, its name answered by the bridge's DNS", await said("net-fetched-9"),
    (await page(`document.getElementById("term").textContent`)).slice(-300));
  await term(`wget -q -O /dev/null http://192.168.1.1/ && echo "net-leaked-$((2+2))" || echo "net-private-$((2+3))"`);
  record("a private network is refused even with it on", await said("net-private-5") &&
    /internet: refused http:\/\/192\.168\.1\.1\/.*private network/.test(await consoleText()));
  // https:// (src/net/tunnel.js): the guest's TLS passes through the tab to a
  // relay. A private address is refused in the tab, before any relay is asked.
  await term(`wget -q -O /dev/null https://10.0.0.1/ && echo "https-leaked-$((2+2))" || echo "https-private-$((3+3))"`);
  record("an https:// private address is refused in the tab", await said("https-private-6", 120000) &&
    /internet: refused https:\/\//.test(await consoleText()) && !(await page(`document.getElementById("term").textContent.includes("https-leaked-4")`)),
    (await consoleText()).slice(-500));
  /**
   * Where `apk add python3`'s 447 s go (--apk-timing): Alpine's package
   * lists, the packages' download, their install from the downloaded files
   * with no network, and one large package downloaded again against the
   * same file fetched by this computer, outside the machine. Each step is
   * timed by the guest's clock around it (date: a sync takes the chroot's
   * /proc down under a step, and /proc/uptime with it) and by the clock here from
   * the command to its answer. The internet goes through the dev relay, with
   * TLS in the machine, as on the site; the install syncs to the in-memory host.
   */
  async function apkTiming() {
    const text = () => page(`document.getElementById("term").textContent`);
    // Each step runs detached in the machine (the Console gives a command ten
    // minutes), written there as a script, and says how long it took in a
    // file the driver asks for every ten seconds: the guest's own clock is the
    // measure, the driver's a check on it to within a poll.
    const step = async (name, command, ms) => {
      const t0 = Date.now();
      const script = [
        "a=$(date +%s)",
        `{ ${command}\n}`,
        "r=$?",
        "b=$(date +%s)",
        `echo "tm-${name}-$a-$b-rc-$r-$(cat /tmp/tm-extra 2>/dev/null)-end" > /tmp/tm-${name}.done`,
        "rm -f /tmp/tm-extra", ""].join("\n");
      await term(`rm -f /tmp/tm-${name}.done; echo ${Buffer.from(script).toString("base64")} | base64 -d > /tmp/tm-${name}.sh; ` +
        `setsid sh /tmp/tm-${name}.sh </dev/null >/dev/null 2>&1 &`);
      const marker = new RegExp(`tm-${name}-([\\d.]+)-([\\d.]+)-rc-(\\d+)-([^\\s]*?)-end`);
      let polls = 0;
      const seen = await until(async () => {
        // Every two minutes, what the step is doing: its log's end and its processes.
        const look = ++polls % 12 === 0;
        await term(`cat /tmp/tm-${name}.done 2>/dev/null` + (look ?
          ` || { echo "tm-look-${polls}"; tail -c 300 /tmp/tm-${name}.log; ps | grep -E 'apk|wget|ssl_client|tm-' | grep -v grep; }` : ""));
        await sleep(10000);
        if (look) {
          const all = await text();
          console.log(`      | apk timing, ${name} at ${Math.round((Date.now() - t0) / 1000)} s: ${JSON.stringify(all.slice(all.lastIndexOf(`tm-look-${polls}`)).slice(0, 900))}`);
        }
        return marker.test(await text());
      }, ms);
      if (seen && !/-rc-0-/.test(marker.exec(await text())[0])) {
        // A step that failed says why: apk names the package and the error.
        await term(`echo "tm-why-${name}"; tail -c 1500 /tmp/tm-${name}.log`);
        await sleep(5000);
        const all = await text();
        console.log(`      | apk timing, ${name} failed: ${JSON.stringify(all.slice(all.lastIndexOf(`tm-why-${name}`)).slice(0, 1800))}`);
      }
      if (!seen) {
        await term(`echo "tm-gone-${name}"; tail -c 800 /tmp/tm-${name}.log; ps; dmesg | tail -5`);
        await sleep(10000);
        const all = await text();
        console.log(`      | apk timing, ${name} never ended: ${JSON.stringify(all.slice(all.lastIndexOf(`tm-gone-${name}`)).slice(0, 3000))}`);
        console.log(`      | the page's log: ${JSON.stringify((await consoleText()).slice(-2500))}`);
      }
      const wall = (Date.now() - t0) / 1000;
      const m = seen ? marker.exec(await text()) : null;
      const row = m ? { step: name, guest: Number(m[2]) - Number(m[1]), wall, rc: Number(m[3]), extra: m[4] } : { step: name, wall, rc: null };
      console.log(`      | apk timing: ${JSON.stringify(row)}`);
      return row;
    };
    const rows = [];
    rows.push(await step("lists", "alpine-repos >/tmp/tm-lists.log 2>&1", 20 * 60000));
    rows.push(await step("fetch", "rm -rf /tmp/pk; mkdir -p /tmp/pk; apk fetch -R -o /tmp/pk python3 >/tmp/tm-fetch.log 2>&1; " +
      "r0=$?; echo \"$(ls /tmp/pk | wc -l)pkgs-$(du -sk /tmp/pk | cut -f1)kb\" >/tmp/tm-extra; (exit $r0)", 20 * 60000));
    rows.push(await step("add", "apk add /tmp/pk/*.apk >/tmp/tm-add.log 2>&1", 15 * 60000));
    // The largest package again: the download alone, and where it is.
    rows.push(await step("one", "f=$(ls -S /tmp/pk | head -1); " +
      "u=\"$(grep -v '^#' /etc/apk/repositories | head -1)/$(apk --print-arch)/$f\"; " +
      "echo \"$(du -k /tmp/pk/$f | cut -f1)kb@$u\" >/tmp/tm-extra; wget -q -O /dev/null \"$u\"", 10 * 60000));
    const one = rows[3];
    let host = null;
    if (one.extra && one.extra.includes("@")) {
      const url = one.extra.slice(one.extra.indexOf("@") + 1);
      const t0 = Date.now();
      const bytes = (await (await fetch(url)).arrayBuffer()).byteLength;
      host = { url, bytes, seconds: (Date.now() - t0) / 1000 };
      console.log(`      | apk timing: the same package fetched by this computer: ${JSON.stringify(host)}`);
    }
    // A measurement: every step must report. apk fetch's rc 5 (its last
    // packages "No such file or directory") is most likely this driver's: a poll's
    // Console command counts the detached step's writes as its own and
    // syncs at once, and the sync takes the chroot's /proc and /dev down.
    record("apk add python3 timed in its parts (lists, download, install, one package again)",
      rows.every((r) => r.rc !== null) && !!host, JSON.stringify({ rows, host }));
  }
  if (HTTPS) {
    // The dev relay, as tunnel.json names it for this computer. The page is
    // reached as 127.0.0.1 and as localhost, so both are its origins.
    const relayProc = spawn(process.execPath, [join(ROOT, "tools/tunnel.mjs"), "--origin", `http://localhost:${PORT},http://127.0.0.1:${PORT}`],
      { stdio: ["ignore", "pipe", "pipe"] });
    let relayOut = "";
    relayProc.stdout.on("data", (d) => { relayOut += d; });
    relayProc.stderr.on("data", (d) => { relayOut += d; });
    await until(() => /listening/.test(relayOut), 10000);
    await term(`wget -q -O /tmp/zen.txt https://api.github.com/zen; echo "https-rc-$?"; test -s /tmp/zen.txt && echo "https-answer-$((5+5))"; echo "https-done-$((6+6))"`);
    const done = await said("https-done-12", 180000);
    const text = await page(`document.getElementById("term").textContent`);
    const tail = text.slice(text.lastIndexOf("https-rc-"));
    record("https:// reaches GitHub through the relay, the guest's own TLS checking its certificate",
      done && /^https-rc-0/.test(tail) && tail.includes("https-answer-10"), JSON.stringify({ tail: tail.slice(0, 300), relay: relayOut.slice(-400) }));
    record("and the page says where it went", /internet: api\.github\.com:443 through the relay/.test(await consoleText()));
    if (APK_TIMING) await apkTiming();
    relayProc.kill();
  }
  record("turned on again, the project is no longer among those kept off", await page(`!${offList}`));
  await click("#internetOn");
  record("and off once more, kept off", await page(offList));
  await term(`wget -q -O /dev/null https://api.github.com/zen && echo "https-leaked-$((3+4))" || echo "https-off-$((4+4))"`);
  record("off, https:// is refused in the tab too", await said("https-off-8", 120000) &&
    /internet: the machine asked for https:\/\/api\.github\.com, and its internet is off/.test(await consoleText()) &&
    !(await page(`document.getElementById("term").textContent.includes("https-leaked-7")`)),
    JSON.stringify({ term: (await page(`document.getElementById("term").textContent`)).slice(-400), log: (await consoleText()).slice(-500) }));

  await page(`localStorage.setItem("tex.engineKind", "machine"); true`);
  await click("#home");
  await waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000);
}

/**
 * The editor page opened with no sign-in kept shows a form; its Open, pressed
 * by a person, connects and opens the project as the projects page's link
 * does: without the machine for GitHub's engine. It booted the machine
 * whatever the engine, and said "Connect first." before a Connect (found
 * on the live site).
 */
async function openButtonSection(branch) {
  const editorUrl = `${origin}/app/editor.html?host=github&repo=${encodeURIComponent(`${owner}/${repo}`)}&branch=${encodeURIComponent(branch)}`;
  const auth = await page(`sessionStorage.getItem("rrd.auth")`);
  await page(`localStorage.setItem("tex.engineKind", "github"); sessionStorage.removeItem("rrd.auth"); localStorage.removeItem("rrd.auth"); true`);
  await go(editorUrl);
  record("with no sign-in kept, the editor asks for a token",
    await waitFor("the form", `/Enter a token/.test(document.getElementById("status").textContent)`, 30000));
  // Where the site offers GitHub's sign-in the form is folded behind "Use an access token instead".
  // (signin.json's relay, or the bridge): asked once the page is up, so given a moment.
  await waitFor("the sign-in offer", `!document.getElementById("useToken").hidden`, 5000);
  await page(`(() => { const b = document.getElementById("useToken"); if (!b.hidden) b.click(); return true; })()`);
  await page(`document.getElementById("token").value = ${JSON.stringify(token)}; true`);
  // A person's click (isTrusted), not the page's own .click().
  const box = await page(`(() => { const r = document.getElementById("boot").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
  }
  const opened = await waitFor("the session", `/without its machine/.test(document.getElementById("log").textContent)`, REAL ? 120000 : 60000);
  await sleep(2000);
  const log = await page(`document.getElementById("log").textContent`);
  record("Open connects and opens it without the machine, GitHub's engine chosen",
    opened && !(await page(`window.__smoke.state.booted`)) && !/booted in|booting a/.test(log) &&
    !/Connect first/.test(await page(`document.getElementById("status").textContent`)),
    (await page(`[...document.querySelectorAll("#log div")].map((d) => d.textContent).slice(-4).join(" | ")`)));
  // Signed in again as before, for the sections that follow.
  await page(`sessionStorage.setItem("rrd.auth", ${JSON.stringify(auth)}); localStorage.setItem("tex.engineKind", "machine"); true`);
}

/**
 * The tab's engine with no machine at all: the project opens as a branch
 * session, BusyTeX compiles the page's copy of the files, and a package its
 * packs lack (Lato) comes from its TeX Live container, unpacked in the page
 * (src/tex/xz.js in src/tex/container-worker.js), not on the machine.
 */
async function tabSessionSection(branch) {
  const editorUrl = `${origin}/app/editor.html?host=github&repo=${encodeURIComponent(`${owner}/${repo}`)}&branch=${encodeURIComponent(branch)}`;
  const consoleText = () => page(`document.getElementById("log").textContent`);
  await page(`localStorage.setItem("tex.engineKind", "wasm"); localStorage.setItem("tex.compilerWasm", "pdflatex"); true`);
  await go(editorUrl);
  record("with the tab's engine chosen, it opens without the machine",
    await waitFor("the session", `/without its machine/.test(document.getElementById("log").textContent)`, 60000) &&
    /this tab compiles them/.test(await consoleText()) && !(await page(`window.__smoke.state.booted`)));
  // A package the packs lack: Lato is in collection-fontsextra's part they leave out.
  await page(`(() => { const v = window.__smoke.view; const t = v.state.doc.toString(); const i = t.indexOf("\\n", t.indexOf("\\\\documentclass")) + 1; v.dispatch({ changes: { from: i, insert: "\\\\usepackage[default]{lato}\\n" } }); return true; })()`);
  await sleep(2500);
  const t0 = Date.now();
  await click("#compile");
  const done = await waitFor("the tab's compile", `!!window.__smoke.state.lastResult && window.__smoke.state.lastResult.backend === "busytex" && document.getElementById("compile").textContent !== "Stop"`, 600000);
  const text = await consoleText();
  record("BusyTeX compiles the page's copy, the machine still off", done && !(await page(`window.__smoke.state.booted`)) &&
    (await page(`document.getElementById("pdfpages").childElementCount`)) > 0,
    `${await page(`document.getElementById("compilestate").textContent`)}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const unpacked = text.match(/BusyTeX unpacked lato\.tar\.xz \([0-9]+ files?\) in this tab[^\n]*/);
  record("Lato came from its container, unpacked in the page", !!unpacked, unpacked ? unpacked[0] : text.slice(-300));
  record("and the PDF has no errors", !/error/i.test(await page(`document.getElementById("compilestate").textContent`)));

  // Compile again with nothing changed: the last answer, no engine run
  // (src/tex/busytex-results.js). The first may owe a run its log did not ask for.
  const compileAgain = async (label) => {
    await page(`window.__last = window.__smoke.state.lastResult; true`);
    const from = Date.now();
    await click("#compile");
    const ok = await waitFor(label, `!!window.__smoke.state.lastResult && window.__smoke.state.lastResult !== window.__last && window.__smoke.state.lastResult.backend === "busytex" && document.getElementById("compile").textContent !== "Stop"`, 600000);
    const last = await page(`(() => { const r = window.__smoke.state.lastResult; return { upToDate: !!r.upToDate, earlier: !!r.earlier, pdf: r.pdf ? r.pdf.length : 0, ms: r.totalMs, runs: r.passes[0] ? r.passes[0].runs : 0, skipped: r.passes[0] ? r.passes[0].skipped : 0 }; })()`);
    return { ok, ...last, wall: Date.now() - from, state: await page(`document.getElementById("compilestate").textContent`) };
  };
  let settled = await compileAgain("the unchanged recompile");
  if (!settled.upToDate) settled = await compileAgain("the unchanged recompile, settled");
  record("compiled again with nothing changed, no engine runs and the same PDF is the answer",
    settled.ok && settled.upToDate && !settled.earlier && settled.pdf > 0 && /up to date/.test(settled.state) &&
    /no engine run/.test(await consoleText()), `${settled.state}, ${settled.wall} ms`);

  // A new session: Lato comes from this browser's copy (src/tex/container-cache.js), not unpacked again.
  const firstMs = unpacked ? Number((unpacked[0].match(/\(([0-9.]+) s\)$/) || [])[1]) : NaN;
  // The edit on the branch first: the compile can end before the autosave's
  // fifteen seconds, and a session opened then has the text without Lato.
  await click("#sync");
  await waitFor("synced", `document.getElementById("syncstate").textContent === "synced"`, 60000);
  await sleep(2000); // the copy is kept behind the compile
  await go(editorUrl);
  await waitFor("the session again", `/without its machine/.test(document.getElementById("log").textContent)`, 60000);
  // Its first compile, nothing changed: the last session's PDF, kept here.
  const reopened = await compileAgain("the reopened project's compile");
  record("the reopened project's first compile is the earlier session's PDF, no engine run",
    reopened.ok && reopened.upToDate && reopened.earlier && reopened.pdf === settled.pdf &&
    (await page(`document.getElementById("pdfpages").childElementCount`)) > 0 && !(await page(`window.__smoke.state.booted`)),
    `${reopened.state}, ${reopened.wall} ms`);
  // An edit compiles, from the files that session's compile left.
  await page(`(() => { const v = window.__smoke.view; const at = v.state.doc.toString().lastIndexOf("\\\\end{document}"); v.dispatch({ changes: { from: at, insert: "Kept from an earlier session.\\n" } }); return true; })()`);
  await sleep(2500);
  const editedRun = await compileAgain("the second session's compile");
  const again = editedRun.ok;
  record("an edit then compiles, from the files the earlier session's compile left",
    again && !editedRun.upToDate && /starting from what this browser kept of an earlier session's last compile/.test(await consoleText()),
    `${editedRun.state}, ${editedRun.runs} engine run(s), ${editedRun.skipped} left out`);
  const kept = (await consoleText()).match(/BusyTeX took lato\.tar\.xz \([0-9]+ files\) from this browser's copy[^\n]*/);
  console.log(`      | ${unpacked ? unpacked[0] : "no unpack line"} | ${kept ? kept[0] : "no copy line"}`);
  record("a new session takes Lato from this browser's copy, not unpacked again", again && !!kept,
    kept ? `${kept[0]} (unpacked: ${firstMs} s)` : (await consoleText()).slice(-300));
  await page(`localStorage.setItem("tex.engineKind", "machine"); true`);
  await click("#home");
  await waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000);
}

/**
 * A new project with an engine that needs no machine (GitHub here; the tab's
 * is the editor page's default): its branch is made of its first files and
 * nothing else, it opens and compiles without a boot, and when the terminal
 * asks for the machine, the machine is made on that branch and keeps the
 * files (Machine.load()'s projectOnly; peekManifest()).
 */
/**
 * editor.html's writing tools (app/tools.js) on the open project, its main
 * document and references.bib as the article template has them: a search
 * and a replacement that reach a file that is not open, the formula at the
 * cursor drawn, and a citation from a DOI (doi.org answered here, with what
 * Crossref sends). Leaves the project as it was.
 */
async function writingToolsSection(where) {
  section(`find in the project, the math preview and a citation from a DOI, ${where}`);
  const doc = () => page(`window.__smoke.view.state.doc.toString()`);
  const before = await doc();
  const file = await page(`window.__smoke.state.currentFile`);
  const text = "\n\\newcommand{\\half}{\\frac{1}{2}}\nSmokeword $x_1^2 + \\half$ here.\n";
  await page(`(() => { const v = window.__smoke.view; const at = v.state.doc.toString().lastIndexOf("\\\\end{document}"); v.dispatch({ changes: { from: at, insert: ${JSON.stringify(text)} } }); return true; })()`);

  // The formula: drawn by the browser's own MathML, with the file's macro.
  const cursorAt = (what, offset = 0) => page(`(() => { const v = window.__smoke.view; const at = v.state.doc.toString().lastIndexOf(${JSON.stringify(what)}); v.dispatch({ selection: { anchor: at + ${offset} }, scrollIntoView: true }); v.focus(); return at; })()`);
  await cursorAt("x_1^2", 2);
  record("the formula the cursor is in is drawn, its macro expanded",
    await waitFor("the preview", `(() => { const m = document.querySelector("#editor .math-preview math"); return !!m && !!m.querySelector("msubsup") && !!m.querySelector("mfrac") && m.getBoundingClientRect().width > 20; })()`, 5000),
    await page(`document.querySelector("#editor .math-preview")?.outerHTML || "no preview"`));
  await shot("math-preview");
  await contrastIn("the math preview", { root: "#editor .math-preview" });
  await cursorAt("Smokeword", 3);
  record("and goes when the cursor leaves it", await waitFor("no preview", `!document.querySelector("#editor .math-preview")`, 3000));
  await click("#mathToggle");
  await cursorAt("x_1^2", 2);
  await sleep(300);
  record("View > Math preview turns it off", !(await page(`!!document.querySelector("#editor .math-preview")`)));
  await click("#mathToggle");
  record("and on again", await waitFor("the preview again", `!!document.querySelector("#editor .math-preview")`, 3000));
  await cursorAt("Smokeword", 0);

  // Search and replace: "knuth1984" is in references.bib and cited here.
  const bibKey = "Knuth";
  for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, modifiers: 10, key: "F", code: "KeyF", windowsVirtualKeyCode: 70 });
  record("Ctrl+Shift+F opens the project's search", await waitFor("the dialog", `document.getElementById("searchDialog").open`, 3000));
  await typeInto("#searchQuery", bibKey);
  record("which finds it in files that are not open",
    await waitFor("results", `[...document.querySelectorAll("#searchResults .search-file")].some((e) => /\\.bib$/.test(e.textContent)) && /match(es)? in \\d+ file/.test(document.getElementById("searchMsg").textContent)`, 15000),
    await page(`document.getElementById("searchMsg").textContent`));
  await shot("project-search");
  await contrastIn("Find in the project", { root: "#searchDialog" });
  await typeInto("#searchReplacement", "Smokeknuth");
  await click("#searchReplaceAll");
  const bibText = () => page(`new Promise((done) => document.dispatchEvent(new CustomEvent("rrd-project", { detail: { take: (api) => api.read((p) => /\\.bib$/.test(p)).then((m) => done([...m.values()].join("\\n"))) } })))`);
  record("Replace all changes it there, and says how many",
    await waitFor("replaced", `/^Replaced \\d+ match/.test(document.getElementById("searchMsg").textContent)`, 20000) && /Smokeknuth/.test(await bibText()),
    await page(`document.getElementById("searchMsg").textContent`));
  await click("#searchUndo");
  record("Undo replace puts it back",
    await waitFor("undone", `/^Put back \\d+ file/.test(document.getElementById("searchMsg").textContent)`, 20000) && !/Smokeknuth/.test(await bibText()) && !/Smokeknuth/.test(await doc()),
    await page(`document.getElementById("searchMsg").textContent`));
  await typeInto("#searchQuery", "Smokeword");
  await waitFor("one result", `document.querySelectorAll("#searchResults .search-row").length === 1`, 10000);
  await click("#searchResults .search-row");
  record("a result opens its line", await waitFor("the line", `(() => { const v = window.__smoke.view; return !document.getElementById("searchDialog").open && /Smokeword/.test(v.state.doc.lineAt(v.state.selection.main.head).text); })()`, 5000));

  // A citation: the registry's answer, tidied, in the .bib and cited here.
  await page(`(() => { const was = window.fetch; window.__fetchWas = was; window.fetch = (url, init) => String(url).startsWith("https://doi.org/")
    ? Promise.resolve(/771073$/.test(url) ? new Response(" @article{Paskin_1999, title={Toward unique identifiers}, DOI={10.1109/5.771073}, journal={Proceedings of the IEEE}, author={Paskin, N.}, year={1999}, month=July }", { status: 200 }) : new Response("", { status: 404 }))
    : was(url, init); return true; })()`);
  await cursorAt("Smokeword", 9);
  await click("#doiCite");
  await typeInto("#doiInput", "10.1109/none");
  await click("#doiLookUp");
  record("a DOI nobody registered is said", await waitFor("not found", `/No publication is registered/.test(document.getElementById("doiMsg").textContent)`, 15000));
  await typeInto("#doiInput", "https://doi.org/10.1109/5.771073");
  await click("#doiLookUp");
  record("a DOI's entry is shown before it is added", await waitFor("the entry", `!document.getElementById("doiFound").hidden && /@article\\{paskin1999toward,|@article\\{paskin1999unique,/.test(document.getElementById("doiEntry").textContent)`, 15000),
    await page(`document.getElementById("doiMsg").textContent + document.getElementById("doiEntry").textContent`));
  await shot("doi-citation");
  await contrastIn("Citation from a DOI", { root: "#doiDialog" });
  await click("#doiAdd");
  record("Add and cite puts it in the bibliography and cites it at the cursor",
    await waitFor("cited", `/Smokeword\\\\cite\\{paskin1999/.test(window.__smoke.view.state.doc.toString()) && !document.getElementById("doiDialog").open`, 20000) && /@article\{paskin1999/.test(await bibText()),
    (await doc()).slice(-200));
  await click("#doiCite");
  await typeInto("#doiInput", "10.1109/5.771073");
  await click("#doiLookUp");
  record("asked for again, the entry that is there is cited, not added twice",
    await waitFor("already there", `/already has it, as paskin1999/.test(document.getElementById("doiMsg").textContent) && document.getElementById("doiAdd").textContent === "Cite it"`, 15000));
  await page(`document.getElementById("doiDialog").close(); window.fetch = window.__fetchWas; true`);

  // As it was: the entry out of the .bib, the document's own text back.
  await page(`new Promise((done) => document.dispatchEvent(new CustomEvent("rrd-project", { detail: { take: async (api) => {
    const bibs = [...(await api.read((p) => /\\.bib$/.test(p))).keys()];
    done((await api.update(bibs, (path, text) => text.replace(/\\r?\\n\\r?\\n@article\\{paskin1999[\\s\\S]*$/, "\\n"))).size); } } })))`);
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(before)} } }); return true; })()`);
  record("the project is left as it was", !/paskin/.test(await bibText()) && (await doc()) === before && (await page(`window.__smoke.state.currentFile`)) === file);
}

async function newProjectSection() {
  const consoleText = () => page(`document.getElementById("log").textContent`);
  await go(projectsUrl);
  await waitFor("the list", `document.querySelectorAll("#rows a.title").length > 0 || !!document.querySelector(".empty-state")`, 30000);
  await page(`localStorage.setItem("tex.engineKind", "github"); true`);
  await click("#newProject");
  await click('[data-new="template"]');
  await sleep(300);
  await page(`[...document.querySelectorAll("#gallery button")].find(b => b.querySelector("b").textContent === "Article").click(); true`);
  await sleep(300);
  const title = `Fresh Paper ${RUN}`;
  const branch = `Fresh-Paper-${RUN}`;
  await typeInto("#askInput", title);
  await page(`setTimeout(() => document.getElementById("askGo").click(), 50); true`);
  made.add(branch);
  await waitFor("editor", `location.pathname.endsWith("/editor.html")`, 30000);
  const opened = await waitFor("the session", `/without its machine/.test(document.getElementById("log").textContent)`, 60000);
  record("a new project opens without booting a machine", opened && !(await page(`window.__smoke.state.booted`)) &&
    /made [^ ]+ with its \d+ files? and no machine/.test(await consoleText()), (await consoleText()).slice(-300));
  record("with the template's files in the editor",
    await waitFor("text", `/The Title of Your Article/.test(window.__smoke.view.state.doc.toString())`, 15000));
  const first = await branchPaths(branch);
  record("its branch is its files and nothing else", !!first && first.length > 0 && first.every((p) => p.startsWith("project/")), (first || []).join(", "));

  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: "% a new project's edit\\n" } }); return true; })()`);
  await sleep(2500);
  await click("#sync");
  await waitFor("synced", `document.getElementById("syncstate").textContent === "synced"`, 60000);
  await writingToolsSection("without the machine");
  await click("#compile");
  record("GitHub compiles it, still no machine", await waitFor("the build", `/GitHub build: [0-9.]+ s from the dispatch/.test(document.getElementById("log").textContent) && document.getElementById("compile").textContent !== "Stop"`, REAL ? 900000 : 120000) &&
    !(await page(`window.__smoke.state.booted`)));

  // The machine, asked for: made on the branch, the files on its disk and kept on the branch.
  await page(`document.getElementById("termInput").value = ${JSON.stringify('grep -q "a new project" main.tex && echo "made-$((20+1))"')}; document.getElementById("termInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
  record("the terminal makes its machine", await waitFor("the machine", `window.__smoke.state.booted && /booted in/.test(document.getElementById("log").textContent)`, 240000));
  record("whose disk has the branch's files, the edit included", await waitFor("grep", `document.getElementById("term").textContent.includes("made-21")`, 60000),
    (await page(`document.getElementById("term").textContent`)).slice(-200));
  await click("#sync");
  const both = await until(async () => {
    const paths = await branchPaths(branch);
    return !!paths && paths.includes("manifest.json") && paths.includes("project/main.tex");
  }, REAL ? 90000 : 30000);
  record("the machine's first sync puts it on the branch beside the files, not over them", both, (await branchPaths(branch) || []).join(", "));
  record("with no error on the way", !/ERROR/.test(await consoleText()), (await consoleText()).match(/ERROR[^\n]{0,200}/)?.[0] || "");
  await page(`localStorage.setItem("tex.engineKind", "machine"); true`);
  await click("#home");
  await waitFor("projects page", `location.pathname.endsWith("/projects.html")`, 120000);
}

async function busytexSection() {
  section("BusyTeX kept in this browser");
  busytexServed.length = 0;
  await go(`${origin}/__busytex.html`);
  await waitFor("BusyTeX", `!!window.__busytex`, 300000);
  const first = await page(`window.__busytex`);
  console.log(`      | ${first.summary}`);
  console.log(`      | first load asked for: ${busytexServed.join(", ")}; pack entries after: ${first.metadata.length}`);
  record("the first load compiles", first.pdf > 0 && !first.err, first.err || "");
  busytexServed.length = 0;
  await go(`${origin}/__busytex.html?plant=1`);
  await waitFor("BusyTeX again", `!!window.__busytex`, 300000);
  const second = await page(`window.__busytex`);
  console.log(`      | ${second.summary}`);
  record("the next asks the server for SOURCE.txt alone", JSON.stringify(busytexServed) === '["SOURCE.txt"]', busytexServed.join(", "));
  record("and says it downloaded nothing", /nothing downloaded/.test(second.summary || ""));
  record("and compiles", second.pdf > 0 && !second.err, second.err || "");
  record("a stale pack's entry is removed", !second.metadata.some((k) => k.includes("texlive-basic")) && /texlive-basic/.test(second.summary || ""));
}

// ------------------------------------------------------------------- clean up

async function cleanUp() {
  if (!REAL) return;
  if (KEEP) { console.log(`\n--keep: left ${[...made].join(", ")}`); return; }
  for (const branch of made) {
    for (const ref of [branch, `${branch}-lease`, `${branch}-site`, `${branch}-pdf`, `${branch}-review`]) {
      try { if (await host.resolveRef(ref)) await host.deleteBranch(ref); } catch (err) { console.log(`      | could not delete ${ref}: ${err.message}`); }
    }
  }
  try {
    if (!metaExisted) { if (await host.resolveRef(META_REF)) await host.deleteBranch(META_REF); }
    else await updateMeta(host, (m) => [...made].reduce(forget, m), { message: "projects: forget the smoke test's projects" });
  } catch (err) { console.log(`      | could not clean the projects record: ${err.message}`); }
  console.log(`\ndeleted this run's branches${metaExisted ? "" : ` and ${META_REF}`}`);
}

let crashed = null;
try { await run(); } catch (err) { crashed = err; record("the run reached its end", false, err.message); }
if (REMOTE_ASSETS) {
  record("the app's own server was asked for no large asset", appAssetAsks.length === 0, appAssetAsks.slice(0, 3).join(", "));
}
await cleanUp().catch((err) => console.log(`clean-up failed: ${err.message}`));
if (pageErrors.length) record("no page errors", false, pageErrors.slice(0, 3).join(" / "));
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) console.log("failures:\n  " + failures.join("\n  "));
for (const h of helpers) h.kill();
ws.close();
chrome.kill();
server.close();
assetServer?.close();
await sleep(1500);
try { rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may still hold it */ }
process.exit(failed || crashed ? 1 : 0);
