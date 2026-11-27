// GitHub's device sign-in, relayed for a page: the two endpoints of the
// OAuth device flow, and nothing else.
//
// A page cannot sign in to GitHub by itself. The device flow needs no
// secret -- a client id, a code the user types at github.com, and a poll --
// but github.com/login/device/code and /login/oauth/access_token answer no
// CORS, so a browser refuses the page their answers. Locally the bridge
// relays them (tools/bridge.mjs); the static site has no bridge, so this
// relays them instead, as a Cloudflare Worker (worker.js beside this).
//
// What it will relay, so it is no open proxy and no one else's sign-in:
// - those two paths, POST, form-encoded, at most 2 KB;
// - only the fields the flow has (client_id, scope, device_code,
//   grant_type), the rest dropped;
// - only this app's client id (env.CLIENT_ID), so another app cannot borrow
//   it;
// - only for the origins in env.ALLOWED_ORIGINS, which are the only ones
//   that get CORS headers, so no other page can read an answer.
// The answer, the access token included, goes back to the page and is not
// kept, logged or looked at here.

export const PATHS = new Set(["/login/device/code", "/login/oauth/access_token"]);
const FIELDS = new Set(["client_id", "scope", "device_code", "grant_type"]);
const MAX_BODY = 2048;

function respond(status, body, headers) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

/**
 * @param {Request} request
 * @param {{CLIENT_ID: string, ALLOWED_ORIGINS: string}} env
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
  if (fields.get("client_id") !== env.CLIENT_ID) return respond(403, { error: "client_not_allowed" }, cors);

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
