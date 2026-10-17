// Does the guest's serial transport lose long lines, or only ash's tty?
//
// The line-length probes (probe-line.mjs) found a hard boundary near 1022
// bytes: below it a command arrives intact, above it the tail of the line is
// dropped -- including, past a point, the newline, which wedges the shell on a
// continuation prompt. Chunking the send did not help, so the loss survives
// pacing and is not a burst artefact.
//
// Two experiments separate the layers:
//
//   COM2   a reader on /dev/ttyS1 with the line discipline turned off counts
//          raw bytes sent to the second serial port. If the count is complete,
//          v86's UART and the kernel's serial driver deliver everything, and
//          the ~1022 boundary lives in the tty0/ash path the runner talks
//          through. If the count is short, the transport itself is lossy and
//          every caller has to work around it.
//   slow   one byte every 2 ms on the normal console, to confirm the boundary
//          is capacity and not rate.
//
// Run: node spikes/tex/probe-transport.mjs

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
  const run = makeRunner({
    send: (t) => emulator.serial0_send(t),
    tail: () => term.tail,
    reset: () => term.resetTail()
  });
  const deadline = Date.now() + 120000;
  while (!guestFs.atPrompt(term.tail)) {
    if (Date.now() > deadline) throw new Error("no prompt");
    await sleep(150);
  }
  return { emulator, term, run };
}

const countFrom = (output) => Number((output.match(/^\s*(\d+)\s*$/m) || [])[1] ?? -1);

async function com2Probe() {
  const { emulator, term, run } = await boot();
  const PAYLOAD = 2900;

  const prep = await run("stty -F /dev/ttyS1 raw -echo 2>/dev/null; echo rc=$?", { timeoutMs: 20000 });
  if (!/rc=0/.test(prep)) { console.log("BAD  com2   prep failed: " + JSON.stringify(prep.slice(-80))); return; }

  // dd blocks until the full block arrives, so the count on disk is exact.
  await run(`dd if=/dev/ttyS1 of=/tmp/n bs=${PAYLOAD + 1} count=1 2>/dev/null &`, { timeoutMs: 20000 });
  await sleep(400);

  const bytes = new Uint8Array(PAYLOAD + 1);
  bytes.fill(0x41, 0, PAYLOAD);
  bytes[PAYLOAD] = 0x0a;
  emulator.serial_send_bytes(1, bytes);

  await sleep(2500);
  const out = await run("wc -c < /tmp/n; echo rc=$?", { timeoutMs: 20000 });
  const counted = countFrom(out);
  console.log(`${counted === PAYLOAD + 1 ? "ok  " : "BAD "} com2    raw reader on ttyS1 counted ${counted}/${PAYLOAD + 1}`);
  try { await emulator.destroy(); } catch { /* already stopped */ }
}

async function slowProbe() {
  const { emulator, term, run } = await boot();
  const PAYLOAD = 2900;
  const command = `printf %s ${"A".repeat(PAYLOAD)} | wc -c; echo rc=$?`;
  term.resetTail();
  const started = Date.now();
  try {
    for (const ch of command) {
      emulator.serial0_send(ch);
      await sleep(2);
    }
    // makeRunner would re-send; wait on the tail directly instead.
    const deadline = Date.now() + 20000;
    let output = "";
    while (!/rc=\d/.test(output) && Date.now() < deadline) {
      output = term.tail;
      await sleep(120);
    }
    output = term.tail;
    const counted = countFrom(output);
    const ok = counted === PAYLOAD && /rc=0/.test(output);
    console.log(`${ok ? "ok  " : "BAD "} slow    ash counted ${counted}/${PAYLOAD} at 2 ms/byte ` +
      `(${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (err) {
    console.log(`BAD  slow    ${String(err.message).slice(0, 80)}`);
  }
  void run;
  try { await emulator.destroy(); } catch { /* already stopped */ }
}

await com2Probe();
await slowProbe();
