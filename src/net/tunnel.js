// The TeX machine's https://, through a relay that carries the bytes.
//
// v86's fetch relay (bridge.js) ends an HTTP request in the page: it accepts
// only port 80, reads the request and makes it a fetch(). A guest's TLS cannot
// go through it -- there is no request to read, and a page has no socket -- so
// `wget https://…` used to reach a port the adapter refused and fail with
// nothing to say why.
//
// Here the tab accepts the guest's port-443 connection on the emulator's bus
// and hands its bytes to a WebSocket relay (tools/tunnel.mjs beside the app,
// tools/tunnel-worker/ deployed). The relay opens the TCP connection and
// copies bytes both ways, so the guest's TLS runs end to end with the server:
// the page sees the ClientHello and nothing of what follows, and the relay
// sees only ciphertext. That is the point -- certificate checks, if the
// guest's client makes them, are against the real server -- and also why the
// gate has to read the one plaintext fact there is: the ClientHello's
// server_name (SNI), since v86 answers every DNS name with its own router
// and the page never learns an address.
//
// The gate is the HTTP one's (bridge.js isLoopback/isPrivate), read per
// connection: the project's switch, this computer, private networks. A
// refusal closes the socket -- TLS has no place for a printable answer -- so
// the page's console says why and the guest's client says only that the
// connection ended. A guest that sends no SNI cannot be routed at all.
//
// The relay is named per page hostname in tunnel.json at the site's root, as
// assets.json names the asset host and signin.json the sign-in relay: a
// committed file, never a URL parameter, because a tunnel is where a project's
// bytes go. No relay named, no https:// in the machine; the HTTP relay is
// unaffected.

import { isLoopback, isPrivate } from "./bridge.js";
import { widenWindow } from "./window.js";

/** Give up on a ClientHello longer than this (TLS allows 64 KiB in records). */
const MAX_HELLO = 131072;

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * The server name of a TLS ClientHello, from the bytes seen so far.
 *
 * A handshake may span several TLS records and a record may be split across
 * TCP segments, so the answer is `{ incomplete: true }` until the whole
 * ClientHello is in hand, `{ host }` once it is, or `{ error }` when what
 * arrived cannot be one. Only SNI is read; everything else is left alone.
 *
 * @param {Uint8Array} bytes
 * @returns {{host: string}|{incomplete: true}|{error: string}}
 */
export function sniOf(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let hello = new Uint8Array(0);
  let offset = 0;
  // TLS record: type 22 (handshake), version (2), length (2), payload.
  while (offset + 5 <= data.length) {
    if (data[offset] !== 22) return { error: "not a TLS handshake" };
    const length = (data[offset + 3] << 8) | data[offset + 4];
    if (length === 0 || length > 18432) return { error: "a TLS record of the wrong size" };
    const start = offset + 5;
    const end = Math.min(start + length, data.length);
    hello = concat(hello, data.subarray(start, end));
    if (hello.length >= 4) {
      if (hello[0] !== 1) return { error: "not a ClientHello" };
      const stated = (hello[1] << 16) | (hello[2] << 8) | hello[3];
      if (stated > MAX_HELLO) return { error: "a ClientHello too long to be one" };
      const whole = 4 + stated;
      if (hello.length >= whole) return parseHello(hello.subarray(0, whole));
    }
    offset = end;
    if (end < start + length) break; // the record itself is not whole yet
  }
  return { incomplete: true };
}

/** The body of a whole ClientHello: version, random, session, suites, extensions. */
function parseHello(hello) {
  if (hello.length < 4) return { error: "a ClientHello with no body" };
  const body = hello.subarray(4);
  let at = 34; // client_version (2) + random (32)
  if (body.length < at + 1) return { error: "a ClientHello that ends early" };
  at += 1 + body[at]; // session_id
  if (at + 2 > body.length) return { error: "a ClientHello that ends early" };
  at += 2 + ((body[at] << 8) | body[at + 1]); // cipher_suites
  if (at + 1 > body.length) return { error: "a ClientHello that ends early" };
  at += 1 + body[at]; // compression_methods
  if (at === body.length) return { error: "a ClientHello with no SNI (TLS 1.0)" };
  if (at + 2 > body.length) return { error: "a ClientHello that ends early" };
  const extensions = (body[at] << 8) | body[at + 1];
  if (at + 2 + extensions > body.length) return { error: "extensions that overrun the ClientHello" };
  const end = at + 2 + extensions;
  at += 2;
  while (at + 4 <= end) {
    const type = (body[at] << 8) | body[at + 1];
    const length = (body[at + 2] << 8) | body[at + 3];
    at += 4;
    if (at + length > end) return { error: "an extension that overruns the ClientHello" };
    if (type === 0) {
      // server_name: a list of (name_type, name). Only host_name (0) routes.
      if (length < 2) return { error: "an empty server_name" };
      const listLength = (body[at] << 8) | body[at + 1];
      if (2 + listLength > length) return { error: "a server_name list that overruns its extension" };
      const list = at + 2 + listLength;
      let name = at + 2;
      while (name + 3 <= list) {
        const kind = body[name];
        const size = (body[name + 1] << 8) | body[name + 2];
        name += 3;
        if (name + size > list) return { error: "a server_name that overruns its list" };
        if (kind === 0 && size > 0) {
          let host = "";
          for (let i = 0; i < size; i++) host += String.fromCharCode(body[name + i]);
          return { host: host.toLowerCase() };
        }
        name += size;
      }
      return { error: "a server_name with no host name in it" };
    }
    at += length;
  }
  return { error: "a ClientHello with no SNI" };
}

