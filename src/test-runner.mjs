// Tests for knowing when a guest command has finished.
//
// These reproduce the failure that broke a real sync: a poll landing while the
// command was still being echoed, at the single byte where the echo ended with
// a character a prompt also ends with.
//
// Run with: node src/test-runner.mjs

import { makeRunner, serialize, exclusive, cancellable, CancelledError, MAX_LINE_BYTES, toWire } from "./guest/runner.js";
import { runnerFlush } from "./device/v86.js";
import { rc, atPrompt } from "./guest/fs.js";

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

/**
 * A console that delivers its reply one character at a time, so a poll can land
 * anywhere inside it. That is the only way to catch the fault this file is about.
 */
function dribblingGuest({ reply, perTick = 1 }) {
  let out = "";
  let queued = "";
  const guest = {
    send(text) {
      // A real console echoes what it was sent, then the command's output.
      queued += text.replace(/\n$/, "") + "\r\n" + reply;
    },
    tail: () => out,
    reset() { out = ""; },
    tick() {
      out += queued.slice(0, perTick);
      queued = queued.slice(perTick);
      return queued.length > 0;
    },
    drain() { while (guest.tick()); }
  };
  return guest;
}

// --------------------------------------------------------------- atPrompt

console.log("\ndeciding whether the guest is at a prompt");
{
  check("a prompt after a completed line counts", atPrompt("output\n~% "));
  check("a prompt with nothing before it does not", !atPrompt("~% "));
  // The exact fault: mid-echo, the tail ends with the $ of "echo rc=$?".
  check("a command being echoed is not a prompt",
        !atPrompt("mount | grep -q ' /disk/dev '; echo rc=$"));
  // Even once the echo has wrapped, a long line is not a prompt.
  check("a wrapped command line is not a prompt",
        !atPrompt("chroot /disk /bin/sh -c 'apk add --allow-untrusted --no-network'\n" +
                  " /var/cache/packages/vim-9.1.0707-r0.apk 2>&1; echo rc=$"));
  check("a short continuation that ends in $ is still refused when it is the whole tail",
        !atPrompt("; echo rc=$"));
  check("an empty tail is not a prompt", !atPrompt(""));
  check("a hash prompt counts", atPrompt("done\n# "));
}

// ----------------------------------------------------------- the fault

