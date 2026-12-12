// src/net/window.js: several segments in flight on v86's TCP connections.
//
// Why this suite exists: v86's sender is stop-and-wait, one 1460-byte segment
// until the guest acknowledges it, and Linux delays acknowledging a lone
// segment by about 40 ms, so a download into the machine ran at ~34 KB/s
// (python3's 8.7 MB package: 254 s in the machine, 0.59 s on the same
// computer). The connection here is v86's, as libv86.js has it: its ring
// buffer (Db) copied whole, and the parts of its TCP connection (Mb) a
// download passes through -- write(), pump(), close() and process()'s
// acknowledgement branch -- copied line for line, frames as objects where v86
// encodes them. The guest is a model of what matters: a receive ring of eight
// frames (the ne2k's, under Linux's driver) that drops what does not fit, an
// acknowledgement at once for every second segment and after 40 ms for a lone
// one, and in-order delivery only, so a dropped frame must be sent again.

import { widenWindow, peekAt, WINDOW_SEGMENTS, RESEND_MS } from "./net/window.js";

let passed = 0, failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `   [${detail}]` : ""}`); }
}
const eq = (name, a, b) => check(name, JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} !== ${JSON.stringify(b)}`);

// libv86.js's Db (GrowableRingbuffer), as it is.
class Db {
  constructor(a, b) { a = Math.min(a, 16); this.maximum_capacity = b ? Math.max(b, a) : 0; this.length = this.head = this.tail = 0; this.buffer = new Uint8Array(a); }
  write(a) {
    const b = a.length; let c = this.length + b; let d = this.buffer.length;
    if (d < c) { for (; d < c;) d *= 2; c = new Uint8Array(d); this.peek(c); this.tail = 0; this.head = this.length; this.buffer = c; }
    c = this.buffer; const e = this.head + b;
    if (e > d) { const f = d - this.head; c.set(a.subarray(0, f), this.head); c.set(a.subarray(f)); } else c.set(a, this.head);
    this.head = e % d; this.length += b;
  }
  peek(a) {
    const b = Math.min(this.length, a.length);
    if (b) { const e = this.buffer; let c = e.length, d = this.tail + b; if (d > c) { d %= c; c -= this.tail; a.set(e.subarray(this.tail)); a.set(e.subarray(0, d), c); } else a.set(e.subarray(this.tail, d)); }
    return b;
  }
  remove(a) { a > this.length && (a = this.length); a && (this.tail = (this.tail + a) % this.buffer.length, this.length -= a); return a; }
}

// libv86.js's Mb, the parts a download passes through, established.
class Mb {
  constructor(net) {
    this.mtu = 1500; this.state = "established"; this.net = net;
    this.send_buffer = new Db(2048, 0); this.send_chunk_buf = new Uint8Array(this.mtu - 20 - 20);
    this.delayed_send_fin = this.in_active_close = false; this.seq = 1000; this.ack = 5000;
    this.last_received_ackn = 1000; this.pending = false;
  }
  ipv4_reply() { return { tcp: { ackn: this.ack, seq: this.seq, ack: true } }; }
  write(a) { this.in_active_close || this.send_buffer.write(a); this.pump(); }
  close() {
    if (this.in_active_close) return;
    this.in_active_close = true;
    const a = "fin-wait-1";
    if (this.send_buffer.length || this.pending) { this.delayed_send_fin = true; this.delayed_state = a; }
    else { this.state = a; const r = this.ipv4_reply(); r.tcp.fin = true; this.net.receive(r); }
    this.pump();
  }
  process(a) {
    this.last = a;
    const b = a.tcp.ackn - this.last_received_ackn;
    if (b > 0) {
      this.last_received_ackn = a.tcp.ackn; this.send_buffer.remove(b); this.seq += b; this.pending = false;
      if (this.delayed_send_fin && !this.send_buffer.length) {
        this.delayed_send_fin = false; this.state = this.delayed_state;
        const r = this.ipv4_reply(); r.tcp.fin = true; this.net.receive(r); return;
      }
    } else if (b < 0) { this.net.receive({ tcp: { rst: true } }); return; }
    this.pump();
  }
  pump() {
    if (this.send_buffer.length && !this.pending) {
      const a = this.send_chunk_buf, b = this.send_buffer.peek(a), c = this.ipv4_reply();
      c.tcp.psh = true; c.tcp_data = a.slice(0, b);  // v86 encodes the frame at once; a copy stands for that
      this.net.receive(c); this.pending = true;
    }
  }
}

