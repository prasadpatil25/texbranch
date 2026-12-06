// Tests for renewing an expiring token in the host adapter
// (src/host/adapter.js renewToken()) and across tabs (src/host/session.js).
//
// A GitHub App's user token expires after 8 hours, and an editor can be open
// for longer. Every request goes through the adapter, so it renews there:
// shortly before the token expires, and once when the host answers 401. Two
// requests must not renew twice (a refresh token works once), a second 401
// must not loop, and a host whose token does not expire must behave as
// before. Across tabs, the renewer must take another tab's fresher token
// rather than spend a refresh token that tab already spent.
//
// Two tabs that each keep the sign-in in their own sessionStorage ("Keep me
// signed in" unticked, a project opened in a new tab) cannot read each
// other's renewal: the second tab's refresh token was already spent, and
// GitHub refused it (bad_refresh_token), signing it out. They share the
// renewal over a channel instead (signinPeers()).
//
// Run with: node src/test-host-renew.mjs

import { GitHubHost } from "./host/github.js";
import { githubAppRenewer, appFields, signinPeers, RENEW_LOCK, AUTH_CHANNEL } from "./host/session.js";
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
async function rejects(name, fn, test) {
  try { await fn(); check(name, false, "did not throw"); }
  catch (err) { check(name, test(err), err.message); }
}

/** fetch, as the adapter calls it: answers by the token it was sent. */
function stubFetch(answer) {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const token = (init.headers.Authorization || "").replace(/^Bearer /, "");
    sent.push(token);
    const [status, body] = answer(token, url);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  return sent;
}

console.log("the adapter renews a token that expires");
{
  let clock = 1_000_000;
  const renewals = [];
  const host = (opts) => new GitHubHost({ token: "ghu_old", owner: "me", repo: "papers", now: () => clock,
    renew: async ({ token, force }) => { renewals.push({ token, force }); return { token: `ghu_${renewals.length + 1}`, expiresAt: clock + 8 * 3600e3 }; },
    ...opts });

  const sent = stubFetch(() => [200, { login: "me" }]);
  const soon = host({ expiresAt: clock + 60e3 });
  await soon.account();
  eq("a token about to expire is renewed before the request", [renewals.length, sent.at(-1)], [1, "ghu_2"]);
  await soon.account();
  eq("and not again while the new one has time", renewals.length, 1);

  renewals.length = 0;
  const later = host({ expiresAt: clock + 3600e3 });
  await later.account();
  eq("a token with time left is not renewed", [renewals.length, sent.at(-1)], [0, "ghu_old"]);

  renewals.length = 0;
  const rejected = stubFetch((token) => token === "ghu_old" ? [401, { message: "Bad credentials" }] : [200, { login: "me" }]);
  const revoked = host({ expiresAt: clock + 3600e3 });
  eq("a 401 renews the token and asks again, once", [await revoked.account(), rejected, renewals.map((r) => r.force)],
     [{ login: "me", name: "" }, ["ghu_old", "ghu_2"], [true]]);

  renewals.length = 0;
  stubFetch(() => [401, { message: "Bad credentials" }]);
  await rejects("a second 401 is the answer, not a loop", () => host({ expiresAt: clock + 3600e3 }).account(),
    (err) => err.status === 401 && renewals.length === 1);

  renewals.length = 0;
  stubFetch(() => [200, {}]);
  const shared = host({ expiresAt: clock + 10e3 });
  let release;
  shared.renew = async () => { renewals.push(1); await new Promise((r) => { release = r; }); return { token: "ghu_shared", expiresAt: clock + 8 * 3600e3 }; };
  const both = Promise.all([shared.request("GET", "/a"), shared.request("GET", "/b")]);
  await new Promise((r) => setTimeout(r, 10));
  release();
  await both;
  eq("two requests that need it share one renewal (a refresh token works once)", renewals.length, 1);

  renewals.length = 0;
  stubFetch(() => [200, {}]);
  const brief = host({ expiresAt: clock + 10e3, renew: async () => { renewals.push(1); return { token: `ghu_b${renewals.length}`, expiresAt: clock + 40e3 }; } });
  await brief.request("GET", "/a");
  await brief.request("GET", "/b");
  await brief.request("GET", "/c");
  eq("a token that lives less than the margin is not renewed before every request", renewals.length, 1);
  clock += 25e3;
  await brief.request("GET", "/d");
  eq("but is past half its life", renewals.length, 2);

  const sentPlain = stubFetch(() => [401, { message: "Bad credentials" }]);
  await rejects("a host whose token does not expire answers a 401 as before",
    () => new GitHubHost({ token: "gho_x", owner: "me", repo: "papers" }).account(),
    (err) => err.status === 401 && sentPlain.length === 1);

  stubFetch(() => [200, {}]);
  const failing = host({ expiresAt: clock + 10e3, renew: async () => { throw Object.assign(new Error("sign in again"), { signedOut: true }); } });
  await rejects("a renewal that fails is the request's failure, said plainly", () => failing.account(), (err) => err.signedOut === true);
}

