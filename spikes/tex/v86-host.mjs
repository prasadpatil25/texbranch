// Where v86 should run: measured, before anyone moves it.
//
// TODOs.md item 11 proposed moving v86 into a Web Worker on the guess that
// Chrome runs the guest ~2x slower than Node because v86's JIT compiles
// WebAssembly synchronously on the main thread. It does not: libv86's
// codegen_finalize compiles each block with the async WebAssembly.instantiate.
// What a Worker could still change is contention (the page's own work on the
// thread v86 runs on) and a hidden tab's throttling (the machine lane syncs
// when the tab is hidden, and a compile can run there). So this times one
// workload (v86-host/workload.js: restore the saved machine, prepare it the
// way boot does, warm the engine, time round trips and pdflatex passes of a
// fixed document) on each host:
//
//   node            v86 in Node, the build scripts' host
//   main, worker    Chrome, v86 on the page's thread or in a dedicated Worker
//   *-hidden        the same with the tab behind another one
//   *-busy          the same with the page burning 10 ms of every 16 on its
//                   main thread, standing in for rendering and typing
//
// Chrome is launched per host, fresh, without the smoke test's
// --disable-background-timer-throttling and --disable-renderer-backgrounding,
// which would hide exactly what *-hidden measures. --headful runs a visible
// window instead of headless, where a hidden tab is a real background tab.
//
// Needs the TeX image and its saved state (spikes/tex/image/tex-disk.img,
// boot-state.zst) and Chrome (CHROME to override the path).
//   node spikes/tex/v86-host.mjs [--hosts=node,main,worker] [--rounds=2] [--headful]

import http from "node:http";
import { createRequire } from "node:module";
import { createReadStream, existsSync, readFileSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";

import { runWorkload, median } from "./v86-host/workload.js";
import { bootOptions } from "../../app/guest-image.js";
import { PROFILE } from "../../src/tex/profile.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const IMAGE = join(HERE, "image", "tex-disk.img");
const STATE = join(HERE, "image", "boot-state.zst");
const META = JSON.parse(readFileSync(join(HERE, "image", "image.json"), "utf8"));

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const HOSTS = arg("hosts", "node,main,worker,main-hidden,worker-hidden,main-busy,worker-busy").split(",");
const ROUNDS = Number(arg("rounds", "2"));
const PASSES = Number(arg("passes", "3"));
const HEADFUL = process.argv.includes("--headful");
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";

for (const path of [IMAGE, STATE]) {
  if (!existsSync(path)) throw new Error(`${path} is missing; build the TeX image first`);
}
if (!META.state || META.state.bytes !== statSync(STATE).size) {
  throw new Error("image.json's state does not describe boot-state.zst; run node spikes/tex/boot-state.mjs");
}

// ---------------------------------------------------------------- node host

async function nodeHost() {
  const require = createRequire(import.meta.url);
  const { V86 } = require("../../vendor/v86/libv86.js");
  const raw = zstdDecompressSync(readFileSync(STATE));
  const v86Options = {
    ...bootOptions({ root: ROOT, bios: join(ROOT, "spike-c", "bios") }),
    memory_size: PROFILE.ramMb * 1024 * 1024,
    hda: { url: IMAGE, size: META.bytes, async: true, fixed_chunk_size: PROFILE.chunkSize },
    initial_state: { buffer: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) }
  };
  delete v86Options.bzimage;
  delete v86Options.initrd;
  return runWorkload({ V86, v86Options, passes: PASSES, log: (line) => console.log(`      | ${line}`) });
}

// -------------------------------------------------------------- chrome host

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };

