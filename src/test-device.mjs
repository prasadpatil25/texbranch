// Tests for the v86 device wrapper, against a fake emulator.
//
// The emulator itself needs a browser, but everything this wrapper does can be
// exercised offline: finding the buffer, intercepting writes, coalescing ranges,
// reading chunks back, and refusing the configurations that would corrupt a
// machine. Run with: node src/test-device.mjs

import { V86Device, serialFlush, guardPartReads } from "./device/v86.js";
import { Machine, restore } from "./core/machine.js";
import { Governor } from "./core/governor.js";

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

const DISK = 4 * 1024 * 1024;
const CHUNK = 256 * 1024;
const enc = new TextEncoder();

/** A buffer with v86's contract: get(offset, len, cb), set(offset, data, cb). */
function makeBuffer(size, { streamed = false } = {}) {
  const bytes = new Uint8Array(size);
  const buffer = {
    byteLength: size,
    load() { return Promise.resolve(); },
    get(offset, length, fn) { fn(bytes.subarray(offset, offset + length)); },
    set(offset, data, fn) { bytes.set(data, offset); if (fn) fn(); }
  };
  if (streamed) buffer.block_cache = new Map();
  return { buffer, bytes };
}

/** An emulator shaped like v86's, including the sound card decoy. */
function makeEmulator(buffer, { includeIde = true } = {}) {
  const sb16 = {
    // Same shape as a block buffer. A naive search finds this first.
    dma_syncbuffer: { get() {}, set() {}, load() {}, get_buffer() {} }
  };
  const ide = includeIde
    ? { primary: { master: { buffer }, slave: { buffer: null } }, secondary: { master: { buffer: null } } }
    : undefined;
  return {
    v86: { cpu: { devices: { sb16, ...(ide ? { ide } : {}) } } },
    _listeners: {},
    add_listener(event, fn) { (this._listeners[event] ||= []).push(fn); },
    serial0_send(text) { this._sent = (this._sent || "") + text; },
    emit(event, value) { for (const fn of this._listeners[event] || []) fn(value); }
  };
}

const noFlush = async () => {};

// ---------------------------------------------------------------- attachment

console.log("\nfinding the device");
{
  const { buffer } = makeBuffer(DISK);
  const emulator = makeEmulator(buffer);
  const device = new V86Device({ emulator, diskSize: DISK, flush: noFlush });
  check("attaches on the known path", device.attach());
  eq("and reports where it attached", device.bufferPath, "v86.cpu.devices.ide.primary.master.buffer");
  check("attaching twice is harmless", device.attach());
  check("an in-memory buffer is not reported as streamed", device.streamed === false);
}
{
  const { buffer } = makeBuffer(DISK, { streamed: true });
  const device = new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK, flush: noFlush });
  device.attach();
  check("a streamed buffer is recognised", device.streamed === true);
}
{
  // With no IDE device the search must not settle for the sound card, whose DMA
  // buffer has the same shape. Wrapping it would capture nothing at all.
  const device = new V86Device({
    emulator: makeEmulator(null, { includeIde: false }), diskSize: DISK, flush: noFlush
  });
  check("the sound card's buffer is not mistaken for the disk", !device.attach());
}
{
  const { buffer } = makeBuffer(DISK);
  const emulator = makeEmulator(buffer);
  const a = new V86Device({ emulator, diskSize: DISK, flush: noFlush });
  a.attach();
  const b = new V86Device({ emulator, diskSize: DISK, flush: noFlush });
  check("a second wrapper does not double-wrap", b.attach() && b.buffer === a.buffer);
  a.detach();
  check("detach restores the original method", typeof buffer.set === "function");
}

// ------------------------------------------------------------- configuration

console.log("\nrefusing configurations that would corrupt a machine");
{
  const { buffer } = makeBuffer(DISK);
  let refused = false;
  try { new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK }); }
  catch (err) { refused = /flush strategy is required/.test(err.message); }
  check("a device without a flush strategy is refused", refused);

  let misaligned = false;
  try { new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK + 1, flush: noFlush }); }
  catch (err) { misaligned = /multiple of 256/.test(err.message); }
  check("a misaligned disk size is refused", misaligned);
}