console.log("a GitHub App's repositories are where it is installed");
{
  // Shaped as github.com answered a GitHub App's token: /user/repos lists
  // every repository the user can reach (16), the installation one.
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    const body = path === "/user/repos"
      ? Array.from({ length: 3 }, (_, i) => ({ full_name: `me/other-${i}`, permissions: { push: true } }))
      : path === "/user/installations"
        ? { total_count: 1, installations: [{ id: 7, account: { login: "me" }, repository_selection: "selected" }] }
        : path === "/user/installations/7/repositories"
          ? { total_count: 2, repositories: [
              { full_name: "me/papers", private: true, permissions: { push: true }, pushed_at: "2026-11-01T00:00:00Z" },
              { full_name: "team/shared", private: false, permissions: { push: false }, pushed_at: "2026-11-20T00:00:00Z" }] }
          : { message: "Not Found" };
    return new Response(JSON.stringify(body), { status: body.message ? 404 : 200 });
  };
  const host = new GitHubHost({ token: "ghu_x", account: true });
  eq("an app sign-in lists the installation's repositories, newest first, with the user's own access",
     await host.repositories({ installed: true }),
     [{ fullName: "team/shared", private: false, visibility: "public", canWrite: false, when: "2026-11-20T00:00:00Z" },
      { fullName: "me/papers", private: true, visibility: "private", canWrite: true, when: "2026-11-01T00:00:00Z" }]);
  eq("not every repository the user can reach, as /user/repos answers",
     (await host.repositories()).map((r) => r.fullName), ["me/other-0", "me/other-1", "me/other-2"]);
}

