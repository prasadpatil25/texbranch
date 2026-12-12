// Tests for when the page commits which lane (src/tex/syncplan.js).
//
// Autosave used to be a full sync -- both lanes, two commits, the chroot torn
// down -- after every pause in typing. The planner sends edits down the
// project lane quickly and the machine lane once things go quiet, and two of
// its rules guard correctness rather than cost: no project-only commit
// before the branch exists (it would be born without a manifest), and none
// without the lease keeper's word for the lease. Each rule gets a timeline.
//
// Run with: node src/test-tex-syncplan.mjs

import { SyncPlanner, PROJECT_DELAY_MS, MACHINE_IDLE_MS } from "./tex/syncplan.js";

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

/** A planner on a hand-driven clock, recording each sync it starts and when. */
function planned({ exists = true, vouched = true } = {}) {
  let now = 0;
  let timers = [];
  const runs = [];
  const flags = { exists, vouched };
  const planner = new SyncPlanner({
    run: (kind) => runs.push([kind, now]),
    branchExists: () => flags.exists,
    leaseVouched: () => flags.vouched,
    setTimer: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
    clearTimer: (t) => { timers = timers.filter((x) => x !== t); }
  });
  const advance = (ms) => {
    const until = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > until) break;
      timers.shift();
      now = next.at;
      next.fn();
    }
    now = until;
  };
  return { planner, runs, advance, flags, pending: () => timers.length, at: () => now };
}

console.log("\nan edit goes down the project lane, the machine follows when idle");
{
  const t = planned();
  t.planner.changed();
  t.advance(PROJECT_DELAY_MS);
  eq("the project lane commits after the short debounce", t.runs, [["project", PROJECT_DELAY_MS]]);
  t.advance(MACHINE_IDLE_MS);
  eq("and the machine lane once the page has been idle", t.runs.at(-1), ["full", MACHINE_IDLE_MS]);
  t.planner.synced();
  t.advance(60 * 60 * 1000);
  eq("nothing more once it is synced", t.runs.length, 2);
  eq("and no timer is left", t.pending(), 0);
}

console.log("\na change made while a full sync's commits are out stays owed");
{
  // The page lets the guest go once the sync has read the disk (captured()),
  // so a compile can run and change the disk before the commits land. Its
  // change is the next sync's: synced() used to clear everything, which
  // forgot it until the next edit.
  const t = planned();
  t.planner.changed();
  t.planner.hidden();
  eq("the full sync ran", t.runs.map(([k]) => k), ["full"]);
  const mark = t.planner.captured();
  t.advance(1000);
  t.planner.changed();
  t.planner.synced(mark);
  t.advance(PROJECT_DELAY_MS);
  eq("the change after the capture still commits the project lane", t.runs.at(-1)[0], "project");
  t.advance(MACHINE_IDLE_MS);
  eq("and the machine lane follows once idle", t.runs.at(-1)[0], "full");
  eq("three syncs in all", t.runs.length, 3);

  const quiet = planned();
  quiet.planner.changed();
  quiet.planner.hidden();
  const clean = quiet.planner.captured();
  quiet.planner.synced(clean);
  quiet.advance(MACHINE_IDLE_MS * 3);
  eq("with no change after the capture, nothing is owed", quiet.runs.length, 1);
  eq("and no timer is left", quiet.pending(), 0);
}

console.log("\nwork postpones the machine lane, not the project lane");
{
  const t = planned();
  t.planner.changed();
  for (let i = 0; i < 10; i++) { t.advance(60 * 1000); t.planner.activity(); }
  eq("ten minutes of activity: the project committed, the machine waited",
     t.runs.map(([k]) => k), ["project"]);
  t.advance(MACHINE_IDLE_MS);
  eq("then the machine lane, once", t.runs.map(([k]) => k), ["project", "full"]);
}
{
  const t = planned();
  t.planner.activity();
  t.advance(MACHINE_IDLE_MS * 3);
  eq("activity with nothing owed syncs nothing", t.runs, []);
}

console.log("\nmany saves, few commits");
{
  const t = planned();
  for (let i = 0; i < 20; i++) { t.planner.changed(); t.advance(3000); }
  t.advance(PROJECT_DELAY_MS);
  eq("saves 3 s apart debounce into one project commit", t.runs.filter(([k]) => k === "project").length, 1);
}