console.log("\nthe fault that broke a sync");
{
  // Drive the console one character at a time and poll at every step. Without a
  // marker to wait for, some poll lands on the $ and returns a truncated tail.
  const command = "mount | grep -q ' /disk/dev '";
  const sent = `${command}; echo rc=$?`;
  const guest = dribblingGuest({ reply: "rc=0\r\n~% " });

  let firedEarly = false;
  guest.send(sent);
  while (guest.tick()) {
    const naive = /[#$%>]\s*$/.test(guest.tail());
    if (naive && !/rc=\d/.test(guest.tail())) { firedEarly = true; break; }
  }
  check("matching a bare prompt character does fire before the output arrives",
        firedEarly, "the fault did not reproduce, so the test proves nothing");
}
{
  // The same stream, judged the way the code now judges it.
  const sent = "mount | grep -q ' /disk/dev '; echo rc=$?";
  const guest = dribblingGuest({ reply: "rc=0\r\n~% " });
  let firedEarly = false;
  guest.send(sent);
  while (guest.tick()) {
    if (/rc=\d/.test(guest.tail()) === false && atPrompt(guest.tail())) firedEarly = true;
  }
  check("neither the marker nor atPrompt fires early on the same stream", !firedEarly);
}

// ---------------------------------------------------------------- runner

console.log("\nrunning a command");
{
  const guest = dribblingGuest({ reply: "rc=0\r\n~% ", perTick: 3 });
  const run = makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 1 });
  const pending = rc(run, "mount | grep -q ' /disk/dev '");
  const timer = setInterval(() => { if (!guest.tick()) clearInterval(timer); }, 1);
  const result = await pending;
  clearInterval(timer);
  eq("the exit status comes back", result.code, 0);
  check("and the echoed command is not returned as output", result.output === "", result.output);
}
{
  const guest = dribblingGuest({ reply: "a-value\r\nrc=0\r\n~% ", perTick: 4 });
  const run = makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 1 });
  const pending = rc(run, "cat /disk/etc/alpine-release");
  const timer = setInterval(() => { if (!guest.tick()) clearInterval(timer); }, 1);
  const result = await pending;
  clearInterval(timer);
  eq("real output survives", result.output, "a-value");
}
{
  const guest = dribblingGuest({ reply: "rc=1\r\n~% ", perTick: 5 });
  const run = makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 1 });
  const pending = rc(run, "test -f /nowhere");
  const timer = setInterval(() => { if (!guest.tick()) clearInterval(timer); }, 1);
  const result = await pending;
  clearInterval(timer);
  check("a failing command reports its status, not an error", result.ok === false);
}
{
  // No marker: the prompt fallback is what decides.
  const guest = dribblingGuest({ reply: "hello\r\n~% ", perTick: 2 });
  const run = makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 1 });
  const pending = run("echo hello");
  const timer = setInterval(() => { if (!guest.tick()) clearInterval(timer); }, 1);
  const out = await pending;
  clearInterval(timer);
  check("a command with no marker still finishes at the prompt", out.includes("hello"), out);
}
{
  const guest = dribblingGuest({ reply: "never a prompt" });
  const run = makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 1 });
  guest.drain();
  let message = "";
  try { await run("hangs", { timeoutMs: 60 }); } catch (err) { message = err.message; }
  check("a command that never finishes times out rather than hanging",
        /did not finish within 60ms/.test(message), message);
}
{
  let sent = null;
  const run = makeRunner({ send: (t) => { sent = t; }, tail: () => "x\n~% ", pollMs: 1 });
  await run("ls");
  eq("the command is sent with a newline", sent, "ls\n");
}
{
  let threw = false;
  try { makeRunner({ tail: () => "" }); } catch { threw = true; }
  check("a runner with no way to send is refused", threw);
}

// ------------------------------------------------------ one command at a time

console.log("\ncommands go out one at a time");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
{
  // Completion is read from a shared tail, so two callers whose commands are in
  // flight together can each match the other's marker -- a debounced save
  // racing a compile that is reading the same console. The queue removes the
  // overlap: the second command starts only once the first waiter returned.
  const events = [];
  const gates = [];
  const run = serialize(async (command) => {
    events.push(`start ${command}`);
    await new Promise((resolve) => gates.push(resolve));
    events.push(`end ${command}`);
    return `out ${command}`;
  });

  const first = run("read aux");
  const second = run("write log");
  await tick();
  eq("the second command does not start while the first is in flight",
     events, ["start read aux"]);

  gates.shift()();
  await tick();
  eq("it starts only after the first returned",
     events, ["start read aux", "end read aux", "start write log"]);

  gates.shift()();
  const [a, b] = await Promise.all([first, second]);
  eq("each caller gets its own result", [a, b], ["out read aux", "out write log"]);
}
{
  // One failure is not the next caller's failure.
  const run = serialize(async (command) => {
    if (command === "bad") throw new Error("boom");
    return command;
  });
  let message = "";
  try { await run("bad"); } catch (err) { message = err.message; }
  const ok = await run("good");
  eq("a failed command rejects its own caller only", [message, ok], ["boom", "good"]);
}

// ------------------------------------------------------- the line the console will carry

console.log("\ncommands too long for the console");
{
  // The guest's console drops the end of a line past ~900 bytes and the shell
  // then waits forever on a continuation prompt. A sync that hit this hung for
  // an hour before timing out, so the refusal has to happen before any byte
  // is sent, and it has to name the limit.
  let sentAnything = false;
  let message = "";
  const run = makeRunner({ send: () => { sentAnything = true; }, tail: () => "x\n~% ", pollMs: 1 });
  try { await run("x".repeat(901)); } catch (err) { message = err.message; }
  check("a command past the limit is refused before anything reaches the guest",
        !sentAnything && /900/.test(message), message);
  check("and the message says what to do instead",
        /script/.test(message), message);

  sentAnything = false;
  await run("x".repeat(MAX_LINE_BYTES));
  check("a command of exactly the limit is still sent", sentAnything);
}
{
  // rc() adds its marker to whatever it is given, so the guard sees the whole
  // line, not the caller's part of it.
  const run = makeRunner({ send: () => {}, tail: () => "x\n~% ", pollMs: 1 });
  let message = "";
  try { await rc(run, "x".repeat(MAX_LINE_BYTES - 4)); } catch (err) { message = err.message; }
  check("the marker rc appends counts towards the limit",
        /900/.test(message), message);
}

