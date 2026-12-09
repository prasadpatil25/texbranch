// Tests for the machine's https:// (src/net/tunnel.js, tools/tunnel.mjs,
// tools/tunnel-worker/).
//
// v86's own relay accepts port 80 and ends each request in a fetch(); a TLS
// connection has no request to read and port 443 was reset, so `wget https`
// failed before anything left the tab. The tunnel takes that connection,
// reads the one plaintext fact there is (the ClientHello's SNI), checks it
// with the same gate as HTTP, and carries the bytes through a WebSocket to a
// relay that opens the TCP connection -- so the guest's TLS and the server's
// certificate are end to end, and neither the page nor the relay can read the
// request.
//
// What is checked here: the SNI parser on whole, split and malformed hellos;
// the gate; the page's pipe against a fake WebSocket; the relay's own gate and
// its WebSocket framing (a real round trip on loopback, no network); and the
// Worker's request handling against fake sockets. The suites have no network
// and need no token.
//
// Run with: node src/test-net-tunnel.mjs

import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { sniOf, tunnelTarget, acceptTunnel, tunnelRelayFor, loadTunnelRelay } from "./net/tunnel.js";
import { tunnel as workerTunnel, resolveOverHttps, githubUser, signins } from "../tools/tunnel-worker/relay.js";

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