/**
 * A connection and a guest on one virtual clock. The guest runs 1 ms after
 * frames reach it (a turn of the emulator), takes what is in order, and
 * acknowledges every second segment at once and a lone one 40 ms later.
 */
function world({ widen = true, ring = 8, window = 65535, drop = () => false, segments, resendMs } = {}) {
  let now = 0;
  const timers = [];
  const at = (ms, fn) => { const t = { at: now + ms, fn }; timers.push(t); return t; };
  const cancel = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
  const guest = { next: 1000, got: [], queue: [], unacked: 0, delack: null, frames: 0, dropped: 0, fins: 0, seqs: [], maxQueue: 0, win: window };
  let conn;
  const sendAck = () => {
    guest.unacked = 0;
    if (guest.delack) { cancel(guest.delack); guest.delack = null; }
    conn.process({ tcp: { ack: true, ackn: guest.next, seq: 5000, winsize: guest.win }, tcp_data: new Uint8Array(0) });
  };
  let turn = null;
  const run = () => {
    turn = null;
    const frames = guest.queue.splice(0);
    for (const f of frames) {
      if (f.tcp.fin) { guest.fins++; continue; }
      if (f.tcp.seq !== guest.next) continue;  // out of order: dropped, the next acknowledgement says where it is
      guest.got.push(f.tcp_data);
      guest.next += f.tcp_data.length;
      guest.unacked++;
    }
    if (guest.unacked >= 2) sendAck();
    else if (guest.unacked === 1 && !guest.delack) guest.delack = at(40, () => { guest.delack = null; sendAck(); });
  };
  const net = {
    receive(frame) {
      guest.frames++;
      if (frame.tcp_data) guest.seqs.push(frame.tcp.seq);
      if (guest.queue.length >= ring || (frame.tcp_data && drop(frame))) { guest.dropped++; return; }
      guest.queue.push(frame);
      guest.maxQueue = Math.max(guest.maxQueue, guest.queue.length);
      if (!turn) turn = at(1, run);
    }
  };
  conn = new Mb(net);
  conn.last = { tcp: { winsize: window } };
  const patched = widen ? widenWindow(conn, {
    ...(segments ? { segments } : {}), ...(resendMs ? { resendMs } : {}),
    setTimer: (fn, ms) => at(ms, fn), clearTimer: cancel
  }) : false;
  const advance = (limit = 1e7) => {
    while (timers.length) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers.shift();
      if (t.at > limit) { timers.unshift(t); break; }
      now = t.at;
      t.fn();
    }
  };
  const received = () => {
    const out = new Uint8Array(guest.got.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of guest.got) { out.set(c, o); o += c.length; }
    return out;
  };
  return { conn, guest, advance, received, patched, clock: () => now };
}

const bytes = (n, seed = 7) => { const b = new Uint8Array(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; } return b; };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

console.log("\npeekAt");
{
  const r = new Db(16, 0);
  r.write(bytes(10)); r.remove(8); r.write(bytes(12, 3));  // 14 bytes, wrapped round a 16-byte buffer
  const whole = new Uint8Array(14); r.peek(whole);
  const out = new Uint8Array(5);
  eq("reads past the start, across the wrap", [peekAt(r, 6, out), [...out]], [5, [...whole.subarray(6, 11)]]);
  eq("and stops at the end", peekAt(r, 12, new Uint8Array(5)), 2);
  eq("nothing past the end", peekAt(r, 14, new Uint8Array(5)), 0);
  const odd = { length: 14, peek: (o) => r.peek(o) };
  const out2 = new Uint8Array(5);
  eq("a ring of another shape is read through its peek()", [peekAt(odd, 6, out2), [...out2]], [5, [...whole.subarray(6, 11)]]);
}

console.log("\nv86 as it is: one segment at a time");
{
  const w = world({ widen: false });
  const data = bytes(100 * 1460);
  w.conn.write(data);
  eq("one segment goes out before an acknowledgement", w.guest.frames, 1);
  w.advance();
  check("all of it arrives", same(w.received(), data));
  check("at one lone segment per 40 ms", w.clock() >= 100 * 40, `${w.clock()} ms`);
}

