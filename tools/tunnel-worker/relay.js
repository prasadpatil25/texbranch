// The machine's https://, deployed: a Cloudflare Worker that carries a
// WebSocket's bytes to a TCP connection (src/net/tunnel.js says what the page
// does; tools/tunnel.mjs is the same relay on this computer).
//
// A Worker can open a TCP connection (connect() from cloudflare:sockets) where
// a page cannot, and hold a WebSocket to the page's tab, where a server
// cannot. Between the two, the guest's TLS runs end to end with the server it
// named: this relay sees ciphertext and the ClientHello's server_name from the
// query, and nothing else of the connection.
//
// It is narrow on purpose: one TCP connection per WebSocket, port 443, the
// host from `?host=`, and the two refusals the page's gate makes -- this
// computer, private networks, and a public name that resolves to one. A
// Worker has no resolver of its own to ask, so the name is looked up over
// DNS-over-HTTPS (`resolveOverHttps()`, A and AAAA), every address is
// checked, and the connection goes to an address that was checked, not to
// the name again: asked twice, a name can answer a public address the first
// time and a private one the second.
//
// **Who may use it.** Origin is a browser's rule, not a proof: any client
// can send the site's, and with Origin alone this was a port-443 proxy for
// anyone on the account it runs under. So:
//   - every address is held to PER_IP (a Workers rate limit), before
//     anything is accepted;
//   - the page's first message is its GitHub sign-in ({type: "auth", token}:
//     a WebSocket from a page carries no header of its own, and a token in
//     the URL would land in logs), asked of GitHub once (`GET /user`) and
//     remembered by the token's SHA-256 for ten minutes, never the token;
//     a refusal is remembered for one;
//   - every GitHub account is held to PER_USER.
// Only then is a name looked up or a connection opened; the guest's
// ClientHello waits for it. Without a sign-in in AUTH_MS the socket closes.
// What is refused after the upgrade travels as {type: "error", error}, which
// the page's console says.
//
// Deploy from this folder with `wrangler deploy` after setting
// ALLOWED_ORIGINS in wrangler.toml, then name the Worker's wss:// address in
// tunnel.json at the site's root under the site's hostname.

import { tunnelTarget } from "../../src/net/tunnel.js";
import { isLoopback, isPrivate, ipv6Bytes } from "../../src/net/bridge.js";

const PORT = 443;
const DOH = "https://cloudflare-dns.com/dns-query";
const GITHUB_USER = "https://api.github.com/user";
/** How long the page has to send its sign-in. */
export const AUTH_MS = 10000;
/** What may wait for the connection: a ClientHello and a little more. */
const MAX_PENDING = 131072;
const KNOWN_MS = 10 * 60 * 1000;
const REFUSED_MS = 60 * 1000;
const KNOWN_MAX = 1000;

/** Whether a host is written as an address already (nothing to resolve). */
function isAddress(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || !!ipv6Bytes(host);
}

/**
 * A name's addresses, A and AAAA, from DNS-over-HTTPS (the JSON form).
 * An AAAA question that fails leaves the A answers; an A question that fails
 * fails the lookup.
 *
 * @param {string} host
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string[]>}
 */