const bytes = (...parts) => {
  const length = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const u16 = (n) => [n >> 8 & 255, n & 255];
const u24 = (n) => [n >> 16 & 255, n >> 8 & 255, n & 255];
const text = (value) => [...new TextEncoder().encode(value)];

/**
 * A ClientHello, shaped as a browser or busybox's ssl_client sends one:
 * version, random, session, suites, compression, extensions, with SNI when
 * `host` is given.
 */
function handshake(host = "example.org", { extension = true, type = 1, session = 0 } = {}) {
  const name = host === null ? [] : text(host);
  const serverName = host === null ? null : bytes(
    u16(3 + name.length), [0], u16(name.length), name
  );
  const sni = serverName ? bytes([0, 0], u16(serverName.length), serverName) : new Uint8Array(0);
  // A second extension, so SNI is not the only one and the walk has work to do.
  const versions = bytes(u16(43), u16(3), [2, 3, 4]);
  const extensions = extension
    ? bytes(u16(sni.length + versions.length), sni, versions)
    : new Uint8Array(0);
  const body = bytes(
    [3, 3], new Uint8Array(32), [session], new Uint8Array(session),
    u16(2), [0x13, 0x01], [1, 0], extensions
  );
  return bytes([type], u24(body.length), body);
}

/** A whole ClientHello on the wire: the handshake in one or more TLS records. */
function clientHello(host, options) {
  const bytesHandshake = handshake(host, options);
  return records(bytesHandshake, [bytesHandshake.length]);
}

/** A handshake in one TLS record, or split into several at `splits`. */
function records(handshakeBytes, splits = [handshakeBytes.length]) {
  const out = [];
  let at = 0;
  for (const end of splits) {
    const payload = handshakeBytes.subarray(at, end);
    out.push(bytes([22, 3, 1], u16(payload.length), payload));
    at = end;
  }
  return bytes(...out);
}

/** A hello whose extensions are exactly `extensionsBytes`, already framed. */
function helloWith(extensionsBytes, type = 1) {
  const body = bytes([3, 3], new Uint8Array(32), [0], u16(2), [0x13, 0x01], [1, 0], extensionsBytes);
  return records(bytes([type], u24(body.length), body));
}

function fakeConnection() {
  const handlers = {};
  return {
    accepted: 0, closed: 0, written: [],
    accept() { this.accepted++; },
    close() { this.closed++; },
    write(chunk) { this.written.push([...chunk]); },
    on(name, fn) { handlers[name] = fn; },
    emit(name, data) { handlers[name] && handlers[name](data); }
  };
}

function fakeWebSockets() {
  const made = [];
  class Fake {
    constructor(href) {
      this.href = href;
      this.sent = [];
      this.closed = false;
      this.binaryType = null;
      made.push(this);
    }
    send(data) { this.sent.push(data); }
    close() { this.closed = true; }
  }
  Fake.made = made;
  return Fake;
}

const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

console.log("\nreading the server name out of a ClientHello");
{
  const hello = clientHello("example.org");
  eq("a whole hello names its server", sniOf(hello), { host: "example.org" });
  eq("a name is lowercased", sniOf(clientHello("Example.ORG")).host, "example.org");

  let allIncomplete = true;
  for (let cut = 0; cut < hello.length; cut++) {
    if (!sniOf(hello.subarray(0, cut)).incomplete) { allIncomplete = false; break; }
  }
  const whole = sniOf(hello);
  check("every prefix is incomplete and only the whole hello answers",
    allIncomplete && whole.host === "example.org", JSON.stringify(whole));

  const split = records(handshake("example.org"), [11, 37, handshake("example.org").length]);
  eq("a hello split across TLS records is read", sniOf(split), { host: "example.org" });
  eq("a hello split mid-extension is read",
    sniOf(records(handshake("example.org"), [45, handshake("example.org").length])), { host: "example.org" });

  eq("a hello with no SNI extension is refused", sniOf(clientHello("example.org", { extension: false })), {
    error: "a ClientHello with no SNI (TLS 1.0)"
  });
  eq("a hello with extensions but no SNI is refused",
    sniOf(helloWith(bytes(u16(7), u16(43), u16(3), [2, 3, 4]))), { error: "a ClientHello with no SNI" });
  eq("a non-TLS first byte is refused", sniOf(bytes([0x47, 0x45, 0x54, 0x20, 0x2f])), { error: "not a TLS handshake" });
  eq("a TLS record that is not a ClientHello is refused",
    sniOf(helloWith(bytes(u16(0)), 2)), { error: "not a ClientHello" });
  eq("a record claiming a body it does not have is incomplete, not an error", sniOf(bytes([22, 3, 1, 0, 20], [1, 0, 0])), { incomplete: true });
  eq("an empty name list is refused",
    sniOf(helloWith(bytes(u16(6), [0, 0], u16(2), [0, 0]))), { error: "a server_name with no host name in it" });
}

console.log("\nwhere https:// may go");
{
  eq("a public name goes to its own port 443", tunnelTarget("example.org"), { host: "example.org", port: 443 });
  eq("a trailing dot is the same name", tunnelTarget("example.org."), { host: "example.org", port: 443 });
  eq("upper case is the same name", tunnelTarget("EXAMPLE.ORG"), { host: "example.org", port: 443 });
  check("this computer is refused from a deployed page",
    /computer this page runs on/.test(tunnelTarget("localhost", { pageHost: "user.github.io" }).refused));
  check("and allowed from a page on this computer",
    !tunnelTarget("localhost", { pageHost: "localhost" }).refused);
  check("127.0.0.1 is this computer",
    /computer this page runs on/.test(tunnelTarget("127.0.0.1", { pageHost: "user.github.io" }).refused));
  check("a mapped IPv6 loopback is this computer",
    /computer this page runs on/.test(tunnelTarget("::ffff:7f00:1", { pageHost: "user.github.io" }).refused));
  check("a private address is refused", /private network/.test(tunnelTarget("192.168.1.1").refused));
  check("the metadata address is refused", /private network/.test(tunnelTarget("169.254.169.254").refused));
  check("a mapped IPv6 private address is refused",
    /private network/.test(tunnelTarget("::ffff:a9fe:a9fe").refused));
  check("a local-only name is refused", /private network/.test(tunnelTarget("printer.local").refused));
  check("a name with a path is not a name", /not a server name/.test(tunnelTarget("example.org/x").refused));
  check("an empty name is not a name", /not a server name/.test(tunnelTarget("").refused));
  check("a public IPv6 address is allowed", !tunnelTarget("2606:4700::1111").refused);
}

console.log("\nthe page's pipe");
{
  const hello = clientHello("example.org");

  // Off: the hello is read for its name and the connection closed; nothing
  // leaves the tab, no relay is asked, no sign-in read.
  {
    const connection = fakeConnection();
    const events = [];
    const Socket = fakeWebSockets();
    let asked = 0;
    const taken = acceptTunnel(connection, {
      enabled: () => false, pageHost: "user.github.io", relay: () => { asked++; return "wss://relay.example/"; },
      auth: () => { asked++; return "token"; }, WebSocket: Socket, onEvent: (e) => events.push(e)
    });
    check("off: the connection is taken and nothing is said before the hello",
      taken && connection.accepted === 1 && connection.closed === 0 && events.length === 0);
    const hello = clientHello("api.github.com");
    connection.emit("data", hello.slice(0, 20));
    check("off: a part of the hello waits for the rest", connection.closed === 0 && events.length === 0);
    connection.emit("data", hello.slice(20));
    check("off: then closed, with no relay, socket or sign-in",
      connection.closed === 1 && Socket.made.length === 0 && asked === 0 && connection.written.length === 0);
    eq("off is told with the name the machine asked for", events, [{ type: "off", host: "api.github.com" }]);
    connection.emit("data", hello);
    eq("and told once", events.length, 1);
  }
  {
    const connection = fakeConnection();
    const events = [];
    acceptTunnel(connection, { enabled: () => false, onEvent: (e) => events.push(e) });
    connection.emit("shutdown");
    eq("off, a guest that ends before its hello is told with no name", events, [{ type: "off", host: "" }]);
    check("and closed", connection.closed === 1);
    const other = fakeConnection();
    const said = [];
    acceptTunnel(other, { enabled: () => false, onEvent: (e) => said.push(e) });
    other.emit("data", new Uint8Array([0x47, 0x45, 0x54, 0x20, 0x2f, 0x20, 0x48, 0x54, 0x54, 0x50]));
    eq("off, bytes that are not a hello are told with no name", said, [{ type: "off", host: "" }]);
  }

  // No relay named: accepted, then closed with the reason.
  {
    const connection = fakeConnection();
    const events = [];
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: null, WebSocket: Socket, onEvent: (e) => events.push(e) });
    connection.emit("data", hello);
    check("no relay: closed with why", connection.closed === 1 && Socket.made.length === 0 &&
      events.some((e) => e.type === "refused" && /nowhere to go/.test(e.reason)), JSON.stringify(events));
  }

  // A refused target: no socket at all.
  {
    const connection = fakeConnection();
    const events = [];
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, pageHost: "user.github.io", relay: "wss://relay.example/",
      WebSocket: Socket, onEvent: (e) => events.push(e) });
    connection.emit("data", clientHello("localhost"));
    check("a refused target never reaches the relay", Socket.made.length === 0 && connection.closed === 1 &&
      events.some((e) => e.type === "refused" && /computer this page runs on/.test(e.reason)), JSON.stringify(events));
  }

  // The whole pipe.
  {
    const connection = fakeConnection();
    const events = [];
    const Socket = fakeWebSockets();
    const taken = acceptTunnel(connection, {
      enabled: () => true, pageHost: "user.github.io", relay: "wss://relay.example/base",
      WebSocket: Socket, onEvent: (e) => events.push(e)
    });
    check("the connection is accepted before anything else", taken && connection.accepted === 1);
    connection.emit("data", hello.subarray(0, 20));
    check("a partial hello opens nothing", Socket.made.length === 0);
    connection.emit("data", hello.subarray(20));
    const socket = Socket.made[0];
    eq("the relay address carries the server name", socket.href, "wss://relay.example/base?host=example.org");
    eq("bytes arrive as ArrayBuffers", socket.binaryType, "arraybuffer");
    check("nothing is sent before the relay opens", socket.sent.length === 0);

    socket.onopen();
    check("the hello is sent whole when the relay opens", socket.sent.length === 1 && sameBytes(socket.sent[0], hello));
    eq("opened is told", events.filter((e) => e.type === "opened").map((e) => e.host), ["example.org"]);

    const guest = new Uint8Array([1, 2, 3, 4]);
    connection.emit("data", guest);
    check("the guest's later bytes go straight through", socket.sent.length === 2 && sameBytes(socket.sent[1], guest));

    socket.onmessage({ data: new Uint8Array([9, 8, 7]).buffer });
    check("the server's bytes reach the machine", connection.written.length === 1 && sameBytes(connection.written[0], [9, 8, 7]));

    connection.emit("shutdown");
    check("the guest's half-close is sent as a word", socket.sent[socket.sent.length - 1] === JSON.stringify({ type: "end" }) &&
      !connection.closed, JSON.stringify(socket.sent[socket.sent.length - 1]));

    socket.onmessage({ data: JSON.stringify({ type: "end" }) });
    check("the relay's end closes the machine's side", connection.closed === 1);
  }

  // Bytes that arrive between the hello and the relay's open are held, then sent.
  {
    const connection = fakeConnection();
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: "ws://relay.local/", WebSocket: Socket });
    connection.emit("data", hello);
    const extra = new Uint8Array([5, 6]);
    connection.emit("data", extra);
    const socket = Socket.made[0];
    check("nothing is sent before the relay opens", socket.sent.length === 0);
    socket.onopen();
    check("the hello and what followed are sent together",
      socket.sent.length === 1 && sameBytes(socket.sent[0], bytes(hello, extra)));
  }

  // A relay named asynchronously (tunnel.json is a fetch) works.
  {
    const connection = fakeConnection();
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: async () => "wss://relay.example/", WebSocket: Socket });
    connection.emit("data", hello);
    await Promise.resolve();
    await Promise.resolve();
    check("a fetched relay address opens the socket", Socket.made.length === 1 &&
      Socket.made[0].href === "wss://relay.example/?host=example.org", JSON.stringify(Socket.made.map((s) => s.href)));
  }

  // A broken relay address, a refused promise, a relay error, and no WebSocket.
  {
    const connection = fakeConnection();
    const events = [];
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: "https://relay.example/", WebSocket: Socket,
      onEvent: (e) => events.push(e) });
    connection.emit("data", hello);
    check("a relay that is not a WebSocket address is refused",
      Socket.made.length === 0 && events.some((e) => /not a WebSocket address/.test(e.reason || "")));
  }
  {
    const connection = fakeConnection();
    const events = [];
    acceptTunnel(connection, { enabled: () => true, relay: async () => { throw new Error("offline"); },
      WebSocket: fakeWebSockets(), onEvent: (e) => events.push(e) });
    connection.emit("data", hello);
    await Promise.resolve();
    await Promise.resolve();
    check("a relay address that cannot be read is refused", events.some((e) => /could not be read/.test(e.reason || "")));
  }
  {
    const connection = fakeConnection();
    const events = [];
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", WebSocket: Socket,
      onEvent: (e) => events.push(e) });
    connection.emit("data", hello);
    Socket.made[0].onmessage({ data: JSON.stringify({ type: "error", error: "no route" }) });
    check("a relay error closes the machine's side and says why",
      connection.closed === 1 && events.some((e) => e.type === "refused" && e.reason === "no route"));
  }
  {
    const connection = fakeConnection();
    const events = [];
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", WebSocket: null,
      onEvent: (e) => events.push(e) });
    connection.emit("data", hello);
    check("a browser without WebSocket says so",
      connection.closed === 1 && events.some((e) => /no WebSocket/.test(e.reason || "")));
  }
  {
    const connection = fakeConnection();
    const events = [];
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", WebSocket: fakeWebSockets(),
      maxBuffer: 8, onEvent: (e) => events.push(e) });
    connection.emit("data", hello);
    check("a hello over the buffer limit is refused",
      connection.closed === 1 && events.some((e) => /longer than TLS allows/.test(e.reason || "")));
  }
  {
    const connection = fakeConnection();
    const events = [];
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", WebSocket: fakeWebSockets(),
      onEvent: (e) => events.push(e) });
    connection.emit("data", text("GET / HTTP/1.0\r\n\r\n"));
    check("a plain HTTP request on 443 is refused as not TLS",
      connection.closed === 1 && events.some((e) => /not a TLS handshake/.test(e.reason || "")));
  }
}