console.log("renewing across tabs (src/host/session.js)");
{
  class Store {
    constructor() { this.map = new Map(); }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
  }
  let clock = 5_000_000;
  const stores = { session: new Store(), local: new Store() };
  const signin = { relay: "https://relay.example", app: { clientId: "Iv23app" } };
  const asked = [];
  const relayFetch = async (url, init) => {
    asked.push({ url, fields: Object.fromEntries(new URLSearchParams(init.body)) });
    const n = asked.length;
    return new Response(JSON.stringify({ access_token: `ghu_r${n}`, refresh_token: `ghr_r${n}`, expires_in: 28800, refresh_token_expires_in: 15897600 }), { status: 200 });
  };
  const lockNames = [];
  const locks = { request: async (name, fn) => { lockNames.push(name); return fn(); } };
  writeAuth(stores, { kind: "github", token: "ghu_0", repo: "me/papers", login: "me", remember: true,
    app: true, refresh: "ghr_0", expiresAt: clock + 60e3, refreshExpiresAt: clock + 100 * 86400e3 });
  const renew = githubAppRenewer({ signin, stores, readAuth, writeAuth, fetchImpl: relayFetch, locks, now: () => clock });

  const next = await renew({ token: "ghu_0" });
  eq("it asks the relay with the app's client and the refresh token",
     [asked[0].url, asked[0].fields], ["https://relay.example/login/oauth/access_token",
       { client_id: "Iv23app", grant_type: "refresh_token", refresh_token: "ghr_0" }]);
  eq("and answers the new token and when it expires", next, { token: "ghu_r1", expiresAt: clock + 28800e3 });
  const stored = readAuth(stores);
  eq("the browser keeps the new token and the new refresh token, the rest as it was",
     [stored.token, stored.refresh, stored.repo, stored.remember, stored.refreshExpiresAt],
     ["ghu_r1", "ghr_r1", "me/papers", true, clock + 15897600e3]);
  eq("under one lock for every tab of the site", lockNames, [RENEW_LOCK]);

  const fromOtherTab = await renew({ token: "ghu_0" });
  eq("a tab still holding the old token takes the one another tab renewed, spending nothing",
     [fromOtherTab.token, asked.length], ["ghu_r1", 1]);

  await renew({ token: "ghu_r1", force: true });
  eq("a forced renewal (after a 401) renews even a token with time left", [asked.length, readAuth(stores).token], [2, "ghu_r2"]);

  const badFetch = async () => new Response(JSON.stringify({ error: "bad_refresh_token" }), { status: 200 });
  await rejects("a refresh token GitHub refuses means signing in again",
    () => githubAppRenewer({ signin, stores, readAuth, writeAuth, fetchImpl: badFetch, locks, now: () => clock })({ token: "ghu_r2", force: true }),
    (err) => err.signedOut === true && /sign in again/i.test(err.message));
  clock += 200 * 86400e3;
  await rejects("so does one past its own expiry, without asking", () => renew({ token: "ghu_r2", force: true }),
    (err) => err.signedOut === true && asked.length === 2);

  eq("an exchange's answer as the stored sign-in's fields, the GitHub App's",
     appFields({ access_token: "ghu_a", refresh_token: "ghr_a", expires_in: 100, refresh_token_expires_in: 1000 }, 0, true),
     { app: true, refresh: "ghr_a", expiresAt: 100e3, refreshExpiresAt: 1000e3 });
  // Measured on the live site: the OAuth App's answer carried a refresh token,
  // was taken for the GitHub App, and its token was sent to /user/installations (403).
  eq("an OAuth App's answer with a refresh token expires, and is not the GitHub App",
     appFields({ access_token: "gho_a", refresh_token: "ghr_o", expires_in: 100 }, 0, false),
     { refresh: "ghr_o", expiresAt: 100e3, refreshExpiresAt: 0 });
  eq("an answer without a refresh token adds nothing but who signed in",
     [appFields({ access_token: "gho_a" }, 0), appFields({ access_token: "ghu_a" }, 0, true)], [{}, { app: true }]);

  // An expiring OAuth App sign-in is renewed through the OAuth App's client.
  const oauthStores = { session: new Store(), local: new Store() };
  writeAuth(oauthStores, { kind: "github", token: "gho_0", remember: true, refresh: "ghr_o0", expiresAt: clock + 10e3, refreshExpiresAt: clock + 100 * 86400e3 });
  const oauthAsked = [];
  const oauthFetch = async (url, init) => { oauthAsked.push(Object.fromEntries(new URLSearchParams(init.body)));
    return new Response(JSON.stringify({ access_token: "gho_1", refresh_token: "ghr_o1", expires_in: 28800 }), { status: 200 }); };
  const renewed = await githubAppRenewer({ signin: { ...signin, clientId: "Ov23oauth" }, stores: oauthStores, readAuth, writeAuth,
    fetchImpl: oauthFetch, locks, now: () => clock })({ token: "gho_0", force: true });
  eq("an expiring OAuth App sign-in renews through the OAuth App's client, and stays one",
     [oauthAsked[0]?.client_id, renewed.token, readAuth(oauthStores).app], ["Ov23oauth", "gho_1", undefined]);
}

