// The machine's https://, deployed: a Cloudflare Worker that carries a
// WebSocket's bytes to a TCP connection (src/net/tunnel.js says what the page
// does; tools/tunnel.mjs is the same relay on this computer).
//
// A Worker can open a TCP connection (connect() from cloudflare:sockets) where
// a page cannot, and hold a WebSocket to the page's tab, where a server
// cannot. Between the two, the guest's TLS runs end to end with the server it
// named: this relay sees ciphertext and the ClientHello's server_name from the
// query, and nothing else.
//
// It is narrow on purpose: one TCP connection per WebSocket, port 443, the
// host from `?host=`, and the two refusals the page's gate makes -- this
// computer, private networks, and a public name that resolves to one. A
// Worker has no resolver of its own to ask, so the name is looked up over
// DNS-over-HTTPS (`resolveOverHttps()`, A and AAAA), every address is
// checked, and the connection goes to an address that was checked, not to
// the name again: asked twice, a name can answer a public address the first
// time and a private one the second. Browsers
// always send Origin on a WebSocket and only the origins in ALLOWED_ORIGINS
// are served; a request without one is refused, unlike the development relay,
// because on the public internet a client with no Origin is exactly the
// proxy this must not be.
//
// Deploy from this folder with `wrangler deploy` after setting
// ALLOWED_ORIGINS in wrangler.toml, then name the Worker's wss:// address in
// tunnel.json at the site's root under the site's hostname. Until it is
// deployed and named, the site's https:// has nowhere to go and says so; the
// HTTP relay is unaffected.

import { tunnelTarget } from "../../src/net/tunnel.js";
import { isLoopback, isPrivate, ipv6Bytes } from "../../src/net/bridge.js";

const PORT = 443;
const DOH = "https://cloudflare-dns.com/dns-query";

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

function refused(status, why) {
  return new Response(`${why}\n`, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
  });
}

/**
 * @param {Request} request
 * @param {{ALLOWED_ORIGINS?: string}} env
 * @param {{pair?: () => [Object, Object], connect?: (options: Object) => Object, upgradeResponse?: (client: Object) => any, resolve?: (host: string) => Promise<string[]>}} [deps]
 *   the tests' seam: a fake WebSocketPair, connect(), the 101 Response
 *   (Node's Response refuses status 101, where Workers allow it), and the
 *   name lookup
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

  let addresses;
  try {
    addresses = isAddress(target.host) ? [target.host] : await (deps.resolve || resolveOverHttps)(target.host);
  } catch (err) {
    return refused(502, `Refused: ${target.host} could not be looked up (${err.message}).`);
  }
  if (!addresses.length) return refused(502, `Refused: ${target.host} resolves to no address.`);
  const inside = addresses.find((address) => isLoopback(address) || isPrivate(address));
  if (inside) return refused(403, `Refused: ${target.host} resolves to ${inside}, which is not the internet.`);
  const address = addresses.find((a) => !a.includes(":")) || addresses[0];

  const connect = deps.connect || (await import("cloudflare:sockets")).connect;
  const pair = deps.pair || (() => Object.values(new WebSocketPair()));
  const [client, server] = pair();
  server.accept();

  let socket;
  try {
    socket = connect({ hostname: address, port: PORT });
  } catch (err) {
    try { server.close(1011, "no connection"); } catch { /* already gone */ }
    return upgrade(client);
  }

  let finished = false;
  const finish = (code = 1000, reason = "") => {
    if (finished) return;
    finished = true;
    try { socket.close(); } catch { /* already gone */ }
    try { server.close(code, reason); } catch { /* already gone */ }
  };

  let writer;
  try { writer = socket.writable.getWriter(); } catch { writer = null; }

  server.addEventListener("message", (event) => {
    if (finished) return;
    if (typeof event.data === "string") {
      let message = null;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message && message.type === "end") {
        if (writer) writer.close().catch(() => {});
      } else if (message && message.type === "error") {
        finish();
      }
      return;
    }
    if (!writer) return;
    const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : event.data;
    writer.write(bytes).catch(() => finish(1011, "the server went away"));
  });
  server.addEventListener("close", () => finish());

  (async () => {
    const reader = socket.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) server.send(value);
      }
      if (!finished) server.send(JSON.stringify({ type: "end" }));
      finish();
    } catch (err) {
      if (!finished) {
        try { server.send(JSON.stringify({ type: "error", error: err.message || "the connection failed" })); } catch { /* gone */ }
      }
      finish(1011, "the connection failed");
    }
  })();

  return upgrade(client);
}