console.log("\nthe relay tunnel.json names");
{
  const config = { tunnels: { "site.example": "wss://relay.example/tunnel/", "localhost": "ws://127.0.0.1:8010/" } };
  eq("a page's hostname gets its relay", tunnelRelayFor(config, "site.example", "https:"), "wss://relay.example/tunnel/");
  eq("an http page may use ws://", tunnelRelayFor(config, "localhost", "http:"), "ws://127.0.0.1:8010/");
  eq("an https page may not use ws://", tunnelRelayFor(config, "localhost", "https:"), null);
  eq("a hostname with no relay has none", tunnelRelayFor(config, "other.example", "https:"), null);
  eq("a relay that is not WebSocket is not used", tunnelRelayFor({ tunnels: { x: "https://relay.example/" } }, "x", "https:"), null);
  eq("a malformed relay is not used", tunnelRelayFor({ tunnels: { x: "not a url" } }, "x", "https:"), null);
  eq("a config without tunnels names none", tunnelRelayFor({}, "x", "https:"), null);

  const answer = (body, ok = true, status = 200) => async () => ({
    ok, status, json: async () => body
  });
  eq("tunnel.json's answer is read", await loadTunnelRelay({ hostname: "site.example", protocol: "https:" },
    answer(config)), "wss://relay.example/tunnel/");
  eq("a missing tunnel.json is no relay", await loadTunnelRelay({ hostname: "site.example", protocol: "https:" },
    answer({}, false, 404)), null);
  eq("a failed read is no relay", await loadTunnelRelay({ hostname: "site.example", protocol: "https:" },
    async () => { throw new TypeError("Failed to fetch"); }), null);
}

