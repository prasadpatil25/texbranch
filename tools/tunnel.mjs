// The machine's https://, on this computer: a WebSocket relay that carries a
// TCP connection's bytes.
//
// src/net/tunnel.js accepts the guest's port-443 connections (which v86's own
// fetch relay ignores, since it only ends HTTP) and speaks WebSocket to this
// process. This process opens the real TCP connection and copies bytes both
// ways, so the guest's TLS runs end to end with the server it named: the
// certificate it checks is the server's, and nothing here can read the
// request. The only plaintext fact either side uses is the ClientHello's
// server_name, taken in the page and sent as `?host=`.
//
// A page cannot open a socket, and a deployment has no process of its own.
// This is the development half; tools/tunnel-worker/ is the deployed one.
//
// It is deliberately narrow: one TCP connection per WebSocket, port 443, the
// host from the query, and the gate src/net/bridge.js applies to HTTP -- this
// computer and private networks are refused, and so is a public name that
// resolves to one (a name is re-resolved here, where it can be checked). A
// browser always sends Origin on a WebSocket; one that is not in --origin is
// refused. A client that sends none at all is not a page (the tests' own
// client, curl), and is let through.
//
//   node tools/tunnel.mjs                       port 8010, 127.0.0.1
//   node tools/tunnel.mjs --origin http://localhost:8000
//   node tools/tunnel.mjs --target 127.0.0.1:9443 --allow-private   (tests)
//
// tunnel.json at the site's root names its address for the page's hostname:
//   { "tunnels": { "localhost": "ws://127.0.0.1:8010/" } }
// A page served over https needs wss:// (a browser refuses ws:// there), which
// is the Worker's address in deployment.

import http from "node:http";
import net from "node:net";
import dns from "node:dns/promises";
import { createHash } from "node:crypto";
import { isLoopback, isPrivate } from "../src/net/bridge.js";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const at = args.indexOf(name);
  if (at < 0) return fallback;
  const value = args[at + 1];
  return value && !value.startsWith("--") ? value : "";
};
const every = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== name) continue;
    const value = args[i + 1];
    if (value && !value.startsWith("--")) out.push(value);
  }
  return out;
};

const askedPort = Number(flag("--port") || args.find((a) => /^\d+$/.test(a)));
const PORT = Number.isInteger(askedPort) && askedPort >= 0 && askedPort < 65536 ? askedPort : 8010;
const HOST = flag("--host") || "127.0.0.1";
const ORIGINS = [...(flag("--origin") ? [flag("--origin")] : []), ...every("--origin")]
  .flatMap((value) => value.split(",")).map((o) => o.trim()).filter(Boolean);
if (!ORIGINS.length) ORIGINS.push("http://localhost:8000", "http://127.0.0.1:8000");
const ALLOW_PRIVATE = args.includes("--allow-private");
const MAX = Number(flag("--max")) || 32;
const MAX_BUFFER = 65536;
const IDLE_MS = 120000;
const FRAME_LIMIT = 1048576;

/** `host:port` for --target, the tests' way to reach a server here. */
function endpoint(text) {
  if (!text) return null;
  const match = /^\[([^\]]+)\]:(\d+)$/.exec(text) || /^([^:]+):(\d+)$/.exec(text);
  if (!match) throw new Error(`--target wants host:port, not ${text}`);
  return { host: match[1], port: Number(match[2]) };
}
const TARGET = endpoint(flag("--target"));

function say(message) {
  console.log(`tunnel: ${message}`);
}