// ---------------------------------------------------------------- capture

console.log("\nhydrating while the guest writes");
{
  // A buffer that calls back on a later turn, as a buffer backed by storage
  // would. writeRaw used to switch capture off until the callback, so a guest
  // write landing in between was never recorded, and never committed.
  const bytes = new Uint8Array(DISK);
  const pending = [];
  const buffer = {
    byteLength: DISK,
    load() { return Promise.resolve(); },
    get(offset, length, fn) { fn(bytes.subarray(offset, offset + length)); },
    set(offset, data, fn) { bytes.set(data, offset); if (fn) pending.push(fn); }
  };
  const device = new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK, flush: noFlush });
  device.attach();
  device.start();
  const hydrating = device.writeRaw(0, new Uint8Array(CHUNK).fill(7));
  buffer.set(2 * CHUNK, enc.encode("the guest, mid-hydration"));
  for (const fn of pending.splice(0)) fn();
  await hydrating;
  eq("the guest's write during hydration is recorded", device.pending(),
     [{ offset: 2 * CHUNK, length: 24 }]);
  eq("and the hydrating write is not", device.pending().filter((r) => r.offset === 0).length, 0);
  check("capture is still on afterwards", device.capturing);
}
{
  // A second device on a buffer another already wrapped writes through the
  // same unwrapped setter, rather than through the wrapper as the guest.
  const { buffer } = makeBuffer(DISK);
  const emulator = makeEmulator(buffer);
  const a = new V86Device({ emulator, diskSize: DISK, flush: noFlush });
  a.attach();
  a.start();
  const b = new V86Device({ emulator, diskSize: DISK, flush: noFlush });
  b.attach();
  await b.writeRaw(0, new Uint8Array(512).fill(1));
  eq("a hydrating write by the second device is not recorded by the first", a.pending().length, 0);
  a.detach();
  check("and detaching forgets the setter it kept", buffer.__machineOriginal === undefined);
}

console.log("\ncapturing writes");
{
  const { buffer, bytes } = makeBuffer(DISK);
  const device = new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK, flush: noFlush });
  device.attach();

  buffer.set(0, enc.encode("before capture is armed"));
  eq("writes before start() are ignored", device.pending().length, 0);

  device.start();
  buffer.set(1024, new Uint8Array(512));
  eq("a write is recorded once armed", device.pending().length, 1);
  eq("with its offset and length", device.pending()[0], { offset: 1024, length: 512 });

  buffer.set(1536, new Uint8Array(512));
  eq("an adjacent write coalesces", device.pending().length, 1);
  eq("into one wider range", device.pending()[0], { offset: 1024, length: 1024 });

  buffer.set(3 * 1024 * 1024, new Uint8Array(256));
  eq("a distant write starts a new range", device.pending().length, 2);

  eq("the payload still reached the underlying buffer", bytes[1024], 0);
  eq("byte accounting tracks the transfers", device.stats.bytes, 512 + 512 + 256);

  const sealed = device.seal();
  eq("sealing returns the epoch", sealed.length, 2);
  eq("and empties it", device.pending().length, 0);

  device.stop();
  buffer.set(2048, new Uint8Array(16));
  eq("writes after stop() are ignored", device.pending().length, 0);
}
{
  // Ranges, not payloads. A wrapper that kept copies would hold a second disk in
  // the tab; filling 220 MB is the case that makes this matter.
  const { buffer } = makeBuffer(DISK);
  const device = new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK, flush: noFlush });
  device.attach();
  device.start();
  const payload = new Uint8Array(64 * 1024);
  for (let i = 0; i < 32; i++) buffer.set(i * 128 * 1024, payload);
  const recorded = JSON.stringify(device.pending()).length;
  check("the epoch stays tiny next to the data written", recorded < 2000,
        `${recorded} bytes of range log for 2 MB written`);
}

// ------------------------------------------------------------------ reading

