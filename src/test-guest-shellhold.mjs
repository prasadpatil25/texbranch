// Tests for holding the terminal's Shell still during a sync
// (src/guest/shellhold.js).
//
// A sync stopped the Shell's whole session while it read the disk, the shell
// at its prompt included, so nothing typed during a sync was echoed until
// the capture ended. Now the session is stopped only when a program runs in
// it, and at an idle prompt the page holds back only the keys that would
// start a command. The guest command runs here through a real POSIX shell
// against stand-in pgrep and pkill; the gate is checked byte for byte.
//
// Run with: node src/test-guest-shellhold.mjs

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdCommand, releaseCommand, InputGate, IDLE, ShellHold, submits } from "./guest/shellhold.js";
import { MAX_LINE_BYTES } from "./guest/runner.js";

let passed = 0, failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}
const text = (chunks) => chunks.map((b) => Buffer.from(b).toString("latin1")).join("|");
const bytes = (s) => Uint8Array.from(Buffer.from(s, "latin1"));

// --- the gate --------------------------------------------------------------------

{
  const sent = [];
  const gate = new InputGate((b) => sent.push(b));
  gate.write(bytes("ls\r"));
  check("open, every byte goes through", text(sent) === "ls\r", text(sent));

  sent.length = 0;
  gate.close();
  gate.write(bytes("echo hi"));
  gate.write(bytes("\x7f"));
  gate.write(bytes("\t"));
  check("closed, what is typed still reaches the shell, editing and completion keys included",
    text(sent) === "echo hi|\x7f|\t", text(sent));
  gate.write(bytes("x\ry"));
  check("the bytes before an Enter go through and the Enter waits", text(sent) === "echo hi|\x7f|\t|x", text(sent));
  gate.write(bytes("z"));
  check("and whatever follows it waits behind it, in order", gate.held.length === 2 && text(sent).endsWith("|x"), text(gate.held));
  gate.open();
  check("opened, what waited goes, in the order typed", text(sent) === "echo hi|\x7f|\t|x|\ry|z", text(sent));
  gate.write(bytes("\r"));
  check("and the gate is open again", text(sent).endsWith("|\r") && !gate.closed);

  sent.length = 0;
  gate.close();
  gate.write(bytes("\x04"));
  gate.write(bytes("\n"));
  check("Ctrl+D, which ends the shell at an empty line, and a line feed wait too", sent.length === 0 && gate.held.length === 2);
  gate.drop();
  gate.write(bytes("a"));
  check("dropped, what waited is forgotten and the gate is open", text(sent) === "a" && !gate.held.length && !gate.closed, text(sent));

  sent.length = 0;
  gate.close();
  gate.write(bytes("\rabc"));
  check("an Enter first holds the whole write", sent.length === 0 && text(gate.held) === "\rabc");
  gate.open();
}

check("an Enter, a line feed or Ctrl+D submits; other keys do not",
  submits(bytes("ls\r")) && submits(bytes("\n")) && submits(bytes("\x04")) && !submits(bytes("ls\x7f\t\x03")));

// --- a hold and its resume, in the console's order ------------------------------
//
// The console runs one command at a time, in the order they come, each
// taking a while. A resume used to send its release only after the remount
// answered, and nothing waited for it: a sync right behind one that had
// nothing to upload stopped the session before that release ran, so the
// release let it go mid-read, and the old resume opened the new hold's gate.

function fakeConsole({ processes = 3 } = {}) {
  const guest = { ran: [], stopped: false, mounted: true, processes };
  let chain = Promise.resolve();
  guest.rc = (command) => {
    const result = chain.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      guest.ran.push(command);
      if (/^remount/.test(command)) guest.mounted = true;
      if (/pkill -CONT/.test(command)) guest.stopped = false;
      if (/pkill -STOP/.test(command)) {
        if (/if true;/.test(command) || guest.processes > 2) { guest.stopped = true; return { code: 0 }; }
        return { code: IDLE };
      }
      return { code: 0 };
    });
    chain = result.catch(() => {});
    return result;
  };
  guest.remount = (after) => guest.rc(`remount${after ? `; ${after}` : ""}`);
  return guest;
}
const kind = (command) => /^remount.*CONT/.test(command) ? "remount+cont" : /^remount/.test(command) ? "remount"
  : /STOP/.test(command) ? "hold" : /CONT/.test(command) ? "cont" : command;