export async function resolveOverHttps(host, fetchImpl = (...a) => fetch(...a)) {
  const ask = async (type, code) => {
    const response = await fetchImpl(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`,
      { headers: { Accept: "application/dns-json" } });
    if (!response.ok) throw new Error(`DNS answered ${response.status}`);
    const answer = await response.json();
    return (Array.isArray(answer.Answer) ? answer.Answer : [])
      .filter((record) => record && record.type === code).map((record) => String(record.data));
  };
  const [v4, v6] = await Promise.all([ask("A", 1), ask("AAAA", 28).catch(() => [])]);
  return [...v4, ...v6];
}

/** A token's shape: GitHub's are letters, digits and underscores. */
function plausibleToken(token) {
  return typeof token === "string" && /^[A-Za-z0-9_.-]{20,255}$/.test(token);
}

/**
 * The GitHub account a token signs in as -- `{ id, login }` -- or null for a
 * token GitHub refuses. Anything else GitHub answers is an error: the
 * account is not known, and the connection is not made.
 *
 * @param {string} token
 * @param {typeof fetch} [fetchImpl]
 */
export async function githubUser(token, fetchImpl = (...a) => fetch(...a)) {
  const response = await fetchImpl(GITHUB_USER, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "rrd-tunnel" }
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const user = await response.json();
  if (!user || typeof user.id !== "number") throw new Error("GitHub's answer names no account");
  return { id: user.id, login: String(user.login || "") };
}

async function digest(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Who a token is, asked of GitHub once in a while: answers are kept by the
 * token's digest (an account for ten minutes, a refusal for one), in this
 * isolate's memory only.
 */
export function signins({ ask = githubUser, now = () => Date.now() } = {}) {
  const known = new Map();
  return async (token) => {
    const key = await digest(token);
    const kept = known.get(key);
    if (kept && kept.until > now()) return kept.user;
    const user = await ask(token);
    known.delete(key);
    known.set(key, { user, until: now() + (user ? KNOWN_MS : REFUSED_MS) });
    while (known.size > KNOWN_MAX) known.delete(known.keys().next().value);
    return user;
  };
}

const defaultSignins = signins();

function refused(status, why) {
  return new Response(`${why}\n`, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
  });
}

/** A Workers rate limit, asked; a binding that is not there limits nothing. */
async function within(limiter, key) {
  if (!limiter || typeof limiter.limit !== "function") return true;
  const { success } = await limiter.limit({ key });
  return !!success;
}

/**
 * @param {Request} request
 * @param {{ALLOWED_ORIGINS?: string, PER_IP?: Object, PER_USER?: Object}} env
 * @param {Object} [deps] the tests' seam, and the Worker's connect():
 *   pair() a WebSocketPair, connect(options), upgradeResponse(client) the 101
 *   Response (Node's Response refuses status 101, where Workers allow it),
 *   resolve(host) the name lookup, signin(token) the account a token is,
 *   authMs how long a sign-in may take
 */
export async function tunnel(request, env, deps = {}) {
  const upgrade = deps.upgradeResponse || ((client) => new Response(null, { status: 101, webSocket: client }));
  const origins = String(env && env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  if (!origin || !origins.includes(origin)) return refused(403, "This origin may not use the tunnel.");
  if (String(request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return refused(426, "This is the machine's https relay: connect with WebSocket, ?host=<server name>.");
  }

  const url = new URL(request.url);
  const asked = url.searchParams.get("host");
  if (!asked || url.searchParams.getAll("host").length !== 1) return refused(403, "Refused: no ?host= in the address.");
  const target = tunnelTarget(asked);
  if (target.refused) return refused(403, `Refused: ${target.refused}.`);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await within(env && env.PER_IP, `ip:${ip}`)) {
    return refused(429, "Too many connections from this address: wait a minute.");
  }

  const connect = deps.connect || (await import("cloudflare:sockets")).connect;
  const resolve = deps.resolve || resolveOverHttps;
  const signin = deps.signin || defaultSignins;
  const pair = deps.pair || (() => Object.values(new WebSocketPair()));
  const [client, server] = pair();
  server.accept();
  // Bytes as ArrayBuffers: a Worker under a recent compatibility date gives
  // a WebSocket's binary messages as Blobs, the standard's default, and a
  // socket's writer refuses a Blob ("received an object of non-ArrayBuffer/
  // ArrayBufferView type") -- measured on the deployed relay, where every
  // connection died at the ClientHello.
  try { server.binaryType = "arraybuffer"; } catch { /* a runtime without it */ }

  let finished = false;
  let socket = null;
  let writer = null;
  let signedIn = false;
  let endAsked = false;
  let pending = [];
  let pendingBytes = 0;

  const finish = (code = 1000, reason = "") => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { if (socket) socket.close(); } catch { /* already gone */ }
    try { server.close(code, reason); } catch { /* already gone */ }
  };
  // Said to the page, which logs it, then closed.
  const fail = (why) => {
    if (finished) return;
    try { server.send(JSON.stringify({ type: "error", error: why })); } catch { /* gone */ }
    finish(1008, why.slice(0, 120));
  };
  // A write the connection refused: said with its own words, which a
  // close code alone ("the server went away") had left to guess.
  const lost = (err) => fail(`${target.host} went away (${(err && err.message) || "the connection failed"})`);
  const timer = setTimeout(() => {
    if (!signedIn) fail("no sign-in arrived: the relay takes a GitHub sign-in");
  }, deps.authMs ?? AUTH_MS);

  const open = async (token) => {
    let user;
    try {
      user = plausibleToken(token) ? await signin(token) : null;
    } catch (err) {
      fail(`GitHub could not say who is signed in (${err.message})`);
      return;
    }
    if (finished) return;
    if (!user) { fail("the relay takes a GitHub sign-in: sign in with GitHub to use https:// in the machine"); return; }
    if (!await within(env && env.PER_USER, `user:${user.id}`)) {
      fail("too many https:// connections for this account: wait a minute");
      return;
    }

    let addresses;
    try {
      addresses = isAddress(target.host) ? [target.host] : await resolve(target.host);
    } catch (err) {
      fail(`${target.host} could not be looked up (${err.message})`);
      return;
    }
    if (finished) return;
    if (!addresses.length) { fail(`${target.host} resolves to no address`); return; }
    const inside = addresses.find((address) => isLoopback(address) || isPrivate(address));
    if (inside) { fail(`${target.host} resolves to ${inside}, which is not the internet`); return; }
    const address = addresses.find((a) => !a.includes(":")) || addresses[0];

    try {
      socket = connect({ hostname: address, port: PORT });
      writer = socket.writable.getWriter();
    } catch (err) {
      fail(`${target.host} could not be reached (${err.message})`);
      return;
    }
    for (const bytes of pending) writer.write(bytes).catch(lost);
    pending = [];
    if (endAsked) writer.close().catch(() => {});

    const reader = socket.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && !finished) server.send(value);
      }
      if (!finished) server.send(JSON.stringify({ type: "end" }));
      finish();
    } catch (err) {
      if (!finished) {
        try { server.send(JSON.stringify({ type: "error", error: err.message || "the connection failed" })); } catch { /* gone */ }
      }
      finish(1011, "the connection failed");
    }
  };

  // A Blob all the same (a runtime that ignores binaryType) is read, and
  // every later message waits behind it, so bytes keep their order.
  let queue = null;
  const receive = (event) => {
    if (queue || (typeof Blob === "function" && event.data instanceof Blob)) {
      queue = (queue || Promise.resolve())
        .then(async () => handle({ data: event.data instanceof Blob ? await event.data.arrayBuffer() : event.data }))
        .catch(lost);
      return;
    }
    handle(event);
  };
  const handle = (event) => {
    if (finished) return;
    if (typeof event.data === "string") {
      let message = null;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!message) return;
      if (message.type === "auth" && !signedIn) {
        signedIn = true;
        clearTimeout(timer);
        open(message.token);
      } else if (message.type === "end") {
        if (writer) writer.close().catch(() => {});
        else endAsked = true;
      } else if (message.type === "error") {
        finish();
      }
      return;
    }
    const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : event.data;
    if (writer) {
      writer.write(bytes).catch(lost);
      return;
    }
    pendingBytes += bytes.byteLength;
    if (pendingBytes > MAX_PENDING) { fail("more data than a TLS handshake before the connection opened"); return; }
    pending.push(bytes);
  };
  server.addEventListener("message", receive);
  server.addEventListener("close", () => finish());

  return upgrade(client);
}