console.log("\na name that is not ASCII reaches the guest as UTF-8");
{
  // v86's serial0_send writes each code unit as one byte, so "résumé.tex"
  // reached the guest as Latin-1 (é as e9) and 论 not at all, while names the
  // guest wrote back and names in a tar were UTF-8. The runner sends bytes.
  const sent = [];
  const run = makeRunner({ send: (text) => sent.push(text), tail: () => "x\n~% ", pollMs: 1 });
  await run("cat 'résumé 论.tex'");
  const bytes = [...sent[0]].map((c) => c.charCodeAt(0));
  check("every character sent is one byte", bytes.every((b) => b <= 0xff));
  eq("and the bytes are the command's UTF-8, newline included", bytes,
     [...new TextEncoder().encode("cat 'résumé 论.tex'\n")]);
  eq("an ASCII command is sent exactly as it was", (await run("echo ok"), sent[1]), "echo ok\n");
  eq("toWire is that encoding", toWire("é"), "Ã©");

  // The limit is the console's, in bytes: a name of three-byte characters is
  // three times the line its length suggests.
  let message = "";
  try { await run("论".repeat(301)); } catch (err) { message = err.message; }
  check("the line limit counts the bytes the guest receives", /903 bytes/.test(message), message);
  sent.length = 0;
  await run("论".repeat(300));
  eq("and a line of exactly the limit in bytes is still sent", sent.length, 1);
}

// --------------------------------------------------------------- exclusive

console.log("\nholding the guest for a whole operation");
{
  // The interleaving the lock exists for: a compile of several commands and a
  // sync that unmounts the chroot, both on one serialized runner. serialize()
  // keeps commands whole but lets the sync's land between the compile's.
  const sent = [];
  const run = serialize(async (command) => {
    sent.push(command);
    await new Promise((resolve) => setTimeout(resolve, 2));
    return "";
  });
  const compileOp = async () => { for (const c of ["pass1", "pass2", "pass3"]) await run(c); };
  const syncOp = async () => { for (const c of ["umount", "flush"]) await run(c); };

  await Promise.all([compileOp(), (async () => { await run("x"); await syncOp(); })()]);
  const unlocked = sent.join(",");
  check("without a lock, the sync's commands land between the compile's passes",
        /pass\d.*umount.*pass\d/.test(unlocked), unlocked);

  sent.length = 0;
  const lock = exclusive();
  await Promise.all([
    lock.run(compileOp),
    (async () => { await new Promise((r) => setTimeout(r, 1)); await lock.run(syncOp); })()
  ]);
  eq("with the lock, the compile finishes before the sync starts",
     sent, ["pass1", "pass2", "pass3", "umount", "flush"]);
}
{
  const lock = exclusive();
  check("an idle lock is not busy", !lock.busy);
  const order = [];
  const releaseA = await lock.acquire();
  check("a held lock is busy", lock.busy);
  const b = lock.acquire().then((release) => { order.push("b"); release(); });
  await new Promise((r) => setTimeout(r, 5));
  eq("a second holder waits while the first holds", order, []);
  releaseA();
  releaseA(); // a second release must not hand out a turn nobody asked for
  await b;
  eq("and runs once the first releases", order, ["b"]);
  check("released and drained, it is idle again", !lock.busy);
}
{
  const lock = exclusive();
  let message = "";
  try { await lock.run(async () => { throw new Error("pass failed"); }); }
  catch (err) { message = err.message; }
  eq("a failing holder's error reaches its caller", message, "pass failed");
  const after = await lock.run(async () => "next");
  eq("and does not wedge the next holder", after, "next");
  check("nor leave the lock busy", !lock.busy);
}

// --------------------------------------------------------------- runnerFlush