{
  const guest = fakeConsole();
  const gate = new InputGate(() => {});
  const seen = [];
  const hold = new ShellHold({ rc: guest.rc, sidFile: "/tmp/sid", gate, onChange: (h) => seen.push(h) });
  let closedWhenAsked = null;
  check("a program running: held, the session stopped",
    await hold.pause({ running: () => { closedWhenAsked = gate.closed; return false; } }) && guest.stopped && hold.holding === "stopped");
  check("whether a command runs is asked once the gate is closed, so no Enter can follow the answer", closedWhenAsked === true);
  // The sync ends at once (nothing to upload) and the next one starts at once.
  guest.mounted = false;
  hold.resume({ remount: guest.remount });
  const second = hold.pause({ running: () => true });
  check("the next hold waits for the resume", await second && guest.stopped,
    JSON.stringify({ stopped: guest.stopped, ran: guest.ran.map(kind) }));
  check("the remount and the release went as one command, before the next stop",
    JSON.stringify(guest.ran.map(kind)) === JSON.stringify(["hold", "remount+cont", "hold"]), JSON.stringify(guest.ran.map(kind)));
  check("and the next hold's gate stays closed", gate.closed);
  await hold.resume();
  check("a resume with nothing to remount sends the release alone", kind(guest.ran[guest.ran.length - 1]) === "cont" && !guest.stopped);
  check("the hold is said as it changes", JSON.stringify(seen) === JSON.stringify(["stopped", null, "stopped", null]), JSON.stringify(seen));
}
{
  const guest = fakeConsole({ processes: 2 });
  const sent = [];
  const gate = new InputGate((b) => sent.push(b));
  const hold = new ShellHold({ rc: guest.rc, sidFile: "/tmp/sid", gate });
  check("an idle prompt: held by its keys only", await hold.pause() && !guest.stopped && hold.holding === "keys");
  gate.write(bytes("ls\r"));
  guest.mounted = false;
  const resumed = hold.resume({ remount: guest.remount });
  const second = hold.pause();
  check("an Enter typed meanwhile waits for the remount", text(sent) === "ls" && gate.held.length === 1, text(sent));
  await resumed;
  check("then goes, after the remount and with no release to send",
    text(sent) === "ls|\r" && JSON.stringify(guest.ran.map(kind)) === JSON.stringify(["hold", "remount"]), JSON.stringify(guest.ran.map(kind)));
  await second;
  check("the old resume did not open the next hold's gate", gate.closed && hold.holding === "keys");
  gate.write(bytes("pwd\r"));
  check("so an Enter typed during it waits too", text(sent) === "ls|\r|pwd" && gate.held.length === 1, text(sent));
  await hold.resume();
  check("a resume of an idle prompt with nothing to remount sends nothing", guest.ran.length === 3 && text(sent).endsWith("|\r"));
  check("a second resume is the first's", hold.resume() === hold.resuming);
}
{
  const guest = fakeConsole();
  const gate = new InputGate(() => {});
  const hold = new ShellHold({ rc: () => Promise.reject(new Error("the machine is gone")), sidFile: "/tmp/sid", gate });
  check("no shell to hold: not held, the gate open again", !(await hold.pause()) && !gate.closed && hold.holding === null);
  const failing = new ShellHold({ rc: guest.rc, sidFile: "/tmp/sid", gate: new InputGate(() => {}) });
  await failing.pause({ running: () => true });
  await failing.resume({ remount: () => Promise.reject(new Error("mount refused")) });
  check("a remount that failed still lets the session go, and the keys", !guest.stopped && !failing.gate.closed,
    JSON.stringify(guest.ran.map(kind)));
}

// --- the guest's side -------------------------------------------------------------

check("the hold travels well inside the console's line", holdCommand("/tmp/rrd-shell.sid").length < MAX_LINE_BYTES / 2);

let shell = null;
for (const sh of ["sh", "C:/Program Files/Git/bin/sh.exe", "C:/Program Files/Git/usr/bin/sh.exe"]) {
  const probe = spawnSync(sh, ["-c", "command -v wc >/dev/null && command -v cat >/dev/null && echo ok"], { encoding: "utf8" });
  if (probe.stdout && probe.stdout.trim() === "ok") { shell = sh; break; }
}

if (!shell) {
  console.log("  SKIP  no POSIX shell with wc here to run the hold on");
} else {
  const dir = mkdtempSync(join(tmpdir(), "rrd-hold-"));
  try {
    const posix = (path) => spawnSync(shell, ["-c", 'cd "$1" && pwd', "sh", path], { encoding: "utf8" }).stdout.trim() || path;
    const root = posix(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const write = (name, body) => { writeFileSync(join(bin, name), body.replace(/\r\n/g, "\n")); chmodSync(join(bin, name), 0o755); };
    const sid = `${root}/sid`;
    // pgrep lists the session's processes, one a line; pkill says what it was asked.
    const run = (command, { processes = 2, pkillWorks = true, sidText = "4242\n" } = {}) => {
      write("pgrep", `#!/bin/sh\n[ "$1" = -s ] && [ "$2" = 4242 ] || exit 1\ni=0; while [ $i -lt ${processes} ]; do echo $((100 + i)); i=$((i + 1)); done\n`);
      write("pkill", `#!/bin/sh\necho "PKILL $*"\n${pkillWorks ? "exit 0" : "exit 1"}\n`);
      if (sidText === null) rmSync(join(dir, "sid"), { force: true });
      else writeFileSync(join(dir, "sid"), sidText);
      const result = spawnSync(shell, ["-c", `PATH="${root}/bin:$PATH"; ${command}; echo "rc=$?"`], { encoding: "utf8" });
      return (result.stdout || "") + (result.stderr || "");
    };

    let out = run(holdCommand(sid));
    check("the loop and the shell alone: nothing is stopped, and it says so", out.trim() === `rc=${IDLE}`, out);
    out = run(holdCommand(sid), { processes: 3 });
    check("a program running in the session: the whole session is stopped",
      out.trim() === "PKILL -STOP -s 4242\nrc=0", out);
    out = run(holdCommand(sid), { processes: 6 });
    check("several (a pipeline, a job in the background): stopped too", /PKILL -STOP -s 4242\nrc=0/.test(out), out);
    out = run(holdCommand(sid, { force: true }));
    check("a command the page knows is running stops it however few processes there are",
      out.trim() === "PKILL -STOP -s 4242\nrc=0", out);
    out = run(holdCommand(sid), { sidText: null });
    check("no shell's session to hold: a failure, not the idle answer", !/PKILL/.test(out) && !/rc=0$/m.test(out) && !new RegExp(`rc=${IDLE}$`, "m").test(out), out);
    out = run(holdCommand(sid), { sidText: "\n" });
    check("an empty session file: the same", !/PKILL/.test(out) && !/rc=(0|3)$/m.test(out), out);
    out = run(holdCommand(sid), { processes: 3, pkillWorks: false });
    check("a stop that failed is not taken for idle", /rc=1$/m.test(out), out);
    out = run(releaseCommand(sid));
    check("the release continues the session", out.trim() === "PKILL -CONT -s 4242\nrc=0", out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
