/**
 * The pages' races, in under a minute: no machine, no TeX image, no network.
 *
 *   node tools/smoke-ui.mjs
 *
 * smoke-projects.mjs drives the pages end to end and takes minutes, most of
 * them a machine booting. What this checks needs none: a project opened as a
 * branch session (the tab's engine) against tools/fake-git-host.mjs, and what
 * happens when two things overlap there -- a file opened while a figure is
 * still being drawn, a repository chosen while another is still being listed,
 * a button pressed twice. Each check is a bug that was in the pages, and
 * fails without its fix.
 *
 * Needs Chrome (CHROME to override the path). SMOKE_PORT and SMOKE_CDP_PORT
 * move its two ports.
 */

import http from "node:http";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { readFileSync, existsSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, normalize } from "node:path";
import { createFakeGitHost } from "./fake-git-host.mjs";
import { createHost } from "../src/host/index.js";
import { commit as projectCommit } from "../src/tex/project.js";
import { addThread, anchorAt, newId, readReview, updateReview } from "../src/tex/review.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.SMOKE_PORT || 8023);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT || 9343);
const CHROME = process.env.CHROME ||
  ["C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
if (!CHROME) { console.error("no Chrome found; set CHROME"); process.exit(2); }
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".wasm": "application/wasm", ".png": "image/png" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (text) => new TextEncoder().encode(text);

let passed = 0;
let failed = 0;
function record(name, ok, detail = "") {
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail !== "" ? `  (${detail})` : ""}`);
}

// ------------------------------------------------------------------- server

// Two repositories, so that one can be chosen while the other is listed.
const owner = "smoke";
const token = "smoke-token-not-a-secret";
const fakes = new Map(["first", "second"].map((repo) => [repo, createFakeGitHost({ owner, repo, login: "smoke-tester" })]));

/** The repository a request is for: in its path, or named in a GraphQL body. */
function repositoryOf(path, body) {
  const inPath = /^\/repos\/[^/]+\/([^/?]+)/.exec(path);
  return inPath ? inPath[1] : /second/.test(body) ? "second" : "first";
}

function testScript() {
  const js = readFileSync(join(ROOT, "app/tex.js"), "utf8");
  const create = "...tokenRenewal(token) });";
  if (!js.includes(create)) throw new Error("tex.js no longer creates its host where this test expects");
  return js.replace(create, "...tokenRenewal(token), endpoint: `${location.origin}/__github` });") + "\nwindow.__smoke = { view, state, showDiagnostics };\n";
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    const url = decodeURIComponent(u.pathname);
    if (url.startsWith("/__github/")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const path = url.slice("/__github".length) + u.search;
      const again = Object.assign(Readable.from(body.length ? [body] : []), { method: req.method, headers: req.headers, url: req.url });
      return await fakes.get(repositoryOf(path, body.toString()))?.handle(again, res, path);
    }
    const send = (type, text) => { res.writeHead(200, { "content-type": type, "cache-control": "no-store" }); res.end(text); };
    if (url === "/app/editor.html") return send("text/html", readFileSync(join(ROOT, "app/editor.html"), "utf8").replace('src="./tex.js"', 'src="./tex-ui-smoke.js"'));
    if (url === "/app/tex-ui-smoke.js") return send("text/javascript", testScript());
    // Nothing here compiles: the packs the tab's engine loads ahead (341 MB)
    // are left out, whether this checkout has them or not.
    if (url.startsWith("/spikes/")) { res.writeHead(404); return res.end(); }
    const path = normalize(join(ROOT, url));
    if (!path.startsWith(ROOT) || !existsSync(path) || statSync(path).isDirectory()) { res.writeHead(404); return res.end(); }
    send(TYPES[extname(path)] || "application/octet-stream", readFileSync(path));
  } catch (err) {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(err.message));
  }
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
const origin = `http://127.0.0.1:${PORT}`;
const hosts = new Map([...fakes.keys()].map((repo) => [repo, createHost("github", { token, owner, repo, endpoint: `${origin}/__github` })]));

// ------------------------------------------------------------------- the projects

/** A PDF whose page takes a moment to draw, so that something can overtake it. */
function slowPdf(strokes) {
  const lines = Array.from({ length: strokes }, (_, i) => `${i % 600} ${(i * 7) % 780} m ${(i * 13) % 600} ${(i * 3) % 780} l S`).join("\n");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << >> >>",
    `<< /Length ${lines.length} >>\nstream\n${lines}\nendstream`];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}
