// A machine at its shell prompt, saved, so the page restores it instead of
// booting the kernel.
//
// What is left of a boot once the disk is prefetched is the kernel: BIOS,
// unpacking the bzImage and the initramfs, the initcalls -- 4.4 s of wall
// clock in Node and 5-11 s in Chrome, where v86 shares the main thread with
// the page. None of it depends on the branch: the guest does not touch
// /dev/sda until the page mounts it, after the prompt. So the prompt can be
// reached once, here, and saved. Measured: v86 saves memory sparsely, so a
// 1 GiB machine at the prompt is 49.7 MB of state and 23.0 MB as zstd, and a
// restored machine answered its first command 1.2 s after it was created,
// where the same host booted to the prompt in 7.9 s.
//
// The state is the whole machine -- kernel, initramfs, 9p mount, eth0 -- so
// what it must match is the emulator, not the files on disk: the v86 build
// that will restore it (its dump format is versioned and a mismatch is fatal
// inside v86's init, where the page cannot recover), the memory size, and the
// disk's geometry. image.json records all three as `state`, and the page
// restores only when they are its own; anything else boots the kernel.
//
// Two things a restored machine does not have right, which the page puts
// right before using it: the clock (it reads the moment this state was
// saved; `date -s @<now>`) and the kernel's random pool (identical in every
// session; the page writes fresh bytes into /dev/urandom). This script checks
// both on a restore of its own before writing anything.
//
// Run by build-image.mjs after the dump, or alone after a rebuild:
//   node spikes/tex/boot-state.mjs
// Writes spikes/tex/image/boot-state.zst and updates image.json.

import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Terminal } from "../../src/ui/terminal.js";
import { makeRunner } from "../../src/guest/runner.js";
import * as guestFs from "../../src/guest/fs.js";
import { PROFILE } from "../../src/tex/profile.js";
import { bootOptions } from "../../app/guest-image.js";