/**
 * Where an https:// request of the guest's may go: `{ host, port: 443 }`, or
 * `{ refused }` with why. The host is the ClientHello's SNI, and it is the
 * whole of what the page knows: v86 answers every name with its router, so
 * there is no resolved address to compare it with.
 *
 * @param {string} name
 * @param {Object} [options]
 * @param {string} [options.pageHost] the page's own hostname
 */
export function tunnelTarget(name, { pageHost = "" } = {}) {
  const host = String(name || "").toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!host || host.length > 253) return { refused: `"${name}" is not a server name` };
  if (/[\x00-\x20\x7f/\\@?#]/.test(host)) return { refused: `"${name}" is not a server name` };
  if (isLoopback(host)) {
    if (!isLoopback(pageHost)) {
      return { refused: `${host} is the computer this page runs on: the machine may reach the internet, not it` };
    }
    return { host, port: 443 };
  }
  if (isPrivate(host)) return { refused: `${host} is on a private network: the machine may reach the internet, not it` };
  return { host, port: 443 };
}

/**
 * Take one of the guest's port-443 connections and carry it through a relay.
 *
 * `connection` is v86's TCP connection object (`accept`, `write`, `close`,
 * `on("data"|"shutdown"|"close")`). `accept()` is called before this returns:
 * v86 resets a connection no listener accepted, so the handshake cannot wait
 * for the relay's name or its socket. Everything after is asynchronous.
 *
 * @param {Object} connection
 * @param {Object} options
 * @param {() => boolean} options.enabled the project's switch, read now
 * @param {string} [options.pageHost]
 * @param {string|(() => string|Promise<string|null>|null)} [options.relay] the
 *   WebSocket base, or a function returning it (tunnel.json's answer)
 * @param {() => string|null|Promise<string|null>} [options.auth] the sign-in
 *   the relay is shown first, as {type: "auth", token}: the deployed relay
 *   takes a GitHub sign-in (tools/tunnel-worker/relay.js) and the dev relay
 *   ignores it. Null sends none.
 * @param {typeof WebSocket} [options.WebSocket]
 * @param {(event: Object) => void} [options.onEvent]
 * @param {number} [options.maxBuffer]
 * @returns {boolean} whether the connection was taken
 */
export function acceptTunnel(connection, {
  enabled, pageHost = "", relay = null, auth = null, WebSocket: Socket = globalThis.WebSocket,
  onEvent = () => {}, maxBuffer = 131072
} = {}) {
  if (!connection || typeof connection.accept !== "function") return false;
  let closed = false;
  let opened = false;
  let host = "";
  let buffered = new Uint8Array(0);
  let handshake = false;
  let socket = null;
  let ended = false;

  const say = (event) => { try { onEvent(event); } catch { /* the page's log */ } };
  const stop = (why) => {
    if (closed) return;
    closed = true;
    say({ type: "refused", host, reason: why });
    try { connection.close(); } catch { /* already gone */ }
    try { if (socket) socket.close(); } catch { /* already closed */ }
  };

  connection.accept();
  // v86 sends one segment and waits for the guest's acknowledgement, which
  // Linux delays: downloads ran at ~34 KB/s (window.js).
  widenWindow(connection);

  if (!enabled()) {
    // Off: nothing leaves the tab, but the hello is read for the name it
    // asks for, so the page can say which site the machine wanted (and
    // offer the switch for it). A guest that ends first, or a hello that is
    // not one, is told as off with no name.
    const off = (name) => {
      if (closed) return;
      closed = true;
      say({ type: "off", host: name });
      try { connection.close(); } catch { /* already gone */ }
    };
    connection.on("data", (chunk) => {
      if (closed) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (buffered.length + bytes.length > maxBuffer) { off(""); return; }
      buffered = concat(buffered, bytes);
      const answer = sniOf(buffered);
      if (answer.incomplete) return;
      off(answer.error ? "" : answer.host);
    });
    connection.on("shutdown", () => off(""));
    connection.on("close", () => off(""));
    return true;
  }

  const open = (base, token) => {
    if (closed) return;
    if (!base) { stop(`no relay is named for ${pageHost || "this page"} in tunnel.json, so https:// has nowhere to go`); return; }
    let href;
    try {
      const url = new URL(String(base));
      if (url.protocol !== "wss:" && url.protocol !== "ws:") throw new Error("not a WebSocket address");
      url.searchParams.set("host", host);
      href = url.href;
    } catch (err) {
      stop(`the relay's address is not a WebSocket one (${err.message})`);
      return;
    }
    if (typeof Socket !== "function") { stop("this browser has no WebSocket"); return; }
    try { socket = new Socket(href); } catch (err) { stop(`the relay could not be opened (${err.message})`); return; }
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      if (closed) return;
      opened = true;
      say({ type: "opened", host });
      // The sign-in first: the relay connects nothing before it.
      if (token) { try { socket.send(JSON.stringify({ type: "auth", token })); } catch { stop("the relay closed"); return; } }
      if (buffered.length) { try { socket.send(buffered); } catch { stop("the relay closed"); } }
      buffered = new Uint8Array(0);
      if (ended) { try { socket.send(JSON.stringify({ type: "end" })); } catch { /* closing */ } }
    };
    socket.onmessage = (event) => {
      if (closed) return;
      const data = event.data;
      if (typeof data === "string") {
        // The relay's half-close: the server has sent everything it will.
        let message = null;
        try { message = JSON.parse(data); } catch { /* not ours */ }
        if (message && message.type === "end") {
          closed = true;
          try { connection.close(); } catch { /* already gone */ }
          say({ type: "closed", host });
        } else if (message && message.type === "error") {
          stop(String(message.error || "the relay failed"));
        }
        return;
      }
      const bytes = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      try { connection.write(bytes); } catch { stop("the machine's connection ended"); }
    };
    socket.onclose = () => {
      if (closed) return;
      closed = true;
      try { connection.close(); } catch { /* already gone */ }
      say({ type: "closed", host });
    };
    socket.onerror = () => { stop("the relay could not be reached"); };
  };

  const decide = () => {
    const answer = sniOf(buffered);
    if (answer.incomplete) return;
    handshake = true;
    if (answer.error) { stop(answer.error); return; }
    const target = tunnelTarget(answer.host, { pageHost });
    if (target.refused) { host = answer.host; stop(target.refused); return; }
    host = target.host;
    let base;
    let token;
    try { base = typeof relay === "function" ? relay() : relay; } catch (err) { stop(`the relay's name could not be read (${err.message})`); return; }
    try { token = typeof auth === "function" ? auth() : auth; } catch { token = null; }
    // A sign-in that is a promise (the page renews its token first) waits;
    // one that is not costs the relay's address no extra turn.
    const go = (value) => {
      if (token && typeof token.then === "function") token.then((signin) => open(value, signin), () => open(value, null));
      else open(value, token);
    };
    if (base && typeof base.then === "function") {
      base.then(go).catch((err) => stop(`the relay's name could not be read (${err.message})`));
    } else {
      go(base);
    }
  };

  connection.on("data", (chunk) => {
    if (closed) return;
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (handshake) {
      if (opened) { try { socket.send(bytes); } catch { stop("the relay closed"); } }
      else if (buffered.length + bytes.length > maxBuffer) { stop("more data than a TLS handshake before the relay answered"); }
      else { buffered = concat(buffered, bytes); }
      return;
    }
    if (buffered.length + bytes.length > maxBuffer) { stop("a handshake longer than TLS allows"); return; }
    buffered = concat(buffered, bytes);
    decide();
  });
  connection.on("shutdown", () => {
    // The guest half-closed: it has sent its request and still reads the
    // answer. The relay closes its writing side too, and the TCP answer goes
    // on until the server ends it.
    if (closed) return;
    ended = true;
    if (opened) { try { socket.send(JSON.stringify({ type: "end" })); } catch { /* closing */ } }
  });
  connection.on("close", () => {
    if (closed) return;
    closed = true;
    try { if (socket) socket.close(); } catch { /* already closed */ }
  });
  return true;
}

