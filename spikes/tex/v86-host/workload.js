// The workload v86-host.mjs times on every host: Node, Chrome's main thread,
// a Chrome Worker. The same module runs in all three, so the only thing that
// differs is where v86 runs.
//
// It is the page's machine doing the page's work: restored from the saved
// state, the clock set, the disk mounted and the chroot prepared the way boot
// does it, the engine warmed, then a fixed document compiled by pdflatex a
// few times over. The document is synthetic and heavy on purpose -- the
// starter document's pass is a second or two, which the host's noise
// swallows -- and it uses nothing beyond amsmath, so it compiles on the image
// as built. Round trips are timed separately: a pass is CPU, a round trip is
// how fast the host lets serial bytes move, and the two can disagree.

import { Terminal } from "../../../src/ui/terminal.js";
import { makeRunner } from "../../../src/guest/runner.js";
import * as guestFs from "../../../src/guest/fs.js";
import * as alpine from "../../../src/guest/alpine.js";
import * as texFiles from "../../../src/tex/files.js";

/** How many sections the document repeats; tuned so a pass is ~10 s in Node. */
export const SECTIONS = 120;

export function benchDocument(sections = SECTIONS) {
  const paragraph =
    "The quick brown fox jumps over the lazy dog while the sum " +
    "$\\sum_{k=1}^{n} k^2 = \\frac{n(n+1)(2n+1)}{6}$ holds for every $n$, " +
    "and the integral $\\int_0^1 x^m \\, dx = \\frac{1}{m+1}$ settles the rest. ";
  return [
    "\\documentclass{article}",
    "\\usepackage{amsmath}",
    "\\begin{document}",
    "\\newcount\\n \\n=0",
    "\\loop",
    "\\section{Section \\the\\n}",
    paragraph.repeat(6),
    "\\begin{align}",
    "  (a+b)^n &= \\sum_{k=0}^{n} \\binom{n}{k} a^k b^{n-k} \\\\",
    "  e^{i\\pi} + 1 &= 0",
    "\\end{align}",
    "\\advance\\n by 1",
    `\\ifnum\\n<${sections} \\repeat`,
    "\\end{document}",
    ""
  ].join("\n");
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/**
 * Run the workload on an emulator this host builds.
 *
 * @param {Object} options
 * @param {Function} options.V86 the constructor, however this host loads it
 * @param {Object} options.v86Options the machine, with initial_state set
 * @param {number} [options.passes]
 * @param {number} [options.trips] round trips to time
 * @param {(line: string) => void} [options.log]
 * @param {() => string} [options.visibility] the page's visibilityState, sampled per pass
 * @returns {Promise<Object>} timings in milliseconds
 */
export async function runWorkload({
  V86, v86Options, passes = 3, trips = 30, log = () => {}, visibility = () => "n/a"
}) {
  const result = { restoreMs: null, setupMs: null, warmMs: null, tripMs: [], passMs: [], visibility: [] };
  const created = now();
  const emulator = new V86(v86Options);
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

  try {
    await new Promise((resolve) => emulator.add_listener("emulator-loaded", resolve));
    emulator.serial0_send("\n");
    const deadline = Date.now() + 120000;
    while (!guestFs.atPrompt(term.tail)) {
      if (Date.now() > deadline) throw new Error("no shell prompt after the restore within 120 s");
      await sleep(20);
    }
    result.restoreMs = now() - created;
    log(`restored to a prompt in ${(result.restoreMs / 1000).toFixed(1)} s`);

    const setup = now();
    await guestFs.rc(run, `date -s @${Math.floor(Date.now() / 1000)} >/dev/null 2>&1`);
    await guestFs.open(run, { allowFormat: false });
    await alpine.bootstrap(run, { name: "unused" });
    await texFiles.write(run, emulator, { path: "bench.tex", bytes: new TextEncoder().encode(benchDocument()) });
    result.setupMs = now() - setup;
    log(`mounted, chroot ready, document written in ${(result.setupMs / 1000).toFixed(1)} s`);

    const warm = now();
    await alpine.warmEngine(run);
    result.warmMs = now() - warm;
    log(`engine warmed in ${(result.warmMs / 1000).toFixed(1)} s`);

    for (let i = 0; i < trips; i++) {
      const started = now();
      await guestFs.rc(run, "true");
      result.tripMs.push(now() - started);
    }
    log(`round trip: median ${median(result.tripMs).toFixed(0)} ms over ${trips}`);

    for (let i = 0; i < passes; i++) {
      result.visibility.push(visibility());
      const started = now();
      const pass = await alpine.inside(
        run, "cd /project && pdflatex -interaction=nonstopmode bench.tex > /dev/null", { timeoutMs: 900000 }
      );
      const ms = now() - started;
      if (pass.code !== 0) throw new Error(`the bench pass exited ${pass.code}`);
      result.passMs.push(ms);
      log(`pass ${i + 1}: ${(ms / 1000).toFixed(1)} s (${result.visibility.at(-1)})`);
    }
  } finally {
    await emulator.destroy();
  }
  return result;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
