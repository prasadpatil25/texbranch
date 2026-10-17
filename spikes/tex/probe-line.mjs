// Where does a long serial line lose its bytes?
//
// run.mjs wedged on a 2870-byte `apk add` line; a 1035-byte probe came back
// with its last 13 bytes missing and a spurious newline, so ash saw a truncated
// command and died on the redirect. The UART queue is unbounded (input[] with a
// shift on every read), so the bytes are not obviously dropped at the device.
//
// The probe has the guest count what it received: `printf %s AAAA... | wc -c`
// prints one number, small enough that the runner's 400-character tail window
// can never cut the answer (counting A's in the output line directly was wrong
// -- the window truncates them and looks like loss). Delivery modes separate a
// burst problem from a guest-side limit:
//
//   burst   everything in one serial0_send, the way makeRunner sends today
//   chunks  split into 512-byte sends with a pause between them
//   slow    one byte every 2 ms, far slower than any buffer could fill
//
// If burst fails below its true capacity and chunked works, the fix belongs in
// how sends are delivered. If all three stop at the same size the limit is in
// the guest and lines simply have to stay short.
//
// Run: node spikes/tex/probe-line.mjs

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import { CMDLINE } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

function fakeDom() {
  const node = {
    className: "", innerHTML: "", children: [],
    scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    get firstChild() { return this.children[0] || null; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; }
  };
  node.ownerDocument = { createElement: () => fakeDom() };
  return node;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot() {
  const term = new Terminal(fakeDom());
  const emulator = new V86({
    wasm_path: join(ROOT, "vendor", "v86", "v86.wasm"),
    memory_size: 128 * 1024 * 1024,
    vga_memory_size: 2 * 1024 * 1024,
    bios: { url: join(ROOT, "spike-c", "bios", "seabios.bin") },
    vga_bios: { url: join(ROOT, "spike-c", "bios", "vgabios.bin") },
    bzimage: { url: join(ROOT, "guest", "bzimage-linux4.bin") },
    initrd: { url: join(ROOT, "guest", "initramfs.cpio.gz") },
    cmdline: CMDLINE,
    filesystem: {},
    autostart: true, disable_keyboard: true, disable_mouse: true
  });
  emulator.add_listener("serial0-output-byte", (byte) => term.writeByte(byte));
  const deadline = Date.now() + 120000;
  while (!guestFs.atPrompt(term.tail)) {
    if (Date.now() > deadline) throw new Error("no prompt");
    await sleep(150);
  }
  return { emulator, term };
}

/** Senders: how a command reaches the guest. */
const burstSend = (emulator) => (text) => emulator.serial0_send(text);
const chunkSend = (emulator, size = 512, gapMs = 5) => async (text) => {
  for (let i = 0; i < text.length; i += size) {
    emulator.serial0_send(text.slice(i, i + size));
    await sleep(gapMs);
  }
};
const slowSend = (emulator, gapMs = 2) => async (text) => {
  for (const ch of text) {
    emulator.serial0_send(ch);
    await sleep(gapMs);
  }
};

/**
 * One probe. The guest itself counts the A's that survived: the number comes
 * back as one short line, immune to the tail window. A quote-free command, so
 * truncation loses bytes instead of unbalancing the grammar and masking the
 * count behind a syntax error.
 */
async function probe(term, send, size, timeoutMs) {
  const command = `printf %s ${"A".repeat(size)} | wc -c; echo rc=$?`;
  const run = makeRunner({ send, tail: () => term.tail, reset: () => term.resetTail() });
  term.resetTail();
  try {
    const output = await run(command, { timeoutMs });
    const count = Number((output.match(/^\s*(\d+)\s*$/m) || [])[1] ?? -1);
    const marks = [...output.matchAll(/rc=(\d+)/g)];
    return { ok: count === size && Number(marks.at(-1)?.[1]) === 0, count };
  } catch (err) {
    return { ok: false, count: -1, error: String(err.message).slice(0, 70) };
  }
}

async function main() {
  const cases = [
    { label: "burst", make: burstSend, sizes: [500, 900, 1000, 1024, 1100, 1400, 2000, 2900] },
    { label: "chunks", make: chunkSend, sizes: [1400, 2900] },
    { label: "slow", make: slowSend, sizes: [1400] }
  ];

  for (const c of cases) {
    for (const size of c.sizes) {
      const { emulator, term } = await boot();
      const started = Date.now();
      const r = await probe(term, c.make(emulator), size, 45000);
      const note = r.error ? `   ${r.error}` : `   guest counted ${r.count}/${size}`;
      console.log(`${r.ok ? "ok  " : "BAD "} ${c.label.padEnd(6)} ${String(size).padStart(5)} B` +
        `   ${((Date.now() - started) / 1000).toFixed(1)}s${note}`);
      try { await emulator.destroy(); } catch { /* already stopped */ }
      await sleep(250);
    }
  }
}

await main();
