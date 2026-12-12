// Several segments in flight on v86's TCP connections to the guest.
//
// v86 ends the guest's TCP in the page (fake_network.js, built into
// libv86.js), and its sender is stop-and-wait: pump() sends one segment of at
// most 1460 bytes, sets `pending`, and sends nothing more until the guest
// acknowledges it. Linux delays the acknowledgement of a lone segment (it
// acknowledges every second one at once, a lone one when its delayed-ACK timer
// fires, about 40 ms), so a download into the machine ran at one segment per
// 40 ms. Measured with smoke-projects --apk-timing: python3's 8.7 MB package
// took 254 s in the machine through the relay and 0.59 s fetched by the same
// computer, and apk used 19 s of CPU across a 615 s download -- the machine
// waited, at about 34 KB/s.
//
// widenWindow() patches one connection, its own properties only (vendor/ is
// left as it is): pump() sends up to `segments` segments past the last byte
// the guest acknowledged, each through v86's own pump with the sequence number
// and the send buffer's view moved to that segment, so v86 still builds every
// frame. process() first counts what an acknowledgement covers, then hands the
// packet to v86, whose own bookkeeping (the buffer's removal, `seq`) is the
// same as for one segment, since an acknowledgement is cumulative.
//
// Two limits come from the guest's card. The ne2k drops a frame when its
// receive ring is full (ne2k's receive() in libv86.js; Linux's driver leaves
// it 52 pages of 256 bytes, eight full frames), so at most six segments go out
// at once, and fewer when the guest's advertised window is smaller. And v86
// never retransmits: a dropped frame left the connection waiting forever even
// before this, one segment at a time. So a burst that goes unacknowledged for
// RESEND_MS is sent again from the last acknowledged byte (go-back-N); the
// guest keeps what it already has and acknowledges past it.
//
// A connection whose shape is not v86's (another build, a test's fake) is left
// as it is: the page then downloads as slowly as before, never wrongly.

/** Segments in flight at most: six full frames, under the ne2k ring's eight. */
export const WINDOW_SEGMENTS = 6;

/** A burst unacknowledged this long is sent again from the last acknowledged byte. */
export const RESEND_MS = 200;

/** `out.length` bytes (or fewer) of a v86 ring buffer, `offset` past its start, without consuming them. */
export function peekAt(ring, offset, out) {
  const n = Math.max(0, Math.min(ring.length - offset, out.length));
  if (!n) return 0;
  const buf = ring.buffer;
  if (buf instanceof Uint8Array && Number.isInteger(ring.tail)) {
    const cap = buf.length;
    const start = (ring.tail + offset) % cap;
    const first = Math.min(n, cap - start);
    out.set(buf.subarray(start, start + first));
    if (n > first) out.set(buf.subarray(0, n - first), first);
    return n;
  }
  // Not the ring this was written against: read from the start and cut.
  const all = new Uint8Array(offset + n);
  ring.peek(all);
  out.set(all.subarray(offset, offset + n));
  return n;
}

/**
 * Let `conn`, one of v86's TCP connections, keep several segments in flight.
 * Returns whether it was patched.
 */
export function widenWindow(conn, {
  segments = WINDOW_SEGMENTS, resendMs = RESEND_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t)
} = {}) {
  if (!conn || conn.rrdWindow) return false;
  const real = conn.send_buffer;
  const chunk = conn.send_chunk_buf;
  if (typeof conn.pump !== "function" || typeof conn.process !== "function" ||
      !real || typeof real.peek !== "function" || typeof real.length !== "number" ||
      !(chunk instanceof Uint8Array) || !chunk.length || typeof conn.seq !== "number") return false;
  const pump = conn.pump;
  const process = conn.process;
  const mss = chunk.length;
  // Bytes sent past the last acknowledged one.
  let inflight = 0;
  let timer = null;
  // What v86's pump reads as its send buffer while one segment past the first is sent.
  const view = {
    get length() { return real.length - inflight; },
    peek(out) { return peekAt(real, inflight, out); }
  };
  const disarm = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const resend = () => {
    timer = null;
    if (!inflight || conn.state === "closed") return;
    inflight = 0;
    conn.pending = false;
    conn.pump();
  };

  conn.process = function (packet) {
    const tcp = packet && packet.tcp;
    if (tcp && tcp.ack && !tcp.syn && !tcp.rst && typeof this.last_received_ackn === "number") {
      const acked = tcp.ackn - this.last_received_ackn;
      if (acked > 0) {
        inflight = Math.max(0, inflight - acked);
        disarm();
      }
    }
    return process.call(this, packet);
  };

  conn.pump = function () {
    // The guest's own window, when it has said one: zero sends nothing, and its
    // window update (a packet, so process() and this pump again) resumes.
    const said = this.last && this.last.tcp && this.last.tcp.winsize;
    const limit = Math.min(segments * mss, typeof said === "number" ? said : Infinity);
    while (real.length > inflight && inflight < limit) {
      const size = Math.min(mss, real.length - inflight, limit - inflight);
      const seq = this.seq;
      this.seq = seq + inflight;
      this.send_buffer = size < mss ? { length: size, peek: (out) => peekAt(real, inflight, out.subarray(0, size)) } : view;
      this.pending = false;
      try { pump.call(this); } finally {
        this.send_buffer = real;
        this.seq = seq;
      }
      inflight += size;
    }
    this.pending = inflight > 0;
    if (inflight > 0 && timer === null) timer = setTimer(resend, resendMs);
  };

  conn.rrdWindow = true;
  return true;
}