console.log("\nthe development relay (loopback, no network)");
{
  const echo = net.createServer((socket) => {
    socket.on("error", () => { /* the relay's half of the teardown */ });
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const echoPort = echo.address().port;

  const relay = spawn(process.execPath, ["tools/tunnel.mjs", "--port", "0",
    "--target", `127.0.0.1:${echoPort}`, "--origin", "http://127.0.0.1:8000"], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  relay.stdout.on("data", (chunk) => { output += chunk; });
  relay.stderr.on("data", (chunk) => { output += chunk; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the relay did not start: ${output}`)), 5000);
    relay.stdout.on("data", () => {
      const match = /listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    relay.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the relay exited (${code}): ${output}`)); });
  });

  const status = (path, origin) => new Promise((resolve, reject) => {
    const headers = {
      Connection: "Upgrade", Upgrade: "websocket",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13"
    };
    if (origin) headers.Origin = origin;
    const request = http.request({ host: "127.0.0.1", port, path, headers });
    request.on("response", (response) => { response.resume(); resolve(response.statusCode); });
    request.on("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.on("error", reject);
    request.end();
  });

  check("an origin not named is refused", await status("/?host=example.org", "http://evil.example") === 403);
  check("this computer is refused", await status("/?host=localhost", "http://127.0.0.1:8000") === 403);
  check("a private name is refused", await status("/?host=printer.local", "http://127.0.0.1:8000") === 403);
  check("a request with no host is refused", await status("/", "http://127.0.0.1:8000") === 403);
  check("a public name upgrades", await status("/?host=example.org", "http://127.0.0.1:8000") === 101);

  const round = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?host=example.org`);
    socket.binaryType = "arraybuffer";
    const frames = [];
    let ended = false;
    const timer = setTimeout(() => resolve({ ok: false, why: "timed out", frames }), 8000);
    socket.onopen = () => socket.send(new Uint8Array([7, 8, 9]));
    socket.onmessage = (event) => {
      if (typeof event.data === "string") {
        ended = event.data === JSON.stringify({ type: "end" });
        return;
      }
      frames.push([...new Uint8Array(event.data)]);
      socket.send(JSON.stringify({ type: "end" }));
    };
    socket.onclose = () => {
      clearTimeout(timer);
      resolve({ ok: frames.length === 1 && sameBytes(frames[0], [7, 8, 9]) && ended, frames, ended });
    };
    socket.onerror = () => { clearTimeout(timer); resolve({ ok: false, why: "error", frames }); };
  });
  check("bytes go both ways and a half-close ends it", round.ok, JSON.stringify(round));

  const stopped = new Promise((resolve) => relay.on("exit", resolve));
  relay.kill();
  await new Promise((resolve) => echo.close(resolve));
  await stopped;
}

console.log("\nthe page shows the relay its sign-in first");
{
  const hello = clientHello("example.org");
  {
    const connection = fakeConnection();
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", auth: () => "ghu_0123456789abcdefghij", WebSocket: Socket });
    connection.emit("data", hello);
    const socket = Socket.made[0];
    socket.onopen();
    check("the sign-in goes first, then the hello",
      socket.sent.length === 2 && socket.sent[0] === JSON.stringify({ type: "auth", token: "ghu_0123456789abcdefghij" }) && sameBytes(socket.sent[1], hello),
      JSON.stringify(socket.sent.map((s) => typeof s === "string" ? s : `bytes ${s.length}`)));
    check("and never in the relay's address", !/ghu_/.test(socket.href));
  }
  {
    const connection = fakeConnection();
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", auth: () => null, WebSocket: Socket });
    connection.emit("data", hello);
    Socket.made[0].onopen();
    check("no sign-in sends none", Socket.made[0].sent.length === 1 && sameBytes(Socket.made[0].sent[0], hello));
  }
  {
    // The page renews its token before handing it over: a promise.
    const connection = fakeConnection();
    const Socket = fakeWebSockets();
    let give;
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", auth: () => new Promise((r) => { give = r; }), WebSocket: Socket });
    connection.emit("data", hello);
    check("a sign-in still coming holds the relay back", Socket.made.length === 0);
    give("ghu_renewed0123456789abcd");
    await Promise.resolve();
    await Promise.resolve();
    Socket.made[0].onopen();
    check("and is sent when it comes", Socket.made[0].sent[0] === JSON.stringify({ type: "auth", token: "ghu_renewed0123456789abcd" }));
  }
  {
    const connection = fakeConnection();
    const Socket = fakeWebSockets();
    acceptTunnel(connection, { enabled: () => true, relay: "wss://relay.example/", auth: () => Promise.reject(new Error("renewal failed")), WebSocket: Socket });
    connection.emit("data", hello);
    await new Promise((r) => setTimeout(r, 0));
    Socket.made[0].onopen();
    check("a sign-in that fails sends none, and the relay says what it wants",
      Socket.made[0].sent.length === 1 && sameBytes(Socket.made[0].sent[0], hello));
  }
}

console.log("\nthe Worker's request handling");
{
  const origin = "https://site.example";
  const env = { ALLOWED_ORIGINS: origin };
  const request = (url, headers = {}) => {
    const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    return { url, headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null } };
  };
  const upgrade = { Upgrade: "websocket", Origin: origin, "CF-Connecting-IP": "203.0.113.7" };
  const TOKEN = "ghu_0123456789abcdefghij";
  const AUTH = JSON.stringify({ type: "auth", token: TOKEN });
  const tick = () => new Promise((r) => setTimeout(r, 0));

  eq("no Origin is refused", (await workerTunnel(request("https://relay.example/?host=example.org", { Upgrade: "websocket" }), env)).status, 403);
  eq("another Origin is refused",
    (await workerTunnel(request("https://relay.example/?host=example.org", { Upgrade: "websocket", Origin: "https://evil.example" }), env)).status, 403);
  eq("a plain request is not an upgrade",
    (await workerTunnel(request("https://relay.example/?host=example.org", { Origin: origin }), env)).status, 426);
  eq("this computer is refused",
    (await workerTunnel(request("https://relay.example/?host=localhost", upgrade), env)).status, 403);
  eq("a private address is refused",
    (await workerTunnel(request("https://relay.example/?host=192.168.0.1", upgrade), env)).status, 403);
  eq("two names are refused",
    (await workerTunnel(request("https://relay.example/?host=example.org&host=example.net", upgrade), env)).status, 403);

  const fakePair = () => {
    const listeners = {};
    const server = {
      accepted: false, sent: [], closed: null,
      accept() { this.accepted = true; },
      send(data) { this.sent.push(data); },
      close(code, reason) { this.closed = { code, reason }; },
      addEventListener(name, fn) { listeners[name] = fn; },
      say(name, event) { listeners[name] && listeners[name](event); }
    };
    return [{}, server];
  };
  const fakeConnect = () => {
    let controller;
    const written = [];
    const readable = new ReadableStream({ start(c) { controller = c; } });
    const socket = {
      readable, written, closed: false,
      writable: { getWriter: () => ({ write: async (b) => { written.push(b); }, close: async () => { written.push("closed"); } }) },
      push(b) { controller.enqueue(b); },
      end() { controller.close(); },
      close() { this.closed = true; }
    };
    return { connect: (options) => { socket.options = options; return socket; }, socket };
  };
  // A name's lookup and a token's account, played: the suite never asks the network.
  const answers = (table) => async (host) => {
    if (!(host in table)) throw new Error("no such name");
    return table[host];
  };
  const PUBLIC = answers({ "example.org": ["2606:2800:21f:cb07:6820:80da:af6b:8b2c", "93.184.215.14"] });
  const SIGNED = async (token) => (token === TOKEN ? { id: 42, login: "ana" } : null);
  const errorOf = (server) => {
    const said = server.sent.find((m) => typeof m === "string" && /"error"/.test(m));
    return said ? JSON.parse(said).error : null;
  };
  // One upgraded session: its pair, its socket, and how many connects.
  const session = async (host, { resolve = PUBLIC, signin = SIGNED, connect, env: e = env, authMs } = {}) => {
    const [client, server] = fakePair();
    const fake = fakeConnect();
    let connects = 0;
    const response = await workerTunnel(request(`https://relay.example/?host=${host}`, upgrade), e, {
      pair: () => [client, server], upgradeResponse: (ws) => ({ status: 101, webSocket: ws }),
      connect: connect || ((options) => { connects++; return fake.connect(options); }), resolve, signin, authMs
    });
    return { response, client, server, socket: fake.socket, connects: () => connects };
  };

  {
    const s = await session("example.org");
    check("a public name upgrades and is accepted", s.response.status === 101 && s.response.webSocket === s.client && s.server.accepted);
    s.server.say("message", { data: new Uint8Array([1, 1]).buffer });
    await tick();
    eq("nothing is connected before the sign-in", s.connects(), 0);
    s.server.say("message", { data: AUTH });
    await tick();
    eq("signed in, it is connected at the address that was checked, IPv4 first, on 443", s.socket.options, { hostname: "93.184.215.14", port: 443 });
    check("and the bytes that waited go first", s.socket.written.length === 1 && sameBytes(s.socket.written[0], [1, 1]));

    s.socket.push(new Uint8Array([9, 9]));
    await tick();
    check("the server's bytes go to the page", s.server.sent.length === 1 && sameBytes(s.server.sent[0], [9, 9]));

    s.server.say("message", { data: new Uint8Array([2, 2]).buffer });
    await tick();
    check("the page's bytes go to the server", s.socket.written.length === 2 && sameBytes(s.socket.written[1], [2, 2]));

    s.server.say("message", { data: JSON.stringify({ type: "end" }) });
    await tick();
    check("the page's half-close closes the connection's writing side", s.socket.written.includes("closed"));

    s.socket.end();
    await tick();
    check("the server's end is a word and a close",
      s.server.sent[s.server.sent.length - 1] === JSON.stringify({ type: "end" }) && s.server.closed && s.server.closed.code === 1000,
      JSON.stringify({ sent: s.server.sent, closed: s.server.closed }));
    check("the socket is closed with it", s.socket.closed);
    eq("binary messages are asked for as ArrayBuffers", s.server.binaryType, "arraybuffer");
  }

  // A runtime that hands binary messages over as Blobs anyway (the deployed
  // relay did, until binaryType was set): read, and kept in order.
  {
    const s = await session("example.org");
    s.server.say("message", { data: AUTH });
    await tick();
    s.server.say("message", { data: new Blob([new Uint8Array([1, 2])]) });
    s.server.say("message", { data: new Uint8Array([3]).buffer });
    s.server.say("message", { data: new Blob([new Uint8Array([4, 5])]) });
    for (let i = 0; i < 5; i++) await tick();
    check("Blobs reach the connection as bytes, in the order they came",
      s.socket.written.length === 3 && sameBytes(s.socket.written[0], [1, 2]) && sameBytes(s.socket.written[1], [3]) && sameBytes(s.socket.written[2], [4, 5]),
      JSON.stringify(s.socket.written.map((w) => Array.from(w))));
    check("each written as an ArrayBuffer view, never a Blob", s.socket.written.every((w) => ArrayBuffer.isView(w)));
  }

  {
    const s = await session("example.org", { connect: () => { throw new Error("no route"); } });
    s.server.say("message", { data: AUTH });
    await tick();
    check("a connection that cannot open is said and closed",
      /could not be reached \(no route\)/.test(errorOf(s.server) || "") && s.server.closed && s.server.closed.code === 1008,
      JSON.stringify({ sent: s.server.sent, closed: s.server.closed }));
  }

  // Who may use it: a GitHub sign-in, and a limit per address and account.
  {
    const s = await session("example.org");
    s.server.say("message", { data: JSON.stringify({ type: "auth", token: "ghu_notarealtoken0000000" }) });
    await tick();
    check("a token GitHub refuses is refused, and nothing connects",
      /takes a GitHub sign-in/.test(errorOf(s.server) || "") && s.connects() === 0 && s.server.closed);

    let asked = 0;
    const odd = await session("example.org", { signin: async (token) => { asked++; return SIGNED(token); } });
    odd.server.say("message", { data: JSON.stringify({ type: "auth", token: "not a token" }) });
    await tick();
    check("a token of the wrong shape is refused without asking GitHub", /takes a GitHub sign-in/.test(errorOf(odd.server) || "") && asked === 0);

    const failing = await session("example.org", { signin: async () => { throw new Error("GitHub answered 503"); } });
    failing.server.say("message", { data: AUTH });
    await tick();
    check("GitHub not answering is said, and nothing connects",
      /could not say who is signed in \(GitHub answered 503\)/.test(errorOf(failing.server) || "") && failing.connects() === 0);

    const silent = await session("example.org", { authMs: 5 });
    await new Promise((r) => setTimeout(r, 20));
    check("no sign-in at all is closed after a while", /no sign-in arrived/.test(errorOf(silent.server) || "") && silent.server.closed && silent.connects() === 0);

    const flood = await session("example.org");
    for (let i = 0; i < 40; i++) flood.server.say("message", { data: new Uint8Array(4096).buffer });
    check("more than a handshake before the sign-in is refused", /more data than a TLS handshake/.test(errorOf(flood.server) || ""));
  }
  {
    const keys = [];
    const limiter = (allow) => ({ limit: async ({ key }) => { keys.push(key); return { success: allow(key) }; } });
    const byIp = await workerTunnel(request("https://relay.example/?host=example.org", upgrade),
      { ...env, PER_IP: limiter(() => false) }, { pair: fakePair, connect: () => { throw new Error("no"); } });
    eq("an address over its limit is refused before the upgrade", byIp.status, 429);
    eq("keyed by the address Cloudflare saw", keys.pop(), "ip:203.0.113.7");

    const s = await session("example.org", { env: { ...env, PER_IP: limiter(() => true), PER_USER: limiter((k) => k !== "user:42") } });
    s.server.say("message", { data: AUTH });
    await tick();
    check("an account over its limit is refused, and nothing connects",
      /too many https:\/\/ connections for this account/.test(errorOf(s.server) || "") && s.connects() === 0);
    check("keyed by the GitHub account, not the token", keys.includes("user:42") && !keys.some((k) => k.includes(TOKEN)));
  }

  // A public name that resolves to this computer or a private network is
  // refused before anything opens; the dev relay has always done this.
  {
    const refusedFor = async (host, resolve) => {
      const s = await session(host, { resolve });
      s.server.say("message", { data: AUTH });
      await tick();
      return { error: errorOf(s.server) || "", connects: s.connects() };
    };
    const rebinding = await refusedFor("internal.example", answers({ "internal.example": ["93.184.215.14", "10.0.0.5"] }));
    check("a name with a private address among its answers is refused, and says which", /resolves to 10\.0\.0\.5/.test(rebinding.error) && rebinding.connects === 0);
    check("a name that resolves to this computer is refused",
      /not the internet/.test((await refusedFor("loop.example", answers({ "loop.example": ["127.0.0.1"] }))).error));
    check("also through an IPv6 form of it",
      /not the internet/.test((await refusedFor("mapped.example", answers({ "mapped.example": ["::ffff:7f00:1"] }))).error));
    check("a name with no address is refused", /no address/.test((await refusedFor("empty.example", answers({ "empty.example": [] }))).error));
    check("and one whose lookup fails", /could not be looked up/.test((await refusedFor("gone.example", answers({}))).error));

    let looked = 0;
    const s = await session("93.184.215.14", { resolve: async () => { looked++; return []; } });
    s.server.say("message", { data: AUTH });
    await tick();
    check("a public address is connected as it is, with no lookup", looked === 0 && s.socket.options && s.socket.options.hostname === "93.184.215.14");
  }

  // Who a token is: asked of GitHub, kept by digest for a while.
  {
    const asked = [];
    const gh = async (url, init) => {
      asked.push([url, init.headers.Authorization]);
      const token = init.headers.Authorization.replace(/^Bearer /, "");
      if (token === TOKEN) return { ok: true, status: 200, json: async () => ({ id: 42, login: "ana" }) };
      if (token === "ghu_down000000000000000") return { ok: false, status: 502, json: async () => ({}) };
      return { ok: false, status: 401, json: async () => ({}) };
    };
    eq("a token GitHub knows is its account", await githubUser(TOKEN, gh), { id: 42, login: "ana" });
    check("asked of GitHub's /user with the token as a bearer", asked[0][0] === "https://api.github.com/user" && asked[0][1] === `Bearer ${TOKEN}`);
    eq("a token GitHub refuses is no one", await githubUser("ghu_refused00000000000000", gh), null);
    check("anything else GitHub answers is an error", await githubUser("ghu_down000000000000000", gh).then(() => false, (e) => /502/.test(e.message)));

    let now = 0;
    let calls = 0;
    const who = signins({ ask: async (t) => { calls++; return t === TOKEN ? { id: 42, login: "ana" } : null; }, now: () => now });
    await who(TOKEN); await who(TOKEN);
    eq("an account is asked once and kept", calls, 1);
    now += 11 * 60 * 1000;
    await who(TOKEN);
    eq("and asked again after ten minutes", calls, 2);
    await who("ghu_refused00000000000000"); await who("ghu_refused00000000000000");
    eq("a refusal is kept too", calls, 3);
    now += 61 * 1000;
    await who("ghu_refused00000000000000");
    eq("for a minute", calls, 4);
  }

  // The lookup itself: DNS-over-HTTPS's JSON answers, A and AAAA.
  {
    const asked = [];
    const doh = async (url, init) => {
      asked.push([url, init && init.headers && init.headers.Accept]);
      const type = new URL(url).searchParams.get("type");
      const records = type === "A"
        ? [{ name: "example.org", type: 5, data: "alias.example." }, { name: "alias.example", type: 1, data: "93.184.215.14" }]
        : [{ name: "alias.example", type: 28, data: "2606:2800:21f:cb07:6820:80da:af6b:8b2c" }];
      return { ok: true, json: async () => ({ Status: 0, Answer: records }) };
    };
    eq("the lookup returns A and AAAA addresses, not the CNAME between",
      await resolveOverHttps("example.org", doh), ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"]);
    check("asked as JSON, the name escaped, both types",
      asked.length === 2 && asked.every(([url, accept]) => accept === "application/dns-json" && /name=example\.org&type=(A|AAAA)$/.test(url)));
    const noV6 = async (url) => new URL(url).searchParams.get("type") === "A"
      ? { ok: true, json: async () => ({ Answer: [{ type: 1, data: "93.184.215.14" }] }) }
      : { ok: false, status: 502, json: async () => ({}) };
    eq("a failed AAAA question leaves the A answers", await resolveOverHttps("example.org", noV6), ["93.184.215.14"]);
    const failing = async () => ({ ok: false, status: 503, json: async () => ({}) });
    check("a failed A question fails the lookup",
      await resolveOverHttps("example.org", failing).then(() => false, (err) => /503/.test(err.message)));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