console.log("\nthe tab going out of sight settles the machine");
{
  const t = planned();
  t.planner.changed();
  t.advance(1000);
  t.planner.hidden();
  eq("a full sync at once, instead of a project commit later", t.runs, [["full", 1000]]);
  t.planner.synced();
  t.advance(MACHINE_IDLE_MS * 2);
  eq("and nothing pending after it", t.runs.length, 1);
  const quiet = planned();
  quiet.planner.hidden();
  eq("hidden with nothing owed does nothing", quiet.runs, []);
}

console.log("\nthe guards: no project-only commit that could hurt the branch");
{
  // A fresh branch: the machine lane has not created it yet.
  const fresh = planned({ exists: false });
  fresh.planner.changed();
  fresh.advance(PROJECT_DELAY_MS);
  eq("before the branch exists the fast lane is a full sync", fresh.runs, [["full", PROJECT_DELAY_MS]]);

  // The keeper cannot vouch for the lease (renewals failing).
  const shaky = planned({ vouched: false });
  shaky.planner.changed();
  shaky.advance(PROJECT_DELAY_MS);
  eq("without the lease vouched for, also a full sync (which asserts it)",
     shaky.runs.map(([k]) => k), ["full"]);

  // The guards are read when the timer fires, not when the edit is made.
  const later = planned({ exists: false });
  later.planner.changed();
  later.flags.exists = true;
  later.advance(PROJECT_DELAY_MS);
  eq("a branch established in the meantime gets the project lane", later.runs.map(([k]) => k), ["project"]);
}

console.log("\nthe default timers, called the way a browser allows");
{
  // See test-lease.mjs: a browser's setTimeout called with the planner as
  // `this` throws "Illegal invocation"; Node does not, so the check is
  // restored here before the defaults are used.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = function (fn, ms) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return realSet(fn, ms);
  };
  globalThis.clearTimeout = function (t) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return realClear(t);
  };
  let error = null;
  try {
    const planner = new SyncPlanner({ run: () => {}, branchExists: () => true, leaseVouched: () => true });
    planner.changed();
    planner.activity();
    planner.stop();
  } catch (err) { error = err; }
  finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
  check("changed, activity and stop with the default timers do not throw", error === null, error && error.message);
}

console.log("\nstopping");
{
  const t = planned();
  t.planner.changed();
  t.planner.stop();
  t.advance(MACHINE_IDLE_MS * 2);
  eq("a stopped planner starts nothing", t.runs, []);
}

console.log("\na sync that failed is tried again after the next idle stretch");
{
  // The idle machine sync fails -- the network dropped its first read, say.
  // Nothing is lost, but it used to wait for the user to type or compile.
  const t = planned();
  t.planner.changed();
  t.advance(PROJECT_DELAY_MS + MACHINE_IDLE_MS);
  eq("the idle sync ran", t.runs.at(-1)[0], "full");
  const failedAt = t.at();
  t.planner.failed();
  t.advance(MACHINE_IDLE_MS);
  eq("after a failure it runs again an idle stretch later", t.runs.at(-1), ["full", failedAt + MACHINE_IDLE_MS]);
  t.planner.synced();
  t.planner.failed();
  t.advance(10 * MACHINE_IDLE_MS);
  eq("once a sync has landed, a stray failure owes nothing", t.runs.length, 3);
  eq("and leaves no timer", t.pending(), 0);
}

console.log("\na project commit that did not land is tried again");
{
  // The full sync's machine commit landed and the project commit after it
  // did not. synced() cleared every timer, and the branch's project/ waited
  // for the next edit.
  const t = planned();
  t.planner.changed();
  t.planner.hidden();
  eq("the full sync ran", t.runs.map(([k]) => k), ["full"]);
  t.planner.synced();
  const failedAt = t.at();
  t.planner.projectFailed();
  t.advance(PROJECT_DELAY_MS);
  eq("not on the short debounce, which against a host that is down is a push every 15 s", t.runs.length, 1);
  t.advance(MACHINE_IDLE_MS);
  eq("but after the idle stretch, down the project lane", t.runs.at(-1), ["project", failedAt + MACHINE_IDLE_MS]);
  t.advance(10 * MACHINE_IDLE_MS);
  eq("once", t.runs.length, 2);
  eq("leaving no timer", t.pending(), 0);
}
{
  const t = planned({ vouched: false });
  t.planner.projectFailed();
  t.advance(MACHINE_IDLE_MS);
  eq("without the lease vouched for, the retry is a full sync", t.runs.map(([k]) => k), ["full"]);
}
{
  const t = planned();
  t.planner.projectFailed();
  t.advance(1000);
  t.planner.changed();
  t.advance(PROJECT_DELAY_MS);
  eq("an edit meanwhile brings it forward to the short debounce", t.runs, [["project", 1000 + PROJECT_DELAY_MS]]);
}

