// Tests for the machine's beeps: the Shell's beep (src/guest/beep.sh), run
// through a real POSIX shell, and the page's speaker (src/ui/beep.js) over a
// stand-in AudioContext.
//
// `beep -f 750 -l 300` made no sound: v86's kernel has no PC speaker driver,
// so the console ioctl a beep makes reaches nothing. The Shell's beep tells
// the page each tone with the page's OSC and waits its length; the page
// plays it. Any program may send the OSC, so what it asks is bounded.
//
// Run with: node src/test-ui-beep.mjs

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { beepOf, Speaker, MAX_MS } from "./ui/beep.js";
import { Screen, PAGE_OSC } from "./ui/screen.js";
import { ShellView } from "./ui/shell.js";

let passed = 0, failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- the words -------------------------------------------------------------------

check("a tone's words", same(beepOf("beep 750 300"), { hz: 750, ms: 300 }));
check("silence", same(beepOf("beep 0 0"), { hz: 0, ms: 0 }) && same(beepOf("beep 440 0"), { hz: 0, ms: 0 }));
check("held to what is heard and to ten seconds",
  same(beepOf("beep 5 100"), { hz: 20, ms: 100 }) && same(beepOf("beep 99999 9999999"), { hz: 20000, ms: MAX_MS }));
for (const words of ["installed", "beep", "beep 750", "beep -1 30", "beep 750 300 9", "beep 7.5 30", "beepx 1 2"]) {
  check(`not a beep: ${JSON.stringify(words)}`, beepOf(words) === null);
}
{
  const heard = [];
  const screen = new Screen({ onCommand: (w) => heard.push(w) });
  screen.write(`a\x1b]${PAGE_OSC};beep 750 300\x07b`);
  check("the Shell's screen hands the OSC's words over and draws nothing for it",
    same(heard, ["beep 750 300"]) && same(beepOf(heard[0]), { hz: 750, ms: 300 }));
}

// A hidden tab has no animation frames. The view read its bytes into the
// screen only at a frame, so `make; beep` in a hidden tab was silent until
// the tab was shown, and then every beep came at once, each cutting the last.
{
  const frames = [];
  const node = () => ({
    style: {}, classList: { toggle() {} }, children: [], hidden: false, textContent: "",
    scrollTop: 0, clientHeight: 0, clientWidth: 0, scrollHeight: 0, childElementCount: 0,
    set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html || ""; },
    setAttribute() {}, addEventListener() {}, append(...n) { this.children.push(...n); },
    appendChild(n) { this.children.push(n); return n; }, removeChild(n) { return n; },
    getBoundingClientRect: () => ({ width: 300 }), focus() {}, remove() {}
  });
  const doc = {
    head: node(), getElementById: () => null, createElement: node,
    defaultView: { requestAnimationFrame: (f) => { frames.push(f); return frames.length; },
      getComputedStyle: () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0", paddingBottom: "0", lineHeight: "18" }) }
  };
  doc.head.ownerDocument = doc;
  const container = node();
  container.ownerDocument = doc;
  const heard = [];
  const view = new ShellView(container, { send: () => {}, onCommand: (w) => heard.push(w) });
  view.write(new TextEncoder().encode(`done\r\n\x1b]${PAGE_OSC};beep 750 300\x07machine:/project# `));
  check("a beep reaches the page with no frame drawn (a hidden tab)", same(heard, ["beep 750 300"]), JSON.stringify(heard));
  check("and the screen already has the prompt the page tests for, drawn or not",
    view.screen.lastText() === "machine:/project#", JSON.stringify(view.screen.lastText()));
  check("the drawing still waits for the frame", frames.length === 1);
}

// --- the speaker -----------------------------------------------------------------

function fakeContext(log) {
  let made = 0;
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
  return () => {
    made++;
    log.push(`context ${made}`);
    return {
      state: "suspended", currentTime: 10, destination: {},
      resume() { log.push("resume"); this.state = "running"; return Promise.resolve(); },
      createGain() { return { gain: param(), connect: (n) => n, disconnect() {} }; },
      createOscillator() {
        const osc = { type: "", frequency: param(), connect: (n) => n,
          start: (t) => log.push(`start ${osc.type} ${osc.frequency.value} at ${t}`),
          stop: (t) => log.push(`stop at ${t.toFixed(3)}`) };
        return osc;
      }
    };
  };
}