/** Static files with Range, the way serve.py serves them. */
function serve() {
  const server = http.createServer((req, res) => {
    try {
      const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
      const path = normalize(join(ROOT, url));
      if (!path.startsWith(ROOT) || !existsSync(path) || statSync(path).isDirectory()) { res.writeHead(404); return res.end(); }
      const size = statSync(path).size;
      const headers = { "content-type": TYPES[extname(path)] || "application/octet-stream", "accept-ranges": "bytes", "cache-control": "no-store" };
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
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One fresh Chrome, one bench page, one result. */
async function chromeHost(host, origin) {
  const [where, mode = ""] = host.split("-");
  const port = 9300 + Math.floor(Math.random() * 500);
  const profile = mkdtempSync(join(tmpdir(), "v86-host-"));
  const chrome = spawn(CHROME, [
    ...(HEADFUL ? [] : ["--headless=new"]),
    "--disable-gpu", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    "--window-size=1200,900", "--no-first-run", "--no-default-browser-check", "about:blank"
  ], { stdio: "ignore" });
  try {
    let targets = null;
    for (let i = 0; i < 100 && !targets; i++) {
      try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { await sleep(200); }
    }
    const target = targets && targets.find((t) => t.type === "page");
    if (!target) throw new Error("Chrome did not open its DevTools port");
    const cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    cdp.on("Runtime.consoleAPICalled", ({ args }) => {
      const text = args.map((a) => a.value ?? a.description ?? "").join(" ");
      if (text.startsWith("[bench]")) console.log(`      | ${text.slice(8)}`);
    });
    cdp.on("Runtime.exceptionThrown", ({ exceptionDetails: d }) =>
      console.log(`      | page error: ${(d.exception && d.exception.description) || d.text}`));
    await cdp.send("Page.navigate", { url: `${origin}/spikes/tex/v86-host/page.html` });
    await waitFor(cdp, "window.__bench && window.__bench.ready", 60000);

    if (mode === "hidden") {
      // Another tab in front: the bench tab becomes a background tab.
      const browser = await connect((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl);
      const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
      await browser.send("Target.activateTarget", { targetId });
      await sleep(1500);
      browser.close();
    }
    const visibility = await evaluate(cdp, "document.visibilityState");
    console.log(`      | tab is ${visibility}`);

    await evaluate(cdp, `window.__bench.start(${JSON.stringify({
      where, busy: mode === "busy", passes: PASSES,
      image: "/spikes/tex/image/tex-disk.img", state: "/spikes/tex/image/boot-state.zst",
      bytes: META.bytes, ramMb: PROFILE.ramMb, chunkSize: PROFILE.chunkSize
    })})`);
    await waitFor(cdp, "window.__bench.done", 30 * 60000, 2000);
    const outcome = await evaluate(cdp, "window.__bench.outcome");
    cdp.close();
    if (outcome.error) throw new Error(outcome.error);
    return outcome.result;
  } finally {
    chrome.kill();
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may still hold it */ }
  }
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  const handlers = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method && handlers.has(msg.method)) handlers.get(msg.method)(msg.params);
  });
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, (msg) => msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result));
      ws.send(JSON.stringify({ id, method, params }));
    }),
    on: (method, fn) => handlers.set(method, fn),
    close: () => ws.close()
  };
}

async function evaluate(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}

async function waitFor(cdp, expression, timeoutMs, pollMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, `!!(${expression})`)) return;
    await sleep(pollMs);
  }
  throw new Error(`timed out waiting for ${expression}`);
}

// --------------------------------------------------------------------- main

const server = HOSTS.some((h) => h !== "node") ? await serve() : null;
const origin = server ? `http://127.0.0.1:${server.address().port}` : null;
const runs = [];
console.log(`v86 host comparison: ${HOSTS.join(", ")}; ${ROUNDS} round(s), ${PASSES} passes each` +
  (HOSTS.some((h) => h !== "node") ? (HEADFUL ? "; Chrome headful" : "; Chrome headless") : ""));
// Rounds interleave the hosts, so a slow minute on this machine lands on all
// of them rather than on whichever ran then.
for (let round = 1; round <= ROUNDS; round++) {
  for (const host of HOSTS) {
    console.log(`\n${host}, round ${round}`);
    try {
      const result = host === "node" ? await nodeHost() : await chromeHost(host, origin);
      runs.push({ host, round, ...result });
    } catch (err) {
      console.log(`      | FAILED: ${err.message}`);
      runs.push({ host, round, error: err.message });
    }
  }
}
server?.close();

const s = (ms) => (ms / 1000).toFixed(1);
console.log("\nsummary (medians over rounds; passes are each run's median pass)");
console.log("host            restore   setup    warm   trip ms   pass s   visibility");
for (const host of HOSTS) {
  const ok = runs.filter((r) => r.host === host && !r.error);
  if (!ok.length) { console.log(`${host.padEnd(15)} failed`); continue; }
  const m = (pick) => median(ok.map(pick));
  console.log(
    `${host.padEnd(15)} ${s(m((r) => r.restoreMs)).padStart(7)} ${s(m((r) => r.setupMs)).padStart(7)} ` +
    `${s(m((r) => r.warmMs)).padStart(7)} ${m((r) => median(r.tripMs)).toFixed(0).padStart(9)} ` +
    `${s(m((r) => median(r.passMs))).padStart(8)}   ${[...new Set(ok.flatMap((r) => r.visibility))].join("/")}`
  );
}
console.log("\nraw: " + JSON.stringify(runs.map((r) => ({
  host: r.host, round: r.round, error: r.error,
  passMs: r.passMs?.map(Math.round), tripMedianMs: r.tripMs ? Math.round(median(r.tripMs)) : undefined
}))));
process.exit(0);