console.log("\nwidened");
{
  const w = world();
  check("v86's connection is patched", w.patched === true);
  check("and only once", widenWindow(w.conn) === false);
  const data = bytes(100 * 1460);
  w.conn.write(data);
  eq(`${WINDOW_SEGMENTS} segments go out at once`, w.guest.frames, WINDOW_SEGMENTS);
  eq("each at its own sequence number", w.guest.seqs, [0, 1, 2, 3, 4, 5].map((i) => 1000 + i * 1460));
  check("and v86's own fields are as they were", w.conn.seq === 1000 && w.conn.send_buffer.length === data.length && w.conn.pending === true);
  w.advance();
  check("all of it arrives, in order", same(w.received(), data));
  const slow = world({ widen: false });
  slow.conn.write(data); slow.advance();
  check("many times sooner", w.clock() * 20 < slow.clock(), `${w.clock()} ms against ${slow.clock()} ms`);
  eq("nothing was dropped or sent again", [w.guest.dropped, w.guest.frames], [0, 100]);
  check("the guest's ring never held more than it can", w.guest.maxQueue <= 8, String(w.guest.maxQueue));
  eq("v86's buffer and sequence number end where the guest is", [w.conn.send_buffer.length, w.conn.seq, w.conn.pending], [0, 1000 + data.length, false]);
}
{
  const w = world();
  const data = bytes(10 * 1460 + 333);
  w.conn.write(data.subarray(0, 4000));
  w.conn.write(data.subarray(4000));
  w.advance();
  check("writes in pieces and a short last segment arrive whole", same(w.received(), data));
}

console.log("\nthe guest's window");
{
  const w = world({ window: 3000 });
  w.conn.write(bytes(20 * 1460));
  eq("no more than the guest said it takes", w.guest.seqs.length, 3);
  check("the third segment cut to fit it", w.guest.seqs[2] === 1000 + 2920);
  w.advance();
  check("and all of it arrives", same(w.received(), bytes(20 * 1460)));
}
{
  const w = world({ window: 0 });
  w.conn.write(bytes(5000));
  eq("a zero window sends nothing", w.guest.frames, 0);
  w.guest.win = 65535;
  w.conn.process({ tcp: { ack: true, ackn: 1000, seq: 5000, winsize: 65535 }, tcp_data: new Uint8Array(0) });
  w.advance();
  check("and its update starts it", same(w.received(), bytes(5000)));
}

console.log("\na dropped frame");
{
  let dropped = false;
  const w = world({ drop: (f) => !dropped && f.tcp.seq === 1000 + 2 * 1460 && (dropped = true) });
  const data = bytes(40 * 1460);
  w.conn.write(data);
  w.advance();
  check("is sent again from the last acknowledged byte, and all of it arrives", same(w.received(), data));
  check(`after ${RESEND_MS} ms without an acknowledgement`, w.clock() >= RESEND_MS, `${w.clock()} ms`);
}
{
  const w = world({ ring: 3 });
  const data = bytes(30 * 1460);
  w.conn.write(data);
  w.advance();
  check("a ring smaller than the burst loses frames and still gets all of it", w.guest.dropped > 0 && same(w.received(), data),
    `${w.guest.dropped} dropped`);
}

console.log("\nclosing");
{
  const w = world();
  const data = bytes(9 * 1460);
  w.conn.write(data);
  w.conn.close();
  eq("the FIN waits for what is in flight", w.guest.fins + w.guest.queue.filter((f) => f.tcp.fin).length, 0);
  w.advance();
  check("and follows it, once all of it is acknowledged", same(w.received(), data) && w.guest.fins === 1 && w.conn.state === "fin-wait-1");
}
{
  const w = world();
  w.conn.close();
  w.advance();
  eq("closed with nothing to send, at once", w.guest.fins, 1);
}

console.log("\nnot v86's shape");
{
  check("no connection", widenWindow(null) === false);
  check("no pump", widenWindow({ process() {}, send_buffer: new Db(16, 0), send_chunk_buf: new Uint8Array(10), seq: 0 }) === false);
  check("no send buffer", widenWindow({ pump() {}, process() {}, send_chunk_buf: new Uint8Array(10), seq: 0 }) === false);
  const c = { pump() {}, process() {}, send_buffer: new Db(16, 0), send_chunk_buf: new Uint8Array(10) };
  check("no sequence number", widenWindow(c) === false && !c.rrdWindow);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