// An install is tens of megabytes of disk: synced at once, not after two
// idle minutes, when the tab was likelier to be closed first.
console.log("\nan install syncs the machine at once");
{
  const t = planned();
  t.planner.changed();
  t.advance(1000);
  t.planner.now();
  eq("a full sync starts there and then, the pending project commit folded into it", t.runs, [["full", 1000]]);
  check("the machine is owed until that sync lands", t.planner.machineOwed);
  const mark = t.planner.captured();
  t.planner.synced(mark);
  eq("and once it has, nothing is left to run", [t.planner.machineOwed, t.pending()], [false, 0]);
  t.advance(MACHINE_IDLE_MS * 2);
  eq("no sync later for it", t.runs.length, 1);
}
{
  // The page starts nothing without the lease, and a sync can fail: either
  // way the idle timer is still armed, and tries again.
  const t = planned();
  t.planner.now();
  t.advance(MACHINE_IDLE_MS);
  eq("a sync that never landed is tried again after the idle stretch", t.runs, [["full", 0], ["full", MACHINE_IDLE_MS]]);
}
{
  const t = planned();
  t.planner.now();
  const mark = t.planner.captured();
  t.planner.changed();
  t.planner.synced(mark);
  check("a change after the sync read the disk is still owed", t.planner.machineOwed && t.pending() > 0);
}

// A program in the terminal wrote to the disk outside the project (pip,
// tlmgr, a file in the home folder): nothing marked it owed, so the status
// bar said synced, hiding the tab synced nothing and closing it lost it.
console.log("\nthe disk changed outside the project");
{
  const t = planned();
  t.planner.machineChanged();
  check("the machine is owed", t.planner.machineOwed);
  t.advance(PROJECT_DELAY_MS);
  eq("no project commit is started for it", t.runs, []);
  t.advance(MACHINE_IDLE_MS - PROJECT_DELAY_MS);
  eq("the machine syncs once the page has been idle", t.runs, [["full", MACHINE_IDLE_MS]]);
}
{
  const t = planned();
  t.planner.machineChanged();
  t.planner.hidden();
  eq("and at once when the tab is hidden", t.runs, [["full", 0]]);
}
{
  const t = planned();
  t.planner.machineChanged();
  t.advance(MACHINE_IDLE_MS / 2);
  t.planner.machineChanged();
  t.advance(MACHINE_IDLE_MS / 2);
  eq("a program that keeps writing does not hold the sync off", t.runs, [["full", MACHINE_IDLE_MS]]);
}
{
  const t = planned();
  t.planner.machineChanged();
  const mark = t.planner.captured();
  t.planner.machineChanged();
  t.planner.synced(mark);
  check("writes after a sync read the disk are still owed", t.planner.machineOwed && t.pending() > 0);
}

// An install running in the Shell: the idle sync paused apk two quiet
// minutes in and uploaded half an install.
console.log("\nan install holds the idle sync");
{
  const t = planned();
  t.planner.machineChanged();
  t.planner.hold(true);
  t.advance(MACHINE_IDLE_MS * 3);
  eq("no idle sync while it runs", t.runs, []);
  t.planner.hold(false);
  t.planner.now();
  eq("its end syncs at once", t.runs, [["full", MACHINE_IDLE_MS * 3]]);
}
{
  const t = planned();
  t.planner.machineChanged();
  t.planner.hold(true);
  t.advance(MACHINE_IDLE_MS * 2);
  t.planner.hold(false);
  eq("ended without a sync of its own (it failed), the idle timer is back", t.pending() > 0 && t.runs.length === 0, true);
  t.advance(MACHINE_IDLE_MS);
  eq("and the owed sync runs after the idle stretch", t.runs, [["full", MACHINE_IDLE_MS * 3]]);
}
{
  const t = planned();
  t.planner.machineChanged();
  t.planner.hold(true);
  t.planner.hidden();
  eq("hiding the tab still syncs", t.runs, [["full", 0]]);
}
{
  const t = planned();
  t.planner.hold(true);
  t.planner.hold(false);
  eq("a hold with nothing owed arms nothing", t.pending(), 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
