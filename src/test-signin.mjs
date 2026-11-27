// Tests for signing in to GitHub from the static site: the relay of GitHub's
// device flow (tools/signin-worker/relay.js, a Cloudflare Worker), the
// page's choice of relay (src/host/signin.js), and the device-flow client
// (src/host/device-flow.js) run through the relay end to end.
//
// The relay stands between a page and github.com with a user's token
// passing through it, so what it refuses matters as much as what it
// relays: another origin reading an answer, another app's client id, a
// path or a field the flow does not have, a body of any size. The page's
// choice comes from a committed file keyed by hostname, never the URL,
// and takes no relay that is not HTTPS (or loopback, for a test).
//
// Run with: node src/test-signin.mjs

import { relay, PATHS } from "../tools/signin-worker/relay.js";
import { signinFor, SCOPE } from "./host/signin.js";
import { DeviceLogin } from "./host/device-flow.js";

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

const SITE = "https://prasadpatil25.github.io";
const ENV = { CLIENT_ID: "Ov23liAbCdEf123456", ALLOWED_ORIGINS: `${SITE}, https://other.example` };

/** github.com's two endpoints, as the device flow sees them; records what reached it. */
function fakeGitHub({ approveAfter = 1 } = {}) {
  const seen = [];
  let polls = 0;
  const doFetch = async (url, init) => {
    const fields = Object.fromEntries(new URLSearchParams(init.body));
    seen.push({ url, fields, headers: init.headers });
    if (url.endsWith("/login/device/code")) {
      return new Response(JSON.stringify({ device_code: "dc-1", user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device", expires_in: 900, interval: 1 }), { status: 200 });
    }
    polls++;
    return new Response(JSON.stringify(polls > approveAfter
      ? { access_token: "gho_token", token_type: "bearer", scope: "repo,workflow" }
      : { error: "authorization_pending" }), { status: 200 });
  };
  return { doFetch, seen };
}

const post = (path, fields, { origin = SITE, method = "POST", body } = {}) => new Request(`https://relay.example${path}`, {
  method,
  headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
  body: method === "POST" ? (body ?? new URLSearchParams(fields).toString()) : undefined
});

console.log("what the relay relays");
{
  const github = fakeGitHub();
  const answer = await relay(post("/login/device/code", { client_id: ENV.CLIENT_ID, scope: SCOPE }), ENV, github.doFetch);
  eq("a device code, for this app from the site", answer.status, 200);
  eq("to github.com's own endpoint", github.seen[0].url, "https://github.com/login/device/code");
  eq("asking for JSON", github.seen[0].headers.Accept, "application/json");
  eq("the site may read the answer", answer.headers.get("Access-Control-Allow-Origin"), SITE);
  eq("and the answer is GitHub's", (await answer.json()).user_code, "ABCD-1234");
  check("nothing caches it", answer.headers.get("Cache-Control") === "no-store");

  const extra = fakeGitHub();
  await relay(post("/login/oauth/access_token", { client_id: ENV.CLIENT_ID, device_code: "dc-1",
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_secret: "planted", redirect_uri: "https://evil.example" }), ENV, extra.doFetch);
  eq("only the flow's fields go on", Object.keys(extra.seen[0].fields).sort(), ["client_id", "device_code", "grant_type"]);

  const preflight = await relay(post("/login/device/code", {}, { method: "OPTIONS" }), ENV, fakeGitHub().doFetch);
  eq("a preflight from the site is answered", [preflight.status, preflight.headers.get("Access-Control-Allow-Methods")], [204, "POST, OPTIONS"]);
  check("both of the flow's paths, and only those", PATHS.size === 2);
}

console.log("what the relay refuses");
{
  const github = fakeGitHub();
  const refused = async (name, request, status, env = ENV) => {
    const answer = await relay(request, env, github.doFetch);
    check(name, answer.status === status, String(answer.status));
    return answer;
  };
  const other = await refused("another origin", post("/login/device/code", { client_id: ENV.CLIENT_ID }, { origin: "https://evil.example" }), 403);
  check("and it gets no CORS header, so its page cannot read even that", !other.headers.get("Access-Control-Allow-Origin"));
  await refused("a request with no origin (not a page)", post("/login/device/code", { client_id: ENV.CLIENT_ID }, { origin: "" }), 403);
  await refused("another app's client id", post("/login/device/code", { client_id: "Iv1.someone-else" }), 403);
  await refused("no client id", post("/login/device/code", { scope: "repo" }), 403);
  await refused("any other path", post("/login/oauth/authorize", { client_id: ENV.CLIENT_ID }), 404);
  await refused("the API", post("/user", { client_id: ENV.CLIENT_ID }), 404);
  await refused("a GET", post("/login/device/code", {}, { method: "GET" }), 405);
  await refused("a body past 2 KB", post("/login/device/code", {}, { body: `client_id=${ENV.CLIENT_ID}&scope=${"x".repeat(3000)}` }), 413);
  await refused("a relay with no client id configured", post("/login/device/code", { client_id: ENV.CLIENT_ID }), 500, { ALLOWED_ORIGINS: SITE });
  eq("none of those reached GitHub", github.seen.length, 0);
}

console.log("the page's choice of relay");
{
  const config = { github: {
    "prasadpatil25.github.io": { clientId: ENV.CLIENT_ID, relay: "https://rrd-signin.example.workers.dev/" },
    "plain.example": { clientId: ENV.CLIENT_ID, relay: "http://relay.example" },
    "localhost": { clientId: ENV.CLIENT_ID, relay: "http://localhost:8019/__relay" },
    "odd.example": { clientId: "no spaces allowed", relay: "https://r.example" },
    "query.example": { clientId: ENV.CLIENT_ID, relay: "https://r.example/?to=evil" }
  } };
  eq("the site's own", signinFor(config, "prasadpatil25.github.io"),
     { clientId: ENV.CLIENT_ID, relay: "https://rrd-signin.example.workers.dev", scope: "repo workflow" });
  eq("a hostname the file does not name: none (the bridge, if it runs)", signinFor(config, "example.com"), null);
  eq("plain HTTP is refused", signinFor(config, "plain.example"), null);
  eq("except on loopback, for a test", signinFor(config, "localhost")?.relay, "http://localhost:8019/__relay");
  eq("a client id that is not one", signinFor(config, "odd.example"), null);
  eq("a relay with a query", signinFor(config, "query.example"), null);
  eq("no file", signinFor(null, "prasadpatil25.github.io"), null);
  check("the scope covers the projects and the GitHub engine's workflow", SCOPE === "repo workflow");
}

console.log("a sign-in through the relay, end to end");
{
  const github = fakeGitHub({ approveAfter: 1 });
  // The page's fetch, as the browser makes it from the site's origin, to the relay.
  const pageFetch = (url, init) => relay(new Request(url, { ...init, headers: { ...init.headers, Origin: SITE } }), ENV, github.doFetch);
  let clock = 0;
  const login = new DeviceLogin({ clientId: ENV.CLIENT_ID, scope: SCOPE, base: "https://relay.example", fetch: pageFetch, now: () => clock });
  const started = await login.start();
  eq("the user gets a code to type at github.com", [started.userCode, started.verificationUri], ["ABCD-1234", "https://github.com/login/device"]);
  check("its handle is random hex (Web Crypto)", /^[0-9a-f]{32}$/.test(started.handle));
  clock += 1000;
  eq("not yet approved", (await login.poll(started.handle)).status, "pending");
  clock += 1000;
  const done = await login.poll(started.handle);
  eq("then the token", [done.status, done.token], ["done", "gho_token"]);
  eq("with the scope asked for", github.seen[0].fields.scope, "repo workflow");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failed: " + failures.join("; ")); process.exit(1); }