console.log("\nreading chunks back");
{
  const { buffer, bytes } = makeBuffer(DISK);
  bytes.fill(0xCD);
  bytes.set(enc.encode("written on top of the base"), 0);
  const device = new V86Device({ emulator: makeEmulator(buffer), diskSize: DISK, flush: noFlush });
  device.attach();

  const chunk = await device.readChunk(0, CHUNK);
  eq("a chunk comes back at chunk size", chunk.length, CHUNK);
  eq("carrying what was written", new TextDecoder().decode(chunk.subarray(0, 26)),
     "written on top of the base");
  eq("and the base content behind it", chunk[100], 0xCD);

  const later = await device.readChunk(3, CHUNK);
  eq("an untouched chunk is base content, not zeros", later[0], 0xCD);

  let rejected = false;
  try { await device.readChunk(999, CHUNK); } catch { rejected = true; }
  check("reading past the device end is refused", rejected);

  let misaligned = false;
  try { await device.readChunk(0, 100); } catch (err) {
    misaligned = /multiple of 256/.test(err.message);
  }
  check("a misaligned chunk size is refused", misaligned);
}
{
  // The last chunk of a disk that is not a whole number of chunks.
  const size = 3 * CHUNK + 512;
  const { buffer } = makeBuffer(size);
  const device = new V86Device({ emulator: makeEmulator(buffer), diskSize: size, flush: noFlush });
  device.attach();
  const tail = await device.readChunk(3, CHUNK);
  eq("the final short chunk is clamped to the device", tail.length, 512);
}

// -------------------------------------------------------------- serial flush

console.log("\nflushing the guest");
/** The guest sits at its prompt, which is the only state a flush may be sent in. */
const showPrompt = (emulator, text = "\r\n~% ") => {
  for (const ch of text) emulator.emit("serial0-output-byte", ch.charCodeAt(0));
};
{
  const { buffer } = makeBuffer(DISK);
  const emulator = makeEmulator(buffer);
  const flush = serialFlush(emulator, { prompt: /~%\s*$/, timeoutMs: 2000 });

  showPrompt(emulator);
  const done = flush();
  await new Promise((r) => setTimeout(r, 20));
  // The flush asks for an exit status rather than watching for a prompt.
  // Spotting a prompt is a guess about what output means, and this is the call
  // where guessing wrong loses the user's most recent writes.
  check("the flush command carries a status marker",
        (emulator._sent || "").includes("sync; echo flushed=$?"), emulator._sent);
  for (const ch of "\r\nflushed=0\r\n~% ") emulator.emit("serial0-output-byte", ch.charCodeAt(0));
  await done;
  check("it resolves on the status, not on the prompt", true);
}
{
  // A flush that failed must not be reported as success. Committing after one
  // writes out a machine whose newest data is still in page cache.
  const emulator = makeEmulator(makeBuffer(DISK).buffer);
  const flush = serialFlush(emulator, { timeoutMs: 2000 });
  showPrompt(emulator, "\r\n$ ");
  const done = flush();
  await new Promise((r) => setTimeout(r, 20));
  for (const ch of "\r\nsync: I/O error\r\nflushed=1\r\n~% ") {
    emulator.emit("serial0-output-byte", ch.charCodeAt(0));
  }
  let message = "";
  try { await done; } catch (err) { message = err.message; }
  check("a nonzero status is raised rather than ignored",
        /failed in the guest with status 1/.test(message), message);
}
{
  const emulator = makeEmulator(makeBuffer(DISK).buffer);
  const flush = serialFlush(emulator, { prompt: /~%\s*$/, timeoutMs: 250 });
  showPrompt(emulator);
  let timedOut = false;
  try { await flush(); } catch (err) { timedOut = /did not report back/.test(err.message); }
  check("a guest that never responds fails loudly rather than syncing anyway", timedOut);
}
{
  // A prompt alone is no longer enough, which is the point: the earlier version
  // watched for one and could be satisfied by output that meant nothing.
  const emulator = makeEmulator(makeBuffer(DISK).buffer);
  const flush = serialFlush(emulator, { prompt: /~%\s*$/, timeoutMs: 300 });
  showPrompt(emulator);
  const done = flush();
  await new Promise((r) => setTimeout(r, 20));
  for (const ch of "\r\n~% ") emulator.emit("serial0-output-byte", ch.charCodeAt(0));
  let refused = false;
  try { await done; } catch { refused = true; }
  check("a bare prompt does not count as a completed flush", refused);
}
{
  // A coloured prompt was the earlier failure here. The status marker is
  // unaffected by colour, which is the reason to prefer it.
  const emulator = makeEmulator(makeBuffer(DISK).buffer);
  const flush = serialFlush(emulator, { timeoutMs: 2500 });
  showPrompt(emulator, "\r\n$ ");
  const done = flush();
  await new Promise((r) => setTimeout(r, 20));
  const ESC = String.fromCharCode(0x1b);
  for (const ch of "\r\nflushed=0\r\n" + ESC + "[1;32m~%" + ESC + "[m ") {
    emulator.emit("serial0-output-byte", ch.charCodeAt(0));
  }
  let ok = true;
  try { await done; } catch { ok = false; }
  check("colour around the prompt cannot affect the result", ok);
}
{
  // The flush command is keystrokes to whatever owns the console. With an
  // editor open, sending it would put "sync; echo flushed=$?" into the user's
  // file and then wait a minute for a status that never comes.
  const emulator = makeEmulator(makeBuffer(DISK).buffer);
  const flush = serialFlush(emulator, { prompt: /~%\s*$/, timeoutMs: 300 });
  showPrompt(emulator, "\r\n~% vim notes.txt\r\n~\r\n~\r\n-- INSERT --");
  let refused = "";
  try { await flush(); } catch (err) { refused = err.message; }
  check("a guest that is not at its prompt is refused", /not at a shell prompt/.test(refused), refused);
  check("and nothing was typed into it", !(emulator._sent || "").includes("sync"), emulator._sent);
}