console.log("\nflushing through the runner's queue");
{
  const sent = [];
  const run = serialize(async (command, options) => {
    sent.push(command);
    const tail = command.startsWith("sync") ? "flushed=0\n~% " : "rc=0\n~% ";
    if (options && options.until) check(`marker seen for ${command.split(";")[0]}`, options.until(tail));
    return tail;
  });
  const flush = runnerFlush(run);
  await Promise.all([run("cp a b; echo rc=$?"), flush(), run("rm a; echo rc=$?")]);
  eq("the flush is one queued command, in order", sent,
     ["cp a b; echo rc=$?", "sync; echo flushed=$?", "rm a; echo rc=$?"]);
}
{
  const run = async () => "flushed=1\n~% ";
  let message = "";
  try { await runnerFlush(run)(); } catch (err) { message = err.message; }
  check("a failed flush refuses the sync", /status 1/.test(message), message);
}

// --------------------------------------------------------------- cancellation

console.log("\nstopping a command on request");
{
  // A long pass: its marker never comes by itself. Ctrl+C makes the shell
  // print ^C and a fresh prompt, the way the guest's ash does.
  let out = "";
  const sent = [];
  const run = serialize(makeRunner({
    send: (text) => {
      sent.push(text);
      if (text === "\x03") setTimeout(() => { out += "^C\n~% "; }, 5);
      else out = text.replace(/\n$/, "") + "\r\n";
    },
    tail: () => out,
    reset: () => { out = ""; },
    pollMs: 1
  }));
  const token = { requested: false };
  const stoppable = cancellable(run, token);

  const pass = stoppable("chroot /disk pdflatex main.tex; echo rc=$?", { until: (t) => /rc=\d/.test(t) });
  setTimeout(() => { token.requested = true; }, 10);
  let error = null;
  try { await pass; } catch (err) { error = err; }
  check("the running command ends as cancelled", error instanceof CancelledError, error && error.message);
  check("after Ctrl+C went down the console", sent.includes("\x03"));

  sent.length = 0;
  let refused = null;
  try { await stoppable("cp main.log /mnt/x; echo rc=$?", 1000); } catch (err) { refused = err; }
  check("the operation's next command is refused", refused instanceof CancelledError);
  eq("without anything being sent", sent, []);

  const other = await run("echo hi; echo rc=$?", { until: () => true });
  check("the shared runner is not stopped for anyone else", typeof other === "string");
}
{
  // The command finishes on its own just as the stop lands: still cancelled,
  // so the caller does not act on half an operation.
  let out = "";
  const run = makeRunner({
    send: (text) => { if (text !== "\x03") out = "done\nrc=0\n"; },
    tail: () => out, pollMs: 1
  });
  const token = { requested: true };
  let error = null;
  try { await run("x; echo rc=$?", { until: (t) => /rc=\d/.test(t), cancel: token }); } catch (err) { error = err; }
  check("a token already set refuses before sending", error instanceof CancelledError);
}
{
  // A shell that never comes back is an error with a reason, not a hang.
  const run = makeRunner({ send: () => {}, tail: () => "busy", pollMs: 1 });
  const token = { requested: false };
  setTimeout(() => { token.requested = true; }, 5);
  let message = "";
  const started = Date.now();
  try { await run("x", { timeoutMs: 50, cancel: token }); } catch (err) { message = err.message; }
  check("a deadline still ends a wait the interrupt did not",
        /did not finish|did not return/.test(message) && Date.now() - started < 5000, message);
}

// ------------------------------------------------------------ waking on output