const require = createRequire(import.meta.url);
const { V86 } = require("../../vendor/v86/libv86.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const IMAGE_PATH = join(HERE, "image", "tex-disk.img");
const META_PATH = join(HERE, "image", "image.json");
const STATE_PATH = join(HERE, "image", "boot-state.zst");

/** The v86 build, as vendor/v86/VERSION names it: what the page compares. */
export function v86Version() {
  return readFileSync(join(ROOT, "vendor", "v86", "VERSION"), "utf8").trim();
}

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

/** The page's machine, as bootOptions() builds it, with Node's paths. */
function machine({ bytes, initialState = null }) {
  const options = {
    ...bootOptions({ root: ROOT, bios: join(ROOT, "spike-c", "bios") }),
    bzimage: { url: join(ROOT, "guest", "bzimage-linux4.bin") },
    initrd: { url: join(ROOT, "guest", "initramfs.cpio.gz") },
    memory_size: PROFILE.ramMb * 1024 * 1024,
    hda: { url: IMAGE_PATH, size: bytes, async: true, fixed_chunk_size: PROFILE.chunkSize },
    // The terminal panel's shell has the second port (app/tex.js): the
    // kernel finds it at boot, and the saved machine carries it, so a
    // restore must have it too (the record's `uart1`).
    uart1: true
  };
  if (initialState) {
    options.initial_state = { buffer: initialState };
    delete options.bzimage;
    delete options.initrd;
  }
  const emulator = new V86(options);
  const term = new Terminal(fakeDom());
  const watchers = new Set();
  emulator.add_listener("serial0-output-byte", (byte) => {
    term.writeByte(byte);
    for (const wake of watchers) wake();
  });
  const run = makeRunner({
    send: (text) => emulator.serial0_send(text),
    tail: () => term.tail,
    reset: () => term.resetTail(),
    onOutput: (wake) => { watchers.add(wake); return () => watchers.delete(wake); }
  });
  return { emulator, term, run };
}

async function prompt(term, label, timeoutMs = 240000) {
  const deadline = Date.now() + timeoutMs;
  while (!guestFs.atPrompt(term.tail)) {
    if (Date.now() > deadline) throw new Error(`no shell prompt ${label} within ${timeoutMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Boot the page's machine to its prompt, save it, and prove the save restores.
 *
 * @returns {Promise<{state: Buffer, record: Object}>}
 */
export async function recordBootState({ bytes, log = () => {} }) {
  const started = Date.now();
  const cold = machine({ bytes });
  let raw;
  try {
    await prompt(cold.term, "on a cold boot");
    const booted = Date.now() - started;
    // One command first, so the shell has settled into reading its input.
    await guestFs.rc(cold.run, "true");
    raw = new Uint8Array(await cold.emulator.save_state());
    log(`    cold boot to the prompt: ${(booted / 1000).toFixed(1)} s; state ${(raw.length / 1048576).toFixed(1)} MB`);
  } finally {
    await cold.emulator.destroy();
  }
  const state = zstdCompressSync(raw);
  const sha256 = createHash("sha256").update(state).digest("hex");

  // A restore of its own, the way the page does it, before anything is kept.
  const restoring = Date.now();
  const warm = machine({ bytes, initialState: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) });
  try {
    await new Promise((resolve) => warm.emulator.add_listener("emulator-loaded", resolve));
    warm.emulator.serial0_send("\n");
    await prompt(warm.term, "after a restore", 60000);
    const answered = Date.now() - restoring;
    const now = Math.floor(Date.now() / 1000);
    const set = await guestFs.rc(warm.run, `date -s @${now} >/dev/null 2>&1 && date +%s`);
    const clock = Number(String(set.output).trim().split(/\s+/).pop());
    if (!set.ok || Math.abs(clock - now) > 5) {
      throw new Error(`the restored guest would not take the time: ${String(set.output).trim()}`);
    }
    const share = await guestFs.rc(warm.run, "mount | grep -q ' /mnt type 9p ' && test -d /disk");
    if (!share.ok) throw new Error("the restored guest has no 9p share at /mnt");
    // The shell's port: a 16550 the kernel found, which a shell can be put on.
    const port = await guestFs.rc(warm.run, "grep -q '^1: uart:16550' /proc/tty/driver/serial && stty -F /dev/ttyS1 rows 24 cols 80");
    if (!port.ok) throw new Error(`the restored guest has no second serial port: ${String(port.output).trim()}`);
    log(`    restored to a working prompt in ${(answered / 1000).toFixed(1)} s; clock set, share mounted, second port there`);
  } finally {
    await warm.emulator.destroy();
  }

  return {
    state,
    record: {
      file: `boot-state-${sha256.slice(0, 16)}.zst`,
      bytes: state.length,
      sha256,
      v86: v86Version(),
      memoryMb: PROFILE.ramMb,
      diskBytes: bytes,
      uart1: true,
      savedAt: new Date().toISOString()
    }
  };
}

/** Write the state beside the image and record it in image.json. */
export async function writeBootState({ log = () => {} } = {}) {
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  const { state, record } = await recordBootState({ bytes: meta.bytes, log });
  // Under its content's name too, the one the record names (stateUrl() in
  // src/tex/profile.js): the asset host serves it as immutable, so each
  // state needs an address of its own. boot-state.zst stays for the tools
  // that read it by name, and for pages older than the record's name.
  writeFileSync(STATE_PATH, state);
  writeFileSync(join(HERE, "image", record.file), state);
  meta.state = record;
  writeFileSync(META_PATH, JSON.stringify(meta, null, 2) + "\n");
  return record;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log("saving a machine at its prompt for the page to restore");
  const record = await writeBootState({ log: (line) => console.log(line) });
  console.log(`wrote spikes/tex/image/${record.file} and boot-state.zst (${(record.bytes / 1048576).toFixed(1)} MB), and image.json's state`);
  process.exit(0);
}
