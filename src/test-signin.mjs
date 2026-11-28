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
     { clientId: ENV.CLIENT_ID, relay: "https://rrd-signin.example.workers.dev", scope: "repo workflow",
       web: false, authorize: "https://github.com/login/oauth/authorize", app: null });
  {
    const withApp = { github: { "a.example": { clientId: ENV.CLIENT_ID, relay: "https://r.example", web: true,
      app: { clientId: "Iv23liPp6U07wzZpQk6h", slug: "texbranch" } },
      "b.example": { clientId: ENV.CLIENT_ID, relay: "https://r.example", app: { clientId: "Iv23x", slug: "Bad Slug" } } } };
    eq("a GitHub App the entry names, with where to install it", signinFor(withApp, "a.example").app,
       { clientId: "Iv23liPp6U07wzZpQk6h", slug: "texbranch", install: "https://github.com/apps/texbranch/installations/new" });
    eq("a malformed one is no app (the OAuth App still signs in)", [signinFor(withApp, "b.example").app, signinFor(withApp, "b.example").clientId],
       [null, ENV.CLIENT_ID]);
  }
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

console.log("the web flow: GitHub's own sign-in page, the relay holding the secret");
{
  const SECRET = "the-apps-client-secret";
  const WEB = { ...ENV, CLIENT_SECRET: SECRET };
  const back = SITE + "/texbranch/app/projects.html";
  const verifier = "v".repeat(43);
  const exchange = { client_id: ENV.CLIENT_ID, code: "c0de", redirect_uri: back, code_verifier: verifier };
  const seen = [];
  const github = async (url, init) => {
    seen.push({ url, fields: Object.fromEntries(new URLSearchParams(init.body)) });
    return new Response(JSON.stringify({ access_token: "gho_web", token_type: "bearer", scope: "repo,workflow" }), { status: 200 });
  };
  const ok = await relay(post("/login/oauth/access_token", exchange), WEB, github);
  eq("a code is exchanged for the page", [ok.status, (await ok.json()).access_token], [200, "gho_web"]);
  eq("with the secret added by the relay, the verifier and the return address passed on",
     seen[0]?.fields, { client_id: ENV.CLIENT_ID, code: "c0de", redirect_uri: back, code_verifier: verifier,
       grant_type: "authorization_code", client_secret: SECRET });
  check("and the secret is not in the answer", !JSON.stringify(seen).includes(SECRET) || !(await (await relay(post("/login/oauth/access_token", exchange), WEB, github)).text()).includes(SECRET));
  seen.length = 0;
  const refused = async (fields, env = WEB) => {
    const r = await relay(post("/login/oauth/access_token", fields), env, github);
    return [r.status, (await r.json()).error];
  };
  eq("without a secret, the web flow is not configured", await refused(exchange, ENV), [501, "web_flow_not_configured"]);
  eq("no verifier: no exchange (a stolen code is useless without it)", await refused({ ...exchange, code_verifier: "" }), [400, "pkce_required"]);
  eq("a verifier too short", await refused({ ...exchange, code_verifier: "short" }), [400, "pkce_required"]);
  eq("a return address on another origin", await refused({ ...exchange, redirect_uri: "https://evil.example/cb" }), [400, "redirect_not_allowed"]);
  eq("no return address", await refused({ ...exchange, redirect_uri: "" }), [400, "redirect_not_allowed"]);
  eq("another app's client id", await refused({ ...exchange, client_id: "someone-else" }), [403, "client_not_allowed"]);
  eq("none of them reached GitHub", seen.length, 0);
  const foreign = await relay(post("/login/oauth/access_token", exchange, { origin: "https://evil.example" }), WEB, github);
  eq("and another origin is refused before anything", foreign.status, 403);

  // The device flow never carries the web flow's fields, nor the secret.
  await relay(post("/login/oauth/access_token", { client_id: ENV.CLIENT_ID, device_code: "dc-1",
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", redirect_uri: back, code_verifier: verifier }), WEB, github);
  eq("a device-flow poll is relayed as one, the secret never added",
     seen[0]?.fields, { client_id: ENV.CLIENT_ID, device_code: "dc-1", grant_type: "urn:ietf:params:oauth:grant-type:device_code" });

  const config = { github: {
    "site.example": { clientId: ENV.CLIENT_ID, relay: "https://r.example", web: true },
    "localhost": { clientId: ENV.CLIENT_ID, relay: "http://localhost:1/__relay", web: true, authorize: "http://127.0.0.1:9100/login/oauth/authorize" },
    "phish.example": { clientId: ENV.CLIENT_ID, relay: "https://r.example", web: true, authorize: "https://github-login.example/login/oauth/authorize" },
    "path.example": { clientId: ENV.CLIENT_ID, relay: "https://r.example", web: true, authorize: "http://localhost:9100/somewhere" }
  } };
  eq("web: true sends the page to GitHub's own sign-in page", [signinFor(config, "site.example").web, signinFor(config, "site.example").authorize],
     [true, "https://github.com/login/oauth/authorize"]);
  eq("a loopback sign-in page, for a test's fake GitHub", signinFor(config, "localhost").authorize, "http://127.0.0.1:9100/login/oauth/authorize");
  eq("any other sign-in page is refused, the whole entry with it", [signinFor(config, "phish.example"), signinFor(config, "path.example")], [null, null]);
}

console.log("the GitHub App: its own client and secret, and renewing its tokens");
{
  const APP = { ...ENV, CLIENT_SECRET: "oauth-secret", APP_CLIENT_ID: "Iv23appclient", APP_CLIENT_SECRET: "app-secret" };
  const seen = [];
  const github = async (url, init) => {
    seen.push(Object.fromEntries(new URLSearchParams(init.body)));
    return new Response(JSON.stringify({ access_token: "ghu_new", refresh_token: "ghr_new", expires_in: 28800 }), { status: 200 });
  };
  const back = SITE + "/texbranch/app/projects.html";
  const verifier = "w".repeat(43);
  const ok = await relay(post("/login/oauth/access_token",
    { client_id: "Iv23appclient", code: "c0de", redirect_uri: back, code_verifier: verifier }), APP, github);
  eq("the app's code is exchanged with the app's own secret", [ok.status, seen[0]?.client_secret], [200, "app-secret"]);
  await relay(post("/login/oauth/access_token",
    { client_id: ENV.CLIENT_ID, code: "c0de", redirect_uri: back, code_verifier: verifier }), APP, github);
  eq("and the OAuth App's with its own", seen[1]?.client_secret, "oauth-secret");
  seen.length = 0;

  const renewed = await relay(post("/login/oauth/access_token",
    { client_id: "Iv23appclient", grant_type: "refresh_token", refresh_token: "ghr_old", code: "x", redirect_uri: back, device_code: "d" }), APP, github);
  eq("the app's token is renewed with its refresh token and the secret, nothing else",
     [renewed.status, seen[0]], [200, { client_id: "Iv23appclient", grant_type: "refresh_token", refresh_token: "ghr_old", client_secret: "app-secret" }]);
  seen.length = 0;
  const refuse = async (fields, env = APP) => {
    const r = await relay(post("/login/oauth/access_token", fields), env, github);
    return [r.status, (await r.json()).error];
  };
  // An OAuth App that opted into expiring tokens answers a refresh token too:
  // it is renewed with its own secret, never the app's.
  const oauth = await relay(post("/login/oauth/access_token",
    { client_id: ENV.CLIENT_ID, grant_type: "refresh_token", refresh_token: "ghr_oauth" }), APP, github);
  eq("an OAuth App's expiring token is renewed with the OAuth App's own secret",
     [oauth.status, seen[0]?.client_secret, seen[0]?.client_id], [200, "oauth-secret", ENV.CLIENT_ID]);
  seen.length = 0;
  eq("a renewal without a refresh token is refused",
     await refuse({ client_id: "Iv23appclient", grant_type: "refresh_token" }), [400, "refresh_token_required"]);
  eq("without the app's secret, nothing is renewed",
     await refuse({ client_id: "Iv23appclient", grant_type: "refresh_token", refresh_token: "ghr_old" }, { ...APP, APP_CLIENT_SECRET: "" }), [501, "web_flow_not_configured"]);
  eq("another client is still refused", await refuse({ client_id: "Iv23someoneelse", grant_type: "refresh_token", refresh_token: "r" }), [403, "client_not_allowed"]);
  eq("none of those reached GitHub", seen.length, 0);
  await relay(post("/login/oauth/access_token", { client_id: ENV.CLIENT_ID, device_code: "dc", grant_type: "urn:ietf:params:oauth:grant-type:device_code", refresh_token: "ghr_x" }), APP, github);
  eq("a device-flow poll never carries a refresh token", "refresh_token" in (seen[0] || {}), false);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failed: " + failures.join("; ")); process.exit(1); }