console.log("\nnoticing a command the moment it finishes");
{
  // The poll interval was the whole cost of a round trip on the TeX image
  // (126 ms for `true` at 120 ms polls). With onOutput the runner looks as
  // soon as the console moves, so a poll interval far longer than the test
  // must not be what decides when the command returns.
  const guest = dribblingGuest({ reply: "rc=0\r\n~% ", perTick: 4 });
  const watchers = new Set();
  const run = makeRunner({
    send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 60000,
    onOutput: (wake) => { watchers.add(wake); return () => watchers.delete(wake); }
  });
  const started = Date.now();
  const pending = rc(run, "true");
  const timer = setInterval(() => {
    const more = guest.tick();
    for (const wake of watchers) wake();
    if (!more) clearInterval(timer);
  }, 1);
  const result = await pending;
  clearInterval(timer);
  eq("the status comes back", result.code, 0);
  check("long before the poll interval", Date.now() - started < 5000, `${Date.now() - started} ms`);
}
{
  // Without a subscription the poll is still what finishes the wait.
  const guest = dribblingGuest({ reply: "rc=0\r\n~% ", perTick: 50 });
  const run = makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 1 });
  const pending = rc(run, "true");
  guest.drain();
  eq("a runner with no onOutput still finishes by polling", (await pending).code, 0);
}

console.log("\nthe marker is the whole status and the prompt after it");
{
  // Read the moment output arrives, `rc=1` is a complete match while the `27`
  // of rc=127 is still on the wire -- a missing engine read as exit 1.
  const { ended } = await import("./guest/fs.js");
  check("a status still arriving is not finished", !ended("x; echo rc=$?\nrc=1"));
  check("nor is a whole status before its prompt", !ended("x; echo rc=$?\nrc=127\n"));
  check("the status and the prompt are", ended("x; echo rc=$?\nrc=127\n~% "));
  check("over a console that keeps its carriage returns too", ended("x; echo rc=$?\r\nrc=0\r\n~% "));
  check("the echoed rc=$? alone never is", !ended("x; echo rc=$?\n~% "));

  const guest = dribblingGuest({ reply: "rc=127\r\n~% ", perTick: 1 });
  const watchers = new Set();
  const run = makeRunner({
    send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 60000,
    onOutput: (wake) => { watchers.add(wake); return () => watchers.delete(wake); }
  });
  const pending = rc(run, "pdflatex x.tex");
  const timer = setInterval(() => {
    const more = guest.tick();
    for (const wake of watchers) wake();
    if (!more) clearInterval(timer);
  }, 1);
  const result = await pending;
  clearInterval(timer);
  eq("a byte-at-a-time console reports the whole status", result.code, 127);
}
{
  let sent = "";
  const run = async (command, options) => {
    sent = command;
    const partial = "sync; echo flushed=$?\nflushed=1";
    check("a flush status still arriving is not finished", !options.until(partial));
    check("a whole one with its prompt is", options.until("sync; echo flushed=$?\nflushed=0\n~% "));
    return "flushed=0\n~% ";
  };
  await runnerFlush(run)();
  eq("the flush command is unchanged", sent, "sync; echo flushed=$?");
}

// ------------------------------------------------------ a machine that went

console.log("\na command whose machine stopped");
{
  // The page stops a machine and may start another (app/tex.js
  // stopMachine()). A command the stopped one never answered polled for its
  // whole timeout, holding serialize()'s queue, and the next machine's boot
  // waited at its first command (the smoke test's second start, twice).
  let machine = { id: 1 };
  const silent = { send() {}, tail: () => "", reset() {} };
  const run = serialize(makeRunner({ ...silent, pollMs: 5, guest: () => machine }));
  const t0 = Date.now();
  const stuck = run("never answered", { timeoutMs: 60000 }).then(() => "finished", (err) => err.message);
  setTimeout(() => { machine = null; }, 20);
  const outcome = await stuck;
  check("fails as soon as its machine is gone, not at its timeout",
    /machine stopped before it answered: never answered/.test(outcome) && Date.now() - t0 < 5000, `${outcome} after ${Date.now() - t0} ms`);

  // The next machine's commands are not held behind it.
  machine = { id: 2 };
  const guest = dribblingGuest({ reply: "ok\nrc=0\n~% ", perTick: 64 });
  const next = serialize(makeRunner({ send: guest.send, tail: guest.tail, reset: guest.reset, pollMs: 5, guest: () => machine }));
  const timer = setInterval(() => guest.tick(), 2);
  const answer = await next("true; echo rc=$?", { timeoutMs: 5000 }).catch((err) => `error: ${err.message}`);
  clearInterval(timer);
  check("a command to a machine that stays finishes as before", /rc=0/.test(answer), answer);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