// ------------------------------------------------- the wrapper drives the engine

console.log("\nend to end through the real device wrapper");
{
  // The same fake host as the engine suite, kept minimal here.
  class FakeHost {
    static get capabilities() {
      return { orphanCommit: true, casRef: true, batchCommit: false, maxBodyBytes: 1e9 };
    }
    constructor() {
      this.objects = new Map(); this.trees = new Map(); this.commits = new Map();
      this.branches = new Map(); this.requestCount = 0; this.governor = null; this._n = 0;
    }
    async resolveRef(b) {
      const head = this.branches.get(b);
      return head ? { commit: head, tree: this.commits.get(head).tree } : null;
    }
    async readTree(t) { return this.trees.get(t).map((e) => ({ path: e.path, id: e.id, size: 0 })); }
    async readObject(id) { return this.objects.get(id); }
    async commit({ branch, files, parent = null, orphan = false }) {
      for (const f of files) if (!f.skipUpload) this.objects.set(f.id, f.bytes);
      const tree = `t${++this._n}`;
      this.trees.set(tree, files.map((f) => ({ path: f.path, id: f.id })));
      const commit = `c${++this._n}`;
      this.commits.set(commit, { tree, parents: orphan || !parent ? [] : [parent] });
      const current = this.branches.get(branch) || null;
      if (!orphan && current !== parent) { const e = new Error("not a fast forward"); e.status = 422; throw e; }
      this.branches.set(branch, commit);
      return { commit, requests: files.length + 3 };
    }
  }

  const { buffer, bytes } = makeBuffer(DISK);
  bytes.fill(0x7F); // a base image with content, so the zeros bug would show
  const emulator = makeEmulator(buffer);

  let flushed = 0;
  const device = new V86Device({
    emulator, diskSize: DISK, flush: async () => { flushed++; }
  });
  device.attach();
  device.start();

  const host = new FakeHost();
  const machine = new Machine({
    host, device, branch: "machine",
    governor: new Governor({ ratePerMin: 6e6, concurrency: 8 })
  });
  await machine.load({
    diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: false
  });

  const written = "state written through the wrapped device";
  buffer.set(0, enc.encode(written));
  const result = await machine.sync({ message: "through the wrapper" });
  eq("one chunk was dirtied", result.chunks, 1);
  eq("and uploaded", result.uploaded, 1);
  check("the engine flushed through the wrapper", flushed === 1);

  const restored = await restore({
    host, branch: "machine", fetchBase: async () => bytes.slice()
  });
  eq("the restored disk carries the write",
     new TextDecoder().decode(restored.disk.subarray(0, written.length)), written);
  eq("and base content everywhere else", restored.disk[DISK - 1], 0x7F);
}

