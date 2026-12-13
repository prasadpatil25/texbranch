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
import { holdCommand, releaseCommand, InputGate, IDLE } from "./guest/shellhold.js";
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