{
  const log = [];
  const speaker = new Speaker({ context: fakeContext(log) });
  speaker.stop();
  check("nothing sounding, a stop makes no context", log.length === 0);
  speaker.play({ hz: 750, ms: 300 });
  check("a tone: one context, woken, a square wave started now and stopped after its length",
    same(log, ["context 1", "resume", "start square 750 at 10", "stop at 10.300"]), JSON.stringify(log));
  log.length = 0;
  speaker.play({ hz: 1000, ms: 50 });
  check("a second tone cuts the first short and reuses the context",
    log[0] === "stop at 10.004" && log.includes("start square 1000 at 10") && !log.some((l) => l.startsWith("context")), JSON.stringify(log));
  log.length = 0;
  speaker.play({ hz: 0, ms: 0 });
  check("silence stops the tone and starts none", same(log, ["stop at 10.004"]), JSON.stringify(log));
  const broken = new Speaker({ context: () => { throw new Error("no audio"); } });
  let threw = false;
  try { broken.play({ hz: 440, ms: 100 }); } catch { threw = true; }
  check("a browser without audio is quiet, not an error", !threw);
}

// --- the Shell's beep ------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(join(here, "guest/beep.sh"), "utf8").replace(/\r\n/g, "\n");

let shell = null;
for (const sh of ["sh", "C:/Program Files/Git/bin/sh.exe", "C:/Program Files/Git/usr/bin/sh.exe"]) {
  const probe = spawnSync(sh, ["-c", "echo ok"], { encoding: "utf8" });
  if (probe.stdout && probe.stdout.trim() === "ok") { shell = sh; break; }
}

if (!shell) {
  console.log("  SKIP  no POSIX shell here to run beep.sh on");
} else {
  const dir = mkdtempSync(join(tmpdir(), "rrd-beep-"));
  try {
    const posix = (path) => spawnSync(shell, ["-c", 'cd "$1" && pwd', "sh", path], { encoding: "utf8" }).stdout.trim() || path;
    const root = posix(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const write = (name, body) => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
    // sleep says how long it was asked to wait; the test's output is a pipe,
    // so `tty` stands the script's terminal test in for the Shell's port.
    write("sleep", '#!/bin/sh\necho "SLEEP $1"\n');
    const run = (args, { tty = true } = {}) => {
      write("beep", tty ? SCRIPT.replace("if [ -t 1 ]; then", "if true; then") : SCRIPT);
      const result = spawnSync(shell, ["-c", `PATH="${root}/bin:$PATH"; beep ${args}; echo "rc=$?"`], { encoding: "utf8" });
      return ((result.stdout || "") + (result.stderr || ""))
        .replace(/\x1b\]7701;beep (\d+) (\d+)\x07/g, "TONE $1 $2\n").trim();
    };

    let out = run("-f 750 -l 300");
    check("beep -f 750 -l 300: the page is told the tone, and beep waits its length",
      out === "TONE 750 300\nSLEEP 0.300\nrc=0", out);
    out = run("");
    check("no options: the beep program's 440 Hz for 200 ms", out === "TONE 440 200\nSLEEP 0.200\nrc=0", out);
    out = run("-f750 -l1200");
    check("a value joined to its flag", out === "TONE 750 1200\nSLEEP 1.200\nrc=0", out);
    out = run("-f 1000 -l 50 -r 3 -d 20");
    check("repetitions, the delay between them and not after the last",
      out === "TONE 1000 50\nSLEEP 0.050\nSLEEP 0.020\nTONE 1000 50\nSLEEP 0.050\nSLEEP 0.020\nTONE 1000 50\nSLEEP 0.050\nrc=0", out);
    out = run("-f 1000 -l 50 -r 2 -D 30");
    check("-D waits after each, the last too",
      out === "TONE 1000 50\nSLEEP 0.050\nSLEEP 0.030\nTONE 1000 50\nSLEEP 0.050\nSLEEP 0.030\nrc=0", out);
    out = run("-f 500 -l 100 -r 2 -d 10 -n -f 800");
    check("-n plays what came before it and starts another from the defaults, as beep and busybox's applet do",
      out === "TONE 500 100\nSLEEP 0.100\nSLEEP 0.010\nTONE 500 100\nSLEEP 0.100\nTONE 800 200\nSLEEP 0.200\nrc=0", out);
    out = run("-l 0300 -d 0100 -r 2");
    check("a number with leading zeros is the same number, not octal",
      out === "TONE 440 300\nSLEEP 0.300\nSLEEP 0.100\nTONE 440 300\nSLEEP 0.300\nrc=0", out);
    out = run("-l 08 -f 000");
    check("08 is eight, not an error, and 000 is silence", out === "TONE 0 8\nSLEEP 0.008\nrc=0", out);
    out = run("-f high");
    check("a value that is not a number is refused, nothing played", /needs a whole number/.test(out) && !/TONE/.test(out) && /^rc=1$/m.test(out), out);
    out = run("-q");
    check("an option it does not know is refused", /unknown option '-q'/.test(out) && /^rc=1$/m.test(out), out);
    out = run("-f 750 -l 300", { tty: false });
    check("not on a terminal (the Console, a pipe): it says where beeps play and sends nothing",
      /the terminal's Shell plays beeps/.test(out) && !/TONE|7701/.test(out) && /^rc=1$/m.test(out), out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