// ---------------------------------------------------------- part-file reads

console.log("\nreading back writes through a part-file buffer");
{
  // libv86's part-file buffer (`Aa`), as far as reads go, with its order kept:
  // a fetched part is copied into the answer, then handle_read keeps the
  // written blocks in the cache. 1 KB parts over a 4 KB image of 0xaa bytes.
  const PART = 1024;
  const partfileBuffer = () => {
    const block_cache = new Map();
    const buffer = {
      basename: "tex-disk-", block_cache, fixed_chunk_size: PART,
      get_from_cache(offset, length) {
        for (let i = 0; i < length / 256; i++) if (!block_cache.get(offset / 256 + i)) return undefined;
        const out = new Uint8Array(length);
        for (let i = 0; i < length / 256; i++) out.set(block_cache.get(offset / 256 + i), 256 * i);
        return out;
      },
      handle_read(offset, length, bytes) {
        for (let i = 0; i < length / 256; i++) {
          const cached = block_cache.get(offset / 256 + i);
          if (cached) bytes.set(cached, 256 * i);
          else block_cache.set(offset / 256 + i, bytes.slice(256 * i, 256 * (i + 1)));
        }
      },
      set(offset, data, callback) {
        for (let i = 0; i < data.length / 256; i++) block_cache.set(offset / 256 + i, data.slice(256 * i, 256 * (i + 1)));
        callback?.();
      },
      get(offset, length, callback) {
        const hit = buffer.get_from_cache(offset, length);
        if (hit) return callback(hit);
        const first = Math.floor(offset / PART);
        const parts = Math.ceil((offset - first * PART + length) / PART);
        const answer = new Uint8Array(parts * PART);
        setTimeout(() => {
          for (let p = 0; p < parts; p++) {
            const fetched = new Uint8Array(PART).fill(0xaa);
            answer.set(fetched, p * PART);                      // copied first...
            buffer.handle_read((first + p) * PART, PART, fetched); // ...writes kept after
          }
          callback(answer.subarray(offset - first * PART, offset - first * PART + length));
        }, 0);
      }
    };
    return buffer;
  };
  const read = (buffer, offset, length) => new Promise((resolve) => buffer.get(offset, length, resolve));

  // Hydration writes one 256-byte block into a part nothing has read yet.
  const bare = partfileBuffer();
  bare.set(1024 + 256, new Uint8Array(256).fill(0x11));
  const before = await read(bare, 1024, 1024);
  check("unguarded, the part's fetch hides the write it holds (the fault being guarded)",
        before[256] === 0xaa, `byte ${before[256]}`);

  const guarded = partfileBuffer();
  check("a part-file buffer is guarded", guardPartReads(guarded));
  guarded.set(1024 + 256, new Uint8Array(256).fill(0x11));
  const after = await read(guarded, 1024, 1024);
  check("guarded, the write comes back", after[256] === 0x11 && after[511] === 0x11, `byte ${after[256]}`);
  check("and the rest of the part is the image's", after[0] === 0xaa && after[1023] === 0xaa);
  // Sector-aligned, as IDE reads are: half image, half write, in a part not
  // fetched before.
  guarded.set(2048 + 512, new Uint8Array(256).fill(0x22));
  const across = await read(guarded, 2048 + 256, 512);
  check("a read across a written block's edge is stitched from both",
        across[0] === 0xaa && across[255] === 0xaa && across[256] === 0x22 && across[511] === 0x22,
        `${across[255]},${across[256]}`);
  check("guarding twice does nothing", !guardPartReads(guarded));
  check("a raw-file buffer is left alone", !guardPartReads({ block_cache: new Map(), get() {}, get_from_cache() {} }));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