console.log("tabs that each keep their own copy of the sign-in share a renewal");
{
  class Store {
    constructor() { this.map = new Map(); }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
  }
  // BroadcastChannel as the browser has it: every other channel of the name
  // gets a copy of the message, later, never the sender.
  const open = new Set();
  class Channel {
    constructor(name) { this.name = name; this.onmessage = null; open.add(this); }
    postMessage(data) {
      const copy = structuredClone(data);
      for (const other of open) {
        if (other !== this && other.name === this.name) setTimeout(() => other.onmessage && other.onmessage({ data: copy }), 0);
      }
    }
    close() { open.delete(this); }
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  // The relay as GitHub answers: a refresh token works once.
  let clock = 9_000_000;
  let issued = 0;
  const live = new Set(["ghr_0"]);
  const relay = [];
  const relayFetch = async (url, init) => {
    const { refresh_token: refresh } = Object.fromEntries(new URLSearchParams(init.body));
    relay.push(refresh);
    if (!live.delete(refresh)) return new Response(JSON.stringify({ error: "bad_refresh_token" }), { status: 200 });
    issued += 1;
    live.add(`ghr_${issued}`);
    return new Response(JSON.stringify({ access_token: `ghu_${issued}`, refresh_token: `ghr_${issued}`,
      expires_in: 28800, refresh_token_expires_in: 15897600 }), { status: 200 });
  };
  const signin = { relay: "https://relay.example", app: { clientId: "Iv23app" } };
  const locks = { request: async (name, fn) => fn() };
  const signedIn = { kind: "github", token: "ghu_0", repo: "me/papers", login: "me", remember: false,
    app: true, refresh: "ghr_0", expiresAt: clock + 60e3, refreshExpiresAt: clock + 100 * 86400e3 };
  const tab = ({ peers = true, wait } = {}) => {
    const stores = { session: new Store(), local: new Store() };
    writeAuth(stores, signedIn);
    const own = peers ? signinPeers({ stores, readAuth, writeAuth, Channel, wait }) : null;
    return { stores, peers: own,
      renew: githubAppRenewer({ signin, stores, readAuth, writeAuth, fetchImpl: relayFetch, locks, now: () => clock, peers: own }) };
  };

  // As it was: no channel, and the second tab's refresh token is spent.
  {
    const a = tab({ peers: false });
    const b = tab({ peers: false });
    await a.renew({ token: "ghu_0", force: true });
    await rejects("without the channel, the second tab is signed out by a refresh token the first spent",
      () => b.renew({ token: "ghu_0", force: true }), (err) => err.signedOut === true && err.code === "bad_refresh_token");
  }

  live.clear(); live.add("ghr_0"); issued = 0; relay.length = 0;
  const a = tab();
  const b = tab();
  eq("each tab listens on the site's channel", [...open].map((c) => c.name), [AUTH_CHANNEL, AUTH_CHANNEL]);
  await a.renew({ token: "ghu_0", force: true });
  await settle();
  const kept = readAuth(b.stores);
  eq("a renewal is announced, and the other tab keeps the new pair in its own store, its own choices as they were",
     [kept.token, kept.refresh, kept.repo, kept.remember], ["ghu_1", "ghr_1", "me/papers", false]);
  const taken = await b.renew({ token: "ghu_0" });
  eq("so its next renewal takes that token, spending nothing", [taken.token, relay.length], ["ghu_1", 1]);

  // A tab that missed the announcement (made after it, or asleep) asks.
  const late = tab();
  const answered = await late.renew({ token: "ghu_0", force: true });
  eq("a tab whose refresh token was spent asks the others, and takes their newer pair",
     [answered.token, readAuth(late.stores).refresh, relay.length], ["ghu_1", "ghr_1", 2]);
  const heard = [];
  const listener = new Channel(AUTH_CHANNEL);
  listener.onmessage = ({ data }) => heard.push(data);
  const quiet = tab();
  await quiet.renew({ token: "ghu_0", force: true });
  await settle();
  const question = heard.find((m) => m.type === "ask");
  check("the question names the account and its refresh token, never the asker's access token",
     !!question && question.auth.login === "me" && question.auth.refresh === "ghr_0" && !("token" in question.auth), JSON.stringify(question));
  const answers = heard.filter((m) => m.type === "answer");
  check("and is answered only with a newer pair of the same account",
     answers.length > 0 && answers.every((m) => m.auth.login === "me" && m.auth.refresh === "ghr_1"), JSON.stringify(answers));
  listener.close();

  // The newer pair about to expire too: renewed with the other tab's refresh token.
  clock += 8 * 3600e3;
  const stale = tab();
  const renewed = await stale.renew({ token: "ghu_0", force: true });
  eq("a pair from another tab that is about to expire is renewed with its refresh token",
     [renewed.token, relay.slice(-2)], ["ghu_2", ["ghr_0", "ghr_1"]]);

  // Another account's tab does not answer, and nobody else is open.
  for (const c of [...open]) c.close();
  const stranger = { session: new Store(), local: new Store() };
  writeAuth(stranger, { ...signedIn, login: "someone-else", refresh: "ghr_2", expiresAt: clock + 9e6 });
  signinPeers({ stores: stranger, readAuth, writeAuth, Channel, wait: 20 });
  const alone = tab({ wait: 20 });
  let refused = null;
  try { await alone.renew({ token: "ghu_0", force: true }); } catch (err) { refused = err; }
  check("with no tab of the same account to answer, a refused refresh token is a sign-in to make again",
     !!refused && refused.signedOut === true && /sign in again/i.test(refused.message), refused && refused.message);
  eq("said in plain words, GitHub's code kept apart",
     [!!refused && refused.message.includes("bad_refresh_token"), refused && refused.code], [false, "bad_refresh_token"]);
  for (const c of [...open]) c.close();
  eq("without BroadcastChannel there are no peers, and renewing works as before",
     signinPeers({ stores: stranger, readAuth, writeAuth, Channel: null }), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
