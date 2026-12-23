// Tests for a renewal that outlives its page (src/host/exchange.js and the
// service worker around it, src/host/renew-sw.js).
//
// A refresh token is spent when GitHub reads the renewal, and the new pair
// is in the answer alone. A page left in between lost it, and the next page,
// with the spent token, was signed out. The first section replays that with
// no service worker, against a relay that answers as GitHub does (a refresh
// token works once), and the next ones the same with the worker's own
// script. A page is played by its renewer, and leaving it by never letting
// that renewer write to the browser's storage.
//
// Run with: node src/test-host-exchange.mjs

import { githubAppRenewer } from "./host/session.js";
import { Exchanges, renewalWorker } from "./host/exchange.js";
import { readAuth, writeAuth } from "./tex/projects.js";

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
const caught = async (promise) => { try { await promise; return null; } catch (err) { return err; } };
const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

class Store {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
}

const HOUR = 3600e3;
const signin = { relay: "https://relay.example", app: { clientId: "Iv23app" } };
const locks = { request: async (name, fn) => fn() };
let clock = 0;

/** GitHub behind the relay: a refresh token works once. `hold()` keeps its answers back. */
function github() {
  const live = new Set(["ghr_0"]);
  const it = { asked: [], issued: 0, gate: null, broken: null };
  it.hold = () => { let release; it.gate = new Promise((r) => { release = r; }); return () => { it.gate = null; release(); }; };
  it.fetch = async (url, init) => {
    const refresh = new URLSearchParams(init.body).get("refresh_token");
    it.asked.push(refresh);
    if (it.broken) return it.broken();
    const known = live.delete(refresh);
    let body = { error: "bad_refresh_token" };
    if (known) {
      it.issued += 1;
      live.add(`ghr_${it.issued}`);
      body = { access_token: `ghu_${it.issued}`, refresh_token: `ghr_${it.issued}`, expires_in: 28800, refresh_token_expires_in: 15897600 };
    }
    if (it.gate) await it.gate;
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return it;
}

/** This browser's storage, signed in, its token about to expire. */
function browser({ remember = true } = {}) {
  const stores = { session: new Store(), local: new Store() };
  writeAuth(stores, { kind: "github", token: "ghu_0", repo: "me/papers", login: "me", remember,
    app: true, refresh: "ghr_0", expiresAt: clock + 60e3, refreshExpiresAt: clock + 180 * 24 * HOUR });
  return stores;
}

/** A page's renewer. Once `left`, nothing it does reaches the browser's storage. */
function page(stores, { fetchImpl, worker }) {
  const it = { left: false };
  const gone = () => new Promise(() => {});
  const own = {
    exchange: async (request) => { const result = await worker.exchange(request); return it.left ? gone() : result; },
    taken: (refresh) => { if (!it.left) worker.taken(refresh); }
  };
  it.renew = githubAppRenewer({ signin, stores, readAuth, locks, worker: own, now: () => clock,
    fetchImpl: async (...args) => { const response = await fetchImpl(...args); return it.left ? gone() : response; },
    writeAuth: (...args) => { if (!it.left) writeAuth(...args); } });
  return it;
}

/**
 * A service worker as the browser runs renew-sw.js: its own script, messages
 * delivered as copies, whoever sent them still there or not. `stop()` is the
 * browser stopping an idle one: its memory goes, what it stored stays.
 */
const listeners = [];
Object.defineProperty(globalThis, "self", { configurable: true, value: { addEventListener: (type, fn) => listeners.push(fn) } });
await import("./host/renew-sw.js");
delete globalThis.self;
const script = listeners[0];

function serviceWorker() {
  const it = { registered: [], waits: [] };
  const active = { state: "activated", postMessage(data, ports = []) {
    const copy = structuredClone(data);
    setTimeout(() => script({ data: copy, ports, waitUntil: (p) => it.waits.push(p) }), 0);
  } };
  it.api = {
    register: async (url, options) => { it.registered.push([String(url), options]); return { active }; },
    getRegistration: async () => ({ active })
  };
  return it;
}

console.log("without a service worker: the sign-out this is about");
{
  const hub = github();
  const stores = browser();
  const none = renewalWorker({ serviceWorker: undefined });
  const release = hub.hold();
  const first = page(stores, { fetchImpl: hub.fetch, worker: none });
  first.renew({ token: "ghu_0" });
  await settle();
  first.left = true;
  release();
  await settle();
  const err = await caught(page(stores, { fetchImpl: hub.fetch, worker: none }).renew({ token: "ghu_0" }));
  check("a page left during a renewal takes the new pair with it, and the next is refused",
    !!err && err.signedOut === true && err.code === "bad_refresh_token", err && err.message);
  await none.forget();
  eq("and a browser without service workers renews as before",
     (await page(browser(), { fetchImpl: github().fetch, worker: none }).renew({ token: "ghu_0" })).token, "ghu_1");
}

console.log("through the service worker's own script");
{
  const hub = github();
  globalThis.fetch = hub.fetch;
  const sw = serviceWorker();
  const worker = renewalWorker({ serviceWorker: sw.api, url: new URL("https://site.example/src/host/renew-sw.js") });
  const direct = async () => { throw new Error("the page asked the relay itself"); };
  const stores = browser({ remember: false });
  const release = hub.hold();
  const first = page(stores, { fetchImpl: direct, worker });
  first.renew({ token: "ghu_0" });
  await settle();
  eq("it is registered as a module, for its own folder", sw.registered, [["https://site.example/src/host/renew-sw.js", { type: "module" }]]);
  first.left = true;
  const second = page(stores, { fetchImpl: direct, worker }).renew({ token: "ghu_0" });   // opened while the answer is still out
  await settle();
  release();
  eq("the next page joins the renewal the last one left behind, GitHub asked once",
     [(await second).token, hub.asked], ["ghu_1", ["ghr_0"]]);
  eq("and the browser holds the new pair", [readAuth(stores).token, readAuth(stores).refresh], ["ghu_1", "ghr_1"]);
  await settle();
  let ended = false;
  Promise.all(sw.waits).then(() => { ended = true; });
  await settle();
  check("once taken, nothing keeps the worker running", ended);
  await page(stores, { fetchImpl: direct, worker }).renew({ token: "ghu_1", force: true });
  eq("a later renewal is one of its own", hub.asked, ["ghr_0", "ghr_1"]);

  // Left with the answer already in: it waits for whoever asks next.
  const again = page(stores, { fetchImpl: direct, worker });
  const hold = hub.hold();
  again.renew({ token: "ghu_2", force: true });
  await settle();
  again.left = true;
  hold();
  await settle();
  eq("an answer that came to nobody waits for the next page",
     [(await page(stores, { fetchImpl: direct, worker }).renew({ token: "ghu_2", force: true })).token, hub.asked.length], ["ghu_3", 3]);

  hub.broken = () => { throw new TypeError("Failed to fetch"); };
  const offline = await caught(page(stores, { fetchImpl: direct, worker }).renew({ token: "ghu_3", force: true }));
  check("a relay that cannot be reached is a failed request, not a sign-in that is over",
    !!offline && !offline.signedOut && /Failed to fetch/.test(offline.message), offline && offline.message);
  hub.broken = null;
  eq("and the next try asks again", (await page(stores, { fetchImpl: direct, worker }).renew({ token: "ghu_3", force: true })).token, "ghu_4");
}

console.log("a worker that cannot be had, or does not answer");
{
  const hub = github();
  const refusing = renewalWorker({ serviceWorker: { register: async () => { throw new TypeError("module service workers are not supported"); } } });
  eq("a registration refused: the page asks the relay itself",
     (await page(browser(), { fetchImpl: hub.fetch, worker: refusing }).renew({ token: "ghu_0" })).token, "ghu_1");
  const installing = { state: "installing", addEventListener() {}, removeEventListener() {}, postMessage() {} };
  const stuck = renewalWorker({ serviceWorker: { register: async () => ({ installing }) }, start: 20 });
  eq("so it does for one that never starts", await stuck.exchange({ refresh: "ghr_x" }), null);
  const looks = [];
  const starting = { state: "installing", addEventListener: (_, fn) => looks.push(fn), removeEventListener() {},
    postMessage(data, [port]) { port.postMessage({ result: { status: 200, answer: {}, at: 1 } }); } };
  const first = renewalWorker({ serviceWorker: { register: async () => ({ installing: starting }) } }).exchange({ refresh: "ghr_x" });
  await settle();
  starting.state = "activated";
  looks.forEach((fn) => fn());
  eq("a first visit's worker is waited for while it starts", (await first).at, 1);
  const silent = renewalWorker({ serviceWorker: { register: async () => ({ active: { postMessage() {} } }) }, wait: 20 });
  const quiet = await caught(page(browser(), { fetchImpl: hub.fetch, worker: silent }).renew({ token: "ghu_0" }));
  check("one that was asked and says nothing is an error, the relay not asked a second time",
    !!quiet && !quiet.signedOut && hub.asked.length === 1, quiet && quiet.message);
}

console.log("what waits, and where (Exchanges)");
{
  const kept = new Map();
  const store = { get: async (k) => kept.get(k), put: async (k, v) => { kept.clear(); kept.set(k, structuredClone(v)); },
    remove: async (k) => { kept.delete(k); }, clear: async () => { kept.clear(); } };
  const make = (hub) => new Exchanges({ store, fetchImpl: hub.fetch, now: () => clock });
  const ask = (refresh, keep = true) => ({ url: "https://relay.example/x", client: "c", refresh, keep });

  let hub = github();
  let worker = make(hub);
  await worker.exchange(ask("ghr_0", false));
  eq("a tab's own sign-in is not written down", kept.size, 0);

  hub = github();
  worker = make(hub);
  await worker.exchange(ask("ghr_0"));
  check("one kept in the browser is, under a digest and not the refresh token",
    kept.size === 1 && /^[0-9a-f]{64}$/.test([...kept.keys()][0]), [...kept.keys()].join());
  // The browser closed, and opened again the next day: the token the answer
  // carries has expired, its refresh token has not.
  const stores = browser();
  clock += 24 * HOUR;
  worker = make(hub);
  const next = await page(stores, { fetchImpl: hub.fetch,
    worker: { exchange: (r) => worker.exchange(r), taken: (r) => worker.taken(r) } }).renew({ token: "ghu_0" });
  await settle();
  eq("a day later it is taken, and its expired token renewed with its refresh token",
     [next.token, next.expiresAt, hub.asked, readAuth(stores).refresh], ["ghu_2", clock + 8 * HOUR, ["ghr_0", "ghr_1"], "ghr_2"]);
  eq("and nothing is left waiting", kept.size, 0);

  hub = github();
  worker = make(hub);
  const release = hub.hold();
  const out = worker.exchange(ask("ghr_0"));
  await settle();
  await worker.forget();
  release();
  await out;
  eq("signing out drops a renewal still on its way", [kept.size, worker.entries.size], [0, 0]);

  hub = github();
  worker = new Exchanges({ store: { get: async () => { throw new Error("no storage"); }, put: async () => { throw new Error("no storage"); },
    remove: async () => { throw new Error("no storage"); }, clear: async () => { throw new Error("no storage"); } }, fetchImpl: hub.fetch, now: () => clock });
  eq("a store that fails costs the copy, not the renewal", (await worker.exchange(ask("ghr_0"))).answer.access_token, "ghu_1");
  await worker.taken("ghr_0");
  await worker.forget();

  hub = github();
  worker = make(hub);
  await worker.exchange(ask("ghr_spent"));
  eq("a refusal is not kept", [kept.size, worker.entries.size], [0, 0]);
}

console.log("only GitHub's refusal ends a sign-in");
{
  const none = renewalWorker({ serviceWorker: undefined });
  for (const [what, answer] of [
    ["a gateway's 502 page", () => new Response("<html>Bad gateway</html>", { status: 502 })],
    ["a rate limit", () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 })]
  ]) {
    const hub = github();
    hub.broken = answer;
    const stores = browser();
    const err = await caught(page(stores, { fetchImpl: hub.fetch, worker: none }).renew({ token: "ghu_0" }));
    check(`${what} is a failure to try again`, !!err && !err.signedOut && /tried again/.test(err.message), err && err.message);
    hub.broken = null;
    eq("and the next try renews", (await page(stores, { fetchImpl: hub.fetch, worker: none }).renew({ token: "ghu_0" })).token, "ghu_1");
  }
  // An answer with no refresh token (an app that stopped expiring tokens) is
  // not renewed again with the one just spent.
  const hub = github();
  hub.broken = () => new Response(JSON.stringify({ access_token: "ghu_forever" }), { status: 200 });
  const stores = browser();
  clock += 9 * HOUR;
  eq("an answer without a refresh token is taken as it is",
     [(await page(stores, { fetchImpl: hub.fetch, worker: none }).renew({ token: "ghu_0" })).token, hub.asked.length], ["ghu_forever", 1]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