/**
 * The relay a page hostname uses, from tunnel.json's "tunnels" map: a
 * ws:// or wss:// base, never anything else. An https page needs wss:// (a
 * browser refuses ws:// there), and gets null rather than a mixed-content
 * error at the first wget.
 *
 * @param {Object} config tunnel.json's contents
 * @param {string} hostname
 * @param {string} [protocol] the page's protocol
 */
export function tunnelRelayFor(config, hostname, protocol = "https:") {
  const map = config && typeof config === "object" ? config.tunnels : null;
  if (!map || typeof map !== "object" || !hostname) return null;
  const base = map[hostname];
  if (typeof base !== "string" || !base) return null;
  try {
    const url = new URL(base);
    if (url.protocol !== "wss:" && url.protocol !== "ws:") return null;
    if (protocol === "https:" && url.protocol !== "wss:") return null;
    return url.href;
  } catch { return null; }
}

let loaded = null;

/** This page's relay, read once; a failed read is kept as "none this session". */
export function tunnelRelay(where = globalThis.location) {
  if (!loaded) loaded = loadTunnelRelay(where);
  return loaded;
}

/** tunnel.json beside the app (at the site's root), for `where`'s hostname. */
export async function loadTunnelRelay(where = globalThis.location, doFetch = (...a) => globalThis.fetch(...a)) {
  if (!where || !where.hostname) return null;
  try {
    const response = await doFetch(new URL("../../tunnel.json", import.meta.url), { cache: "no-cache" });
    if (!response.ok) return null;
    return tunnelRelayFor(await response.json(), where.hostname, where.protocol);
  } catch {
    return null;
  }
}
