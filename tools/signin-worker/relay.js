// GitHub's sign-in, relayed for a page: the two endpoints of the OAuth
// device flow, and the web flow's code exchange, and nothing else.
//
// A page cannot sign in to GitHub by itself. The device flow needs no
// secret -- a client id, a code the user types at github.com, and a poll --
// but github.com/login/device/code and /login/oauth/access_token answer no
// CORS, so a browser refuses the page their answers. Locally the bridge
// relays them (tools/bridge.mjs); the static site has no bridge, so this
// relays them instead, as a Cloudflare Worker (worker.js beside this).
//
// The web flow (GitHub's own sign-in page, then back to the site with a
// code) needs the OAuth App's client secret to turn the code into a token,
// even with PKCE (GitHub's docs, and the fake in app/idp.js models it), and
// a page cannot keep a secret. So the exchange comes here, and the relay
// adds env.CLIENT_SECRET, a Worker secret (`wrangler secret put`), never in
// wrangler.toml or the page. It exchanges a code only with a PKCE verifier
// (a code is useless without the verifier its page kept), and only for a
// redirect_uri on an allowed origin; without a secret it says the web flow
// is not configured.
//
// Two clients may sign in through it: the OAuth App (CLIENT_ID, with
// CLIENT_SECRET) and the GitHub App (APP_CLIENT_ID, with APP_CLIENT_SECRET),
// which reaches only the repositories it is installed on and whose user
// tokens expire after 8 hours. Renewing one -- grant_type=refresh_token --
// needs that client's secret too, so the relay does it, with the secret of
// the client that asks: the GitHub App's, or the OAuth App's when it has
// opted into expiring tokens (its answers then carry a refresh token too).
//
// What it will relay, so it is no open proxy and no one else's sign-in:
// - those two paths, POST, form-encoded, at most 2 KB;
// - only the fields the flows have (client_id, scope, device_code,
//   grant_type; code, redirect_uri, code_verifier), the rest dropped, and
//   never one flow's fields in the other's request;
// - only this app's client id (env.CLIENT_ID), so another app cannot borrow
//   it;
// - only for the origins in env.ALLOWED_ORIGINS, which are the only ones
//   that get CORS headers, so no other page can read an answer.
// The answer, the access token included, goes back to the page and is not
// kept, logged or looked at here.

export const PATHS = new Set(["/login/device/code", "/login/oauth/access_token"]);
const FIELDS = new Set(["client_id", "scope", "device_code", "grant_type", "code", "redirect_uri", "code_verifier", "refresh_token"]);
/** The web flow's fields: a device-flow request carries none of them. */
const WEB_FIELDS = ["code", "redirect_uri", "code_verifier"];
/** RFC 7636: 43 to 128 of these. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const MAX_BODY = 2048;

function respond(status, body, headers) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

/**
 * @param {Request} request
 * @param {{CLIENT_ID: string, CLIENT_SECRET?: string, APP_CLIENT_ID?: string, APP_CLIENT_SECRET?: string, ALLOWED_ORIGINS: string}} env
 * @param {typeof fetch} [doFetch]
 */
export async function relay(request, env, doFetch = fetch) {
  const origins = String(env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  const allowed = origins.includes(origin);
  const cors = allowed
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin"
      }
    : { Vary: "Origin" };
  const { pathname } = new URL(request.url);
  if (!PATHS.has(pathname)) return respond(404, { error: "not_found" }, cors);
  if (request.method === "OPTIONS") return new Response(null, { status: allowed ? 204 : 403, headers: cors });
  if (!allowed) return respond(403, { error: "origin_not_allowed" }, cors);
  if (request.method !== "POST") return respond(405, { error: "method_not_allowed" }, cors);
  if (!env.CLIENT_ID) return respond(500, { error: "relay_not_configured" }, cors);

  const text = await request.text();
  if (text.length > MAX_BODY) return respond(413, { error: "too_large" }, cors);
  const fields = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(text)) if (FIELDS.has(key)) fields.set(key, value);
  const client = fields.get("client_id");
  const app = !!env.APP_CLIENT_ID && client === env.APP_CLIENT_ID;
  if (client !== env.CLIENT_ID && !app) return respond(403, { error: "client_not_allowed" }, cors);
  const secret = app ? env.APP_CLIENT_SECRET : env.CLIENT_SECRET;

  if (pathname === "/login/oauth/access_token" && fields.get("grant_type") === "refresh_token") {
    // Renewing an expiring user token: its refresh token and its client's
    // secret, nothing of either sign-in flow.
    if (!secret) return respond(501, { error: "web_flow_not_configured" }, cors);
    if (!fields.get("refresh_token")) return respond(400, { error: "refresh_token_required" }, cors);
    for (const name of [...WEB_FIELDS, "device_code", "scope"]) fields.delete(name);
    fields.set("client_secret", secret);
  } else if (pathname === "/login/oauth/access_token" && fields.has("code")) {
    // The web flow's exchange: a verifier, a return address on an allowed
    // origin, and the secret, added here and nowhere else.
    if (!secret) return respond(501, { error: "web_flow_not_configured" }, cors);
    if (!VERIFIER.test(fields.get("code_verifier") || "")) return respond(400, { error: "pkce_required" }, cors);
    let back = null;
    try { back = new URL(fields.get("redirect_uri") || ""); } catch { /* none */ }
    if (!back || !origins.includes(back.origin)) return respond(400, { error: "redirect_not_allowed" }, cors);
    fields.delete("device_code");
    fields.delete("scope");
    fields.set("grant_type", "authorization_code");
    fields.delete("refresh_token");
    fields.set("client_secret", secret);
  } else {
    for (const name of [...WEB_FIELDS, "refresh_token"]) fields.delete(name);
  }

  // GITHUB_BASE is the tests' seam (tools/fake-github.mjs); the Worker's
  // wrangler.toml does not set it, so the relay talks to github.com.
  const answer = await doFetch(`${env.GITHUB_BASE || "https://github.com"}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": "rrd-signin-relay"
    },
    body: fields.toString()
  });
  return respond(answer.status, await answer.text(), cors);
}