function refuse(socket, status, message) {
  // Said here too: the page sees only that its WebSocket failed (a browser
  // hides the status), and an Origin left out of --origin looked like a relay
  // that was not running.
  say(`refused (${status}): ${message.split("\n")[0]}`);
  const body = `${message}\n`;
  socket.end(`HTTP/1.1 ${status} ${message.split("\n")[0]}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
    "Connection: close\r\n\r\n" + body);
}

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * One WebSocket connection: frames in, frames out. Client frames are always
 * masked (RFC 6455); no extension is negotiated, so a message arrives whole or
 * in continuation frames and is reassembled here. Binary messages are the
 * guest's bytes; text messages are this protocol's two words, `end` and
 * `error`, JSON-shaped so they cannot be mistaken for a TLS record (which
 * starts with a byte no text frame has).
 */
class WebSocketConnection {
  constructor(socket, head) {
    this.socket = socket;
    this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.onbinary = null;
    this.ontext = null;
    this.onclose = null;
    socket.on("data", (chunk) => {
      if (this.closed) return;
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.parse();
    });
    socket.on("error", () => this.finish());
    socket.on("close", () => this.finish());
  }

  /** Begin reading: after the handlers are set, so a frame in `head` is not lost. */
  start() {
    this.parse();
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.end(); } catch { /* already gone */ }
    if (this.onclose) { const close = this.onclose; this.onclose = null; close(); }
  }

  sendFrame(opcode, payload) {
    if (this.closed) return true;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    try {
      return this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this.finish();
      return true;
    }
  }

  sendBinary(bytes) {
    return this.sendFrame(2, Buffer.from(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength || bytes.length));
  }

  sendText(text) {
    return this.sendFrame(1, Buffer.from(String(text)));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    this.sendFrame(8, payload);
    this.closed = true;
    try { this.socket.end(); } catch { /* already gone */ }
    if (this.onclose) { const close = this.onclose; this.onclose = null; close(); }
  }

  parse() {
    while (!this.closed) {
      const data = this.buffer;
      if (data.length < 2) return;
      const fin = (data[0] & 0x80) !== 0;
      const opcode = data[0] & 0x0f;
      const masked = (data[1] & 0x80) !== 0;
      let length = data[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (data.length < 4) return;
        length = data.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (data.length < 10) return;
        const big = data.readBigUInt64BE(2);
        if (big > BigInt(FRAME_LIMIT)) { this.close(1009, "frame too large"); return; }
        length = Number(big);
        at = 10;
      }
      if (length > FRAME_LIMIT) { this.close(1009, "frame too large"); return; }
      if (!masked) { this.close(1002, "client frames must be masked"); return; }
      if (data.length < at + 4 + length) return;
      const mask = data.subarray(at, at + 4);
      at += 4;
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) payload[i] = data[at + i] ^ mask[i & 3];
      this.buffer = data.subarray(at + length);

      if (opcode === 8) { this.close(1000); return; }
      if (opcode === 9) { this.sendFrame(10, payload); continue; }
      if (opcode === 10) continue;
      if (opcode === 0) {
        if (!this.fragmentOpcode) { this.close(1002, "a continuation with nothing to continue"); return; }
        this.fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          const kind = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.deliver(kind, whole);
        }
        continue;
      }
      if (opcode !== 1 && opcode !== 2) { this.close(1002, "an opcode this relay does not carry"); return; }
      if (!fin) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        continue;
      }
      this.deliver(opcode, payload);
    }
  }

  deliver(opcode, payload) {
    if (opcode === 2) {
      if (this.onbinary) this.onbinary(payload);
    } else if (this.ontext) {
      this.ontext(payload.toString("utf8"));
    }
  }
}

/** The query's host, checked: a name or address, never a path or a port. */
function requestedHost(request) {
  let url;
  try { url = new URL(request.url, "http://relay.invalid"); } catch { return { error: "a malformed address" }; }
  const host = url.searchParams.get("host");
  if (!host) return { error: "no ?host= in the address" };
  if (url.searchParams.getAll("host").length !== 1) return { error: "more than one ?host=" };
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name || name.length > 253) return { error: `"${host}" is not a server name` };
  if (/[\x00-\x20\x7f/\\@?#:]/.test(name)) return { error: `"${host}" is not a server name` };
  if (!ALLOW_PRIVATE) {
    if (isLoopback(name)) return { error: `${name} is this computer` };
    if (isPrivate(name)) return { error: `${name} is on a private network` };
  }
  return { host: name };
}

/** The TCP connection, to the named host on 443 unless --target says where. */
async function connectTo(host) {
  if (TARGET) return net.connect({ host: TARGET.host, port: TARGET.port, allowHalfOpen: true });
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`${host} does not resolve (${err.code || err.message})`);
  }
  if (!addresses.length) throw new Error(`${host} resolves to no address`);
  for (const address of addresses) {
    if (isLoopback(address.address) || isPrivate(address.address)) {
      throw new Error(`${host} resolves to ${address.address}, which is not the internet`);
    }
  }
  const chosen = addresses.find((a) => a.family === 4) || addresses[0];
  return net.connect({ host: chosen.address, port: 443, allowHalfOpen: true });
}

let open = 0;

const server = http.createServer((request, response) => {
  response.writeHead(426, { "Content-Type": "text/plain; charset=utf-8", Upgrade: "websocket" });
  response.end("This is the machine's https relay: connect with WebSocket, ?host=<server name>.\n");
});

server.on("upgrade", (request, socket, head) => {
  const key = request.headers["sec-websocket-key"];
  const upgrade = String(request.headers.upgrade || "").toLowerCase();
  if (upgrade !== "websocket" || !key) { refuse(socket, 400, "Not a WebSocket upgrade."); return; }

  // A browser always sends Origin; a client with none is not a page.
  const origin = request.headers.origin;
  if (origin && ORIGINS.length && !ORIGINS.includes(origin)) {
    refuse(socket, 403, `Origin ${origin} is not allowed.`);
    return;
  }

  const wanted = requestedHost(request);
  if (wanted.error) { refuse(socket, 403, `Refused: ${wanted.error}.`); return; }
  if (open >= MAX) { refuse(socket, 503, "Too many connections."); return; }

  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);

  const ws = new WebSocketConnection(socket, head);
  const wsSocket = socket;
  open += 1;
  let tcp = null;
  let buffered = [];
  let bufferedBytes = 0;
  let done = false;

  const finish = (why) => {
    if (done) return;
    done = true;
    open -= 1;
    if (why) say(`${wanted.host}: ${why}`);
    try { if (tcp) tcp.destroy(); } catch { /* already gone */ }
    ws.close(1000);
  };

  ws.onbinary = (payload) => {
    if (done) return;
    if (tcp) {
      if (!tcp.write(payload)) {
        wsSocket.pause();
        tcp.once("drain", () => wsSocket.resume());
      }
      return;
    }
    bufferedBytes += payload.length;
    if (bufferedBytes > MAX_BUFFER) { finish("more than a handshake before the connection opened"); return; }
    buffered.push(payload);
  };
  ws.ontext = (text) => {
    let message = null;
    try { message = JSON.parse(text); } catch { return; }
    if (!message) return;
    if (message.type === "end") {
      if (tcp) tcp.end();
      else finish("the guest closed before the connection opened");
    } else if (message.type === "error") {
      finish("the page ended it");
    }
  };
  ws.onclose = () => finish("");
  ws.start();

  say(`${wanted.host}: connecting`);
  connectTo(wanted.host).then((connection) => {
    if (done) { connection.destroy(); return; }
    tcp = connection;
    tcp.setNoDelay(true);
    tcp.setTimeout(IDLE_MS, () => finish("the server went quiet"));
    for (const chunk of buffered) tcp.write(chunk);
    buffered = [];
    tcp.on("connect", () => say(`${wanted.host}: connected`));
    tcp.on("data", (chunk) => {
      if (done) return;
      if (!ws.sendBinary(chunk)) {
        tcp.pause();
        wsSocket.once("drain", () => { if (!done) tcp.resume(); });
      }
    });
    tcp.on("end", () => {
      if (done) return;
      ws.sendText(JSON.stringify({ type: "end" }));
      finish("");
    });
    tcp.on("close", () => finish(""));
    tcp.on("error", (err) => {
      if (done) return;
      ws.sendText(JSON.stringify({ type: "error", error: err.code || err.message }));
      finish("");
    });
  }).catch((err) => {
    if (done) return;
    ws.sendText(JSON.stringify({ type: "error", error: err.message }));
    finish("");
  });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") say(`port ${PORT} is already in use`);
  else say(`cannot listen: ${err.message}`);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  const where = HOST.includes(":") ? `[${HOST}]` : HOST;
  const port = server.address().port;
  say(`listening on ws://${where}:${port}/ (host= to 443${TARGET ? `, target ${TARGET.host}:${TARGET.port}` : ""})`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