/** A GIF of one dot, `rgb` its colour (bytes 13 to 15 of the file). */
function dot(...rgb) {
  const gif = Buffer.from("R0lGODlhAQABAPAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
  gif.set(rgb, 13);
  return new Uint8Array(gif);
}
const MAIN = "\\documentclass{article}\n\\begin{document}\n\\begin{center}\nText to change here.\n\\end{center}\n" +
  "\\includegraphics{logo.gif}\n\\bibliography{references}\n\\end{document}\n";
const BRANCH = "ui-smoke";

async function seed(repo, branch, files) {
  // As the page makes a project: a branch of project/ files alone.
  await projectCommit(hosts.get(repo), { branch, index: new Map(), message: "project: new project",
    writes: Object.entries(files).map(([path, data]) => ({ path, bytes: typeof data === "string" ? enc(data) : data })) });
}
await seed("first", BRANCH, { "main.tex": MAIN, "notes.tex": "A chapter.\n", "references.bib": "", "one.pdf": slowPdf(60000), "two.pdf": slowPdf(100), "logo.gif": dot(255, 0, 0) });
await seed("second", "other-project", { "main.tex": MAIN });
const at = MAIN.indexOf("Text to change");
await updateReview(hosts.get("first"), BRANCH, (r) => addThread(r, { id: newId(), kind: "suggestion", file: "main.tex",
  anchor: anchorAt(MAIN, at, at + "Text to change".length), replacement: "Changed text", author: "ana", when: new Date().toISOString() }),
{ message: "review: suggest a change" });

// ------------------------------------------------------------------- chrome

const profile = mkdtempSync(join(tmpdir(), "rrd-ui-smoke-"));
const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`,
  "--window-size=1500,950", "--no-first-run", "about:blank"], { stdio: "ignore" });
let target;
for (let i = 0; i < 100 && !target; i++) {
  try { target = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()).find((t) => t.type === "page"); } catch { /* not up yet */ }
  if (!target) await sleep(200);
}
if (!target) { console.error("Chrome did not open its DevTools port"); chrome.kill(); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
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
  if (msg.method === "Page.javascriptDialogOpening") send("Page.handleJavaScriptDialog", { accept: true });
});
function send(method, params = {}) {
  return new Promise((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
}
async function page(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
  return r.result.result.value;
}
async function waitFor(expression, ms = 15000) {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(100)) { try { if (await page(expression)) return true; } catch { /* navigating */ } }
  return false;
}
/** Run at the start of every page from now on. */
const onNewPage = (source) => send("Page.addScriptToEvaluateOnNewDocument", { source });

const doc = () => page(`window.__smoke.view.state.doc.toString()`);
const open = (path) => page(`document.dispatchEvent(new CustomEvent("rrd-open", { detail: { path: ${JSON.stringify(path)} } })); true`);
const shows = (path) => waitFor(`window.__smoke.state.currentFile === ${JSON.stringify(path)} && !window.__smoke.state.previewing && !document.getElementById("editor").hidden`);
/** Open `first`, and `then` as soon as the page has begun to show it. */
const overtake = (first, then) => page(`(async () => {
  const open = (path) => document.dispatchEvent(new CustomEvent("rrd-open", { detail: { path } }));
  open(${JSON.stringify(first)});
  for (const until = Date.now() + 10000; window.__smoke.state.currentFile !== ${JSON.stringify(first)} && Date.now() < until;) await new Promise((r) => setTimeout(r));
  const early = !document.querySelector("#preview canvas") || !window.__smoke.state.previewing;
  open(${JSON.stringify(then)});
  return early;
})()`);

/** One part of the run, on a page of its own: what one leaves broken, the next does not meet. */
async function section(name, url, ready, run) {
  try {
    await send("Page.navigate", { url: "about:blank" });
    await waitFor(`location.href === "about:blank"`);
    await send("Page.navigate", { url });
    if (!await waitFor(ready, 30000)) throw new Error("the page did not open");
    await run();
  } catch (err) {
    record(`${name}: the section reached its end`, false, err.message.split("\n")[0]);
  }
}
const EDITOR = `${origin}/app/editor.html?host=github&repo=${owner}%2Ffirst&branch=${BRANCH}&engine=wasm&main=main.tex`;
const OPENED = `!!window.__smoke && !!window.__smoke.state.branchSession && !document.getElementById("switch").disabled &&
  window.__smoke.state.currentFile === "main.tex" && !window.__smoke.state.previewing`;

try {
  await send("Page.enable");
  await send("Runtime.enable");

  // ----------------------------------------------------------------- the editor
  await send("Page.navigate", { url: `${origin}/signin.json` });
  await waitFor(`location.pathname === "/signin.json" && document.readyState === "complete"`);
  await page(`localStorage.setItem("rrd.auth", JSON.stringify({ kind: "github", token: ${JSON.stringify(token)}, repo: "${owner}/first", login: "smoke-tester" })); true`);
  await section("opening files", EDITOR, OPENED, async () => {
  // A figure takes a moment to draw. A file opened meanwhile was marked as a
  // preview when the drawing ended, and a preview is never saved.
  const early = await overtake("one.pdf", "notes.tex");
  await shows("notes.tex");
  await sleep(2500);
  record("a file opened while a figure is being drawn is not taken for a preview",
    early && !(await page(`window.__smoke.state.previewing`)) && (await page(`window.__smoke.state.currentFile`)) === "notes.tex",
    `overtaken ${early}, ${await page(`document.getElementById("savestate").textContent`)}`);
  await page(`(() => { const v = window.__smoke.view; v.dispatch({ changes: { from: 0, insert: "Typed. " } }); return true; })()`);
  record("and what is typed into it is saved", await waitFor(`!window.__smoke.state.dirty && /^Typed\\. /.test(new TextDecoder().decode(window.__smoke.state.branchSession.edits.get("notes.tex") || new Uint8Array()))`, 6000));
  // Typed after another file was asked for and before it came: main.tex's,
  // which its read then replaced in the editor.
  await open("main.tex");
  await shows("main.tex");
  await page(`(() => { document.dispatchEvent(new CustomEvent("rrd-open", { detail: { path: "references.bib" } }));
    const v = window.__smoke.view; v.dispatch({ changes: { from: v.state.doc.length, insert: "% typed late\\n" } }); return true; })()`);
  await shows("references.bib");
  record("what is typed while another file is on its way is saved", await waitFor(`/% typed late/.test(new TextDecoder().decode(window.__smoke.state.branchSession.edits.get("main.tex") || new Uint8Array()))`, 6000));
  await overtake("one.pdf", "two.pdf");
  await waitFor(`window.__smoke.state.currentFile === "two.pdf" && window.__smoke.state.previewing`);
  await sleep(2500);
  record("a second figure replaces the first, not joins it", (await page(`document.querySelectorAll("#preview canvas").length`)) === 1,
    `${await page(`document.querySelectorAll("#preview canvas").length`)} drawn`);
  });

  // ------------------------------------------------------------ the file tabs
  await section("file tabs", EDITOR, OPENED, async () => {
  await open("notes.tex");
  await shows("notes.tex");
  await page(`(() => { for (const tab of document.querySelectorAll("#fileTabs .filetab")) tab.__kept = true; const v = window.__smoke.view;
    v.dispatch({ changes: { from: v.state.doc.length, insert: "% a note\\n" } }); return true; })()`);
  await waitFor(`!window.__smoke.state.dirty`);
  await sleep(200);
  record("typing and saving leave the file tabs in place (a click between the two is not lost)",
    await page(`[...document.querySelectorAll("#fileTabs .filetab")].every((tab) => tab.__kept)`));
  });

  // -------------------------------------------------------------- the grips
  // A drag moves the pane as it goes, is kept in this browser once it ends,
  // and ends when the pointer is let go.
  await section("grips", EDITOR, OPENED, async () => {
  await page(`document.getElementById("panel").classList.contains("collapsed") && document.getElementById("panelToggle").click(); true`);
  // The opening screen fades over the panes for a moment, and takes the press.
  await waitFor(`document.getElementById("opening").hidden && document.elementFromPoint(...(() => { const r = document.getElementById("sidebarGrip").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })())?.id === "sidebarGrip"`, 5000);
  const mouse = (type, x, y, buttons) => send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 });
  for (const [name, id, key, dx, dy] of [["the file tree's", "sidebarGrip", "tex.sidebarWidth", 60, 0],
    ["the editor and PDF's", "editorGrip", "tex.editorSplit", -120, 0], ["the bottom panel's", "panelGrip", "tex.panelHeight", 0, -60]]) {
    const { x, y } = await page(`(() => { const r = document.getElementById("${id}").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const place = () => page(`(() => { const r = document.getElementById("${id}").getBoundingClientRect(); return Math.round(${dx ? "r.left" : "r.top"}); })()`);
    const kept = () => page(`localStorage.getItem("${key}")`);
    const [from, before] = [await place(), await kept()];
    await mouse("mousePressed", x, y, 1);
    await mouse("mouseMoved", x + dx / 2, y + dy / 2, 1);
    await mouse("mouseMoved", x + dx, y + dy, 1);
    const during = await kept();
    await mouse("mouseReleased", x + dx, y + dy, 0);
    await sleep(150);
    const [to, after] = [await place(), await kept()];
    await mouse("mouseMoved", x, y, 0);
    await sleep(100);
    record(`${name} grip moves it, and keeps where it was left`, Math.abs(to - from - (dx || dy)) <= 3 && after !== before && during === before && (await place()) === to,
      `${from} to ${to}, kept ${before} then ${during} then ${after}, afterwards ${await place()}`);
  }
  });

  // ----------------------------------------------------- a figure that changes
  await section("figures", EDITOR, OPENED, async () => {
  await page(`document.getElementById("modeVisual").click(); true`);
  const figure = `document.querySelector("#editor .cm-vis-figure img")`;
  await waitFor(`!!${figure}`);
  const colour = `fetch(${figure}.src).then((r) => r.arrayBuffer()).then((b) => [...new Uint8Array(b).slice(13, 16)].join())`;
  record("Visual shows the figure", (await page(colour)) === "255,0,0");
  await page(`(() => { const list = new DataTransfer(); list.items.add(new File([new Uint8Array([${dot(0, 0, 255)}])], "logo.gif", { type: "image/gif" }));
    const input = document.getElementById("uploadFilesInput"); input.files = list.files; input.dispatchEvent(new Event("change")); return true; })()`);
  await waitFor(`/Added 1 file/.test(document.getElementById("status").textContent)`);
  await waitFor(`!!${figure}`);
  record("and its new version once the file is replaced", await waitFor(`${colour}.then((c) => c === "0,0,255")`, 5000));
  await page(`document.getElementById("modeCode").click(); true`);
  });

  // -------------------------------------------- a hint's package, added by its button
  await section("add to preamble", EDITOR, OPENED, async () => {
  await open("notes.tex");
  await shows("notes.tex");
  await page(`document.dispatchEvent(new CustomEvent("rrd-diagnostics", { detail: { fresh: true, pdf: false, job: "main", items: ["toprule", "midrule"].map((name) => ({
    severity: "error", message: "Undefined control sequence.", file: "main.tex", line: 4, count: 1, hint: name + " comes from booktabs.", add: "\\\\usepackage{booktabs}" })) } })); true`);
  const buttons = `[...document.querySelectorAll("#logsList .log-card .hint button")]`;
  const loads = () => page(`window.__smoke.view.state.doc.toString().split("\\\\usepackage{booktabs}").length - 1`);
  record("a hint with a line to add offers Add to preamble", (await page(`${buttons}.map((b) => b.textContent).join()`)) === "Add to preamble,Add to preamble");
  await page(`${buttons}[0].click(); ${buttons}[0].click(); true`);
  await waitFor(`${buttons}[0].textContent === "Added"`, 5000);
  record("it opens the main document and adds the line after \\documentclass, once",
    (await page(`window.__smoke.state.currentFile`)) === "main.tex" && (await page(`window.__smoke.view.state.doc.line(2).text`)) === "\\usepackage{booktabs}" && (await loads()) === 1,
    `${await page(`window.__smoke.view.state.doc.line(2).text`)}, ${await loads()} times`);
  await page(`${buttons}[1].click(); true`);
  await waitFor(`${buttons}[1].textContent === "Already loaded"`, 5000);
  record("a second error of the same package finds it loaded", (await loads()) === 1 && (await page(`${buttons}[1].textContent`)) === "Already loaded");
  record("the line is saved like typing", await waitFor(`/usepackage\\{booktabs/.test(new TextDecoder().decode(window.__smoke.state.branchSession.edits.get("main.tex") || new Uint8Array()))`, 6000));
  await page(`document.querySelector('[data-cmd="undo"]').click(); true`);
  record("and one undo takes it back", (await loads()) === 0);
  // The classic page's list, which this page fills and hides, from TeX's own lines.
  await page(`import("/src/tex/log.js").then(({ parse }) => { window.__smoke.showDiagnostics(parse("./main.tex:4: Undefined control sequence.\\nl.4 \\\\toprule\\n"), "main"); return true; })`);
  const strip = `document.querySelector("#diagnostics .hint button")`;
  record("the classic page's list offers it for the same error", (await page(`${strip} && ${strip}.textContent`)) === "Add to preamble");
  await page(`${strip}.click(); true`);
  record("and adds the line too", await waitFor(`${strip}.textContent === "Added"`, 5000) && (await loads()) === 1);
  });

  // ------------------------------------------------------- a DOI pressed twice
  await section("citation", EDITOR, OPENED, async () => {
  await page(`(() => { const real = window.fetch; window.fetch = (input, init) => /doi\\.org/.test(String(input && input.url || input))
    ? Promise.resolve(new Response("@article{x, title={On Pressing Twice}, author={Doe, Jane}, year={2020}, journal={J}, DOI={10.1000/twice}}", { headers: { "content-type": "application/x-bibtex" } }))
    : real(input, init);
    document.getElementById("doiCite").click(); document.getElementById("doiInput").value = "10.1000/twice"; document.getElementById("doiLookUp").click(); return true; })()`);
  await waitFor(`!document.getElementById("doiAdd").disabled`);
  await page(`document.getElementById("doiAdd").click(); document.getElementById("doiAdd").click(); true`);
  await waitFor(`!document.getElementById("doiDialog").open`);
  await sleep(500);
  const bib = await page(`new TextDecoder().decode(window.__smoke.state.branchSession.edits.get("references.bib") || new Uint8Array())`);
  record("Add and cite pressed twice adds the entry once", bib.split("On Pressing Twice").length === 2, `${bib.split("On Pressing Twice").length - 1} entries`);
  record("and cites it once", (await doc()).split("\\cite{").length === 2);
  });

  // ------------------------------------------------- edits while nothing may change
  await section("read-only", EDITOR, OPENED, async () => {
  // The editor is read-only while the machine starts, and lets no change
  // through while it stops: the page's own edits must hold to it too.
  await page(`import("@codemirror/state").then(({ StateEffect, EditorState }) => { window.__smoke.view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.readOnly.of(true)) }); return true; })`);
  const before = await doc();
  await page(`window.__smoke.view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "F", code: "KeyF", keyCode: 70, shiftKey: true, altKey: true, bubbles: true, cancelable: true })); true`);
  record("Format document leaves a read-only file alone", (await doc()) === before);
  await page(`document.getElementById("reviewBtn").click(); true`);
  await waitFor(`!!document.querySelector("#reviewList .rv-card")`);
  await page(`[...document.querySelectorAll("#reviewList .rv-card button")].find((b) => b.textContent === "Accept").click(); true`);
  await sleep(1500);
  const { review } = await readReview(hosts.get("first"), BRANCH);
  record("a suggestion accepted then changes nothing and stays open", (await doc()) === before && !review.threads[0].resolved,
    `resolved ${JSON.stringify(review.threads[0].resolved || null)}`);

  // Ctrl+click opens a link in a new tab; Home closed the project instead.
  record("Ctrl+click on Home does not close the project", await page(`(() => { let stopped = null;
    const end = (event) => { if (!event.target.closest("#home")) return; stopped = event.defaultPrevented; event.preventDefault(); };
    window.addEventListener("click", end);
    document.getElementById("home").dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true, cancelable: true }));
    return stopped === false; })()`));
  });

  // ----------------------------------------------------------------- the projects page
  // The first repository's listing is held back until the second is open.
  fakes.get("first").inviteMe({ repo: "ana/shared", from: "ana" });
  await onNewPage(`(() => { if (!/projects\\.html$/.test(location.pathname)) return; const real = window.fetch; window.__held = [];
    window.fetch = (input, init) => { const url = String(input && input.url || input); const body = String(init && init.body || "");
      const listing = /"first"/.test(body) || /\\/repos\\/smoke\\/first\\/(branches|git\\/matching-refs)/.test(url);
      return window.__holdFirst && listing ? new Promise((resolve, reject) => window.__held.push(() => real(input, init).then(resolve, reject))) : real(input, init); };
    window.__holdFirst = true; })()`);
  await section("projects", `${origin}/app/projects.html?api=${encodeURIComponent(`${origin}/__github`)}`, `!!window.__held && window.__held.length > 0`, async () => {
  await page(`document.getElementById("changeRepo").click(); document.getElementById("repoRefresh").click(); true`);
  await sleep(800);
  record("an invitation is listed once, however often the list is asked for", (await page(`document.querySelectorAll("#repoInvites .invite").length`)) === 1,
    `${await page(`document.querySelectorAll("#repoInvites .invite").length`)} rows`);
  await page(`(() => { const f = document.getElementById("repoFilter"); f.value = "${owner}/second"; document.getElementById("repoGo").click(); return true; })()`);
  const listed = `[...document.querySelectorAll("#rows a.title")].map((a) => new URL(a.href).searchParams.get("branch")).join()`;
  await waitFor(`${listed} === "other-project"`);
  await page(`window.__holdFirst = false; for (const go of window.__held.splice(0)) go(); true`);
  await sleep(1500);
  record("a repository's late listing does not replace the list of the one opened since", (await page(listed)) === "other-project", await page(listed));
  });

  record("no page error", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} catch (err) {
  record("the run reached its end", false, err.message);
} finally {
  await Promise.race([send("Browser.close"), sleep(3000)]);
  chrome.kill();
  server.close();
  server.closeAllConnections?.();
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may still hold a file; the system clears its temp folder */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
