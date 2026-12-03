// Tests for the lease.
//
// The thing being tested is a race, so the host double has to lose the race the
// way a real one does: a commit whose parent is not the branch's current head is
// rejected. That single rule is what turns a note about who is holding a machine
// into a lock, and a double without it would let both writers win and report
// success twice.
//
// Time is injected. A lease is mostly a statement about expiry, and a test that
// waited for one would be a test nobody runs.
//
// Run with: node src/test-lease.mjs

import { Lease, LeaseError, LeaseKeeper, holderName, uniqueHolderName, TTL_MS, rememberHolder, isOwnHolder, holderAlive, claimLease } from "./core/lease.js";
import { blobId } from "./core/objectid.js";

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
async function throws(name, fn, pattern) {
  try { await fn(); check(name, false, "did not throw"); }
  catch (err) { check(name, pattern.test(err.message), err.message); }
}
const dec = new TextDecoder();

/** A host that enforces fast-forward-only updates, as GitHub's refs do. */
class Host {
  static capabilities = { casRef: true, batchCommit: false, orphanCommit: true };
  constructor() {
    this.objects = new Map(); this.trees = new Map();
    this.commits = new Map(); this.branches = new Map();
    this.rejected = 0; this._n = 0;
  }
  async resolveRef(branch) {
    const head = this.branches.get(branch);
    return head ? { commit: head, tree: this.commits.get(head).tree } : null;
  }
  async readTree(tree) { return this.trees.get(tree) || []; }
  async readObject(id) { return this.objects.get(id); }
  async commit({ branch, message, files, parent = null }) {
    const current = this.branches.get(branch) || null;
    if (current !== parent) {
      this.rejected++;
      const err = new Error("Update is not a fast forward");
      err.status = 422;
      throw err;
    }
    for (const f of files) {
      if (!f.id) throw new Error(`${f.path} was handed over with no object id`);
      this.objects.set(f.id, f.bytes);
    }
    const tree = `t${++this._n}`;
    this.trees.set(tree, files.map((f) => ({ path: f.path, id: f.id, size: f.bytes.length })));
    const commit = `c${++this._n}`;
    this.commits.set(commit, { tree, parents: parent ? [parent] : [], message });
    this.branches.set(branch, commit);
    return { commit, requests: files.length + 3 };
  }
}

/** A host with no compare-and-swap, as GitLab and Forgejo were measured to be. */
class LooseHost extends Host {
  static capabilities = { casRef: false, batchCommit: true, orphanCommit: false };
  async commit(options) {
    // Accepts whatever it is given, whoever moved last.
    const current = this.branches.get(options.branch) || null;
    return super.commit({ ...options, parent: current });
  }
}

/**
 * A batch-commit host that, like GitLab and Forgejo, tells a create from an
 * update by the file the caller says it replaces: a create over an existing
 * path is refused. This is the host on which a lease that never sends
 * `replaces` can be taken but never renewed, released or retaken.
 */
class BatchHost extends Host {
  static capabilities = { casRef: false, batchCommit: true, orphanCommit: false };
  async commit(options) {
    const current = this.branches.get(options.branch) || null;
    const tree = current ? this.trees.get(this.commits.get(current).tree) : [];
    for (const file of options.files || []) {
      const exists = tree.some((entry) => entry.path === file.path);
      if (exists && !file.replaces) {
        throw Object.assign(new Error("A file with this name already exists"), { status: 400 });
      }
      if (!exists && file.replaces) {
        throw Object.assign(new Error("A file with this name doesn't exist"), { status: 400 });
      }
    }
    return super.commit({ ...options, parent: current });
  }
}

let clock = 1_000_000;
const now = () => clock;
const lease = (host, holder, options = {}) =>
  new Lease({ host, branch: "machine-1", holder, now, ...options });

// ---------------------------------------------------------------- taking one

console.log("\ntaking a machine");
{
  const host = new Host();
  const one = lease(host, "tab-a");
  const taken = await one.acquire();
  check("a machine with no lease can be taken", taken.held);
  eq("by whoever asked", taken.holder, "tab-a");
  eq("and it is enforced on a host with compare-and-swap", taken.enforced, true);
  check("the holder holds it", await one.held());

  const record = await one.read();
  eq("which is recorded on a branch of its own", record.machine, "machine-1");
  eq("in a file", record.state, "held");
  check("with an expiry", record.expiresAt > clock);
  eq("on the lease branch, not the machine's", one.branch, "machine-1-lease");
  check("and the machine's own branch is untouched",
        (await host.resolveRef("machine-1")) === null);
}
{
  const host = new Host();
  await lease(host, "tab-a").acquire();
  const two = lease(host, "tab-b");
  let refused = null;
  try { await two.acquire(); } catch (err) { refused = err; }
  check("a second tab is refused", refused instanceof LeaseError);
  eq("and told who has it", refused.holder, "tab-a");
  check("and for how long", refused.remainingMs > 0);
  check("the message says what would happen if it went ahead",
        /never saw their writes/.test(refused.message), refused.message);
  check("the second tab does not hold it", !(await two.held()));
}

// ------------------------------------- a host that tells create from update

console.log("\na lease on a host whose file API distinguishes create from update");
{
  const host = new BatchHost();
  const one = lease(host, "tab-a");
  await one.acquire();
  const record = await one.read();
  check("the record exposes the blob an update must replace",
        typeof record.blob === "string" && record.blob.length > 0, record.blob);

  clock += 4 * 60 * 1000;
  const renewed = await one.renew();
  check("a renewal is an update over the existing file, not a create", renewed.held);

  const released = await one.release();
  check("a release is an update too", released.released);
  eq("and says so on the branch", (await one.read()).state, "released");

  const again = lease(host, "tab-a");
  const retaken = await again.acquire();
  check("a released lease can be taken again by an update", retaken.held);
}

// ------------------------------------------------------------------- expiry

console.log("\nwhen a tab goes away");
{
  const host = new Host();
  const one = lease(host, "tab-a", { ttlMs: 60000 });
  await one.acquire();
  const two = lease(host, "tab-b", { ttlMs: 60000 });

  clock += 59000;
  let refused = null;
  try { await two.acquire(); } catch (err) { refused = err; }
  check("a lease that has not expired still refuses", refused instanceof LeaseError);

  clock += 2000;
  const events = [];
  const three = new Lease({ host, branch: "machine-1", holder: "tab-b", ttlMs: 60000, now,
                            onEvent: (e) => events.push(e.type) });
  const taken = await three.acquire();
  check("an expired one can be taken", taken.held);
  eq("and the taking is noticed", events[0], "expired");
  check("the old holder no longer holds it", !(await one.held()));
}
{
  const host = new Host();
  const one = lease(host, "tab-a", { ttlMs: 60000 });
  const first = await one.acquire();
  clock += 30000;
  const renewed = await one.renew();
  check("a holder can push the expiry out", renewed.expiresAt > clock + 59000);
  eq("without pretending it was acquired later", renewed.acquiredAt, first.acquiredAt);
  check("though it records when it was renewed", renewed.renewedAt > first.renewedAt);

  clock += 59000;
  check("so it is still held where it would otherwise have lapsed", await one.held());
}
{
  const host = new Host();
  const one = lease(host, "tab-a", { ttlMs: 60000 });
  await one.acquire();
  const two = lease(host, "tab-b", { ttlMs: 60000 });
  clock += 61000;
  await two.acquire();

  let lost = null;
  try { await one.renew(); } catch (err) { lost = err; }
  check("renewing a lease somebody else took is refused", lost instanceof LeaseError);
  check("and says who has it now", /tab-b/.test(lost.message), lost.message);
}

// ------------------------------------------------------------------ writing

console.log("\nbefore writing");
{
  const host = new Host();
  const one = lease(host, "tab-a", { ttlMs: 60000 });
  await one.acquire();
  check("a holder may write", await one.assertHeld());

  clock += 61000;
  let expired = null;
  try { await one.assertHeld(); } catch (err) { expired = err; }
  check("a lapsed lease refuses the write", expired instanceof LeaseError);
  check("and says so as a lapse rather than as a theft", expired.expired === true);
  check("naming what may have happened meanwhile",
        /another tab may have taken/.test(expired.message), expired.message);
}
{
  const host = new Host();
  const one = lease(host, "tab-a");
  let none = null;
  try { await one.assertHeld(); } catch (err) { none = err; }
  check("writing with no lease at all is refused", none instanceof LeaseError);
  check("with the instruction, not just the fact",
        /Take the lease before writing/.test(none.message), none.message);
}

// ------------------------------------------------------------------ release

console.log("\ngiving it up");
{
  const host = new Host();
  const one = lease(host, "tab-a");
  await one.acquire();
  eq("a holder can release", (await one.release()).released, true);
  check("after which nobody holds it", !(await one.held()));

  const two = lease(host, "tab-b");
  const taken = await two.acquire();
  check("and the next tab takes it without waiting for an expiry", taken.held);

  eq("releasing something you do not hold does nothing",
     (await one.release()).released, false);
}

// --------------------------------------------------------------- the race

console.log("\nthe race the lease exists for");
{
  // Both tabs read the same state and both decide to take it. On a host with
  // fast-forward-only updates exactly one can win, and the loser is told.
  const host = new Host();
  const a = lease(host, "tab-a");
  const b = lease(host, "tab-b");

  const results = await Promise.allSettled([a.acquire(), b.acquire()]);
  const won = results.filter((r) => r.status === "fulfilled");
  const lost = results.filter((r) => r.status === "rejected");
  eq("exactly one wins", won.length, 1);
  eq("and exactly one loses", lost.length, 1);
  check("the loser is told it was a race", lost[0].reason.raced === true ||
        lost[0].reason instanceof LeaseError, String(lost[0].reason));
  check("the host rejected the second write", host.rejected >= 1);

  const holder = (await a.read()).holder;
  check("and the machine has exactly one holder", holder === "tab-a" || holder === "tab-b");
}
{
  // The same on a host that cannot arbitrate. It still records and still refuses
  // the obvious case, and it does not claim to be enforcing anything.
  const host = new LooseHost();
  const a = new Lease({ host, branch: "machine-1", holder: "tab-a", now });
  const taken = await a.acquire();
  eq("a host without compare-and-swap says so", taken.enforced, false);

  const b = new Lease({ host, branch: "machine-1", holder: "tab-b", now });
  let refused = null;
  try { await b.acquire(); } catch (err) { refused = err; }
  check("a lease that is plainly held is still refused there", refused instanceof LeaseError);
}
{
  const names = new Set(Array.from({ length: 200 }, () => holderName()));
  check("holder names do not collide in practice", names.size === 200);
  check("and say what they are", [...names][0].startsWith("tab-"));
}
{
  // Stability across a reload is what saves a tab from its own predecessor:
  // the unload-time release is a best-effort commit racing the teardown, so
  // the next load has to be recognized as the same holder. The tab's session
  // storage is that memory; a different tab brings its own.
  const storage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value))
    };
  };

  globalThis.sessionStorage = storage();
  let first;
  try {
    first = holderName();
    check("a reloaded tab keeps the name it had", holderName() === first);
  } finally { delete globalThis.sessionStorage; }

  globalThis.sessionStorage = storage();
  try {
    check("a different tab is a different holder", holderName() !== first);
  } finally { delete globalThis.sessionStorage; }
}


// ------------------------------------------------- the engine refusing to write

console.log("\nwhat the engine does with one");
{
  const { Machine } = await import("./core/machine.js");
  const { MemoryDevice } = await import("./device/memory.js");
  const { Governor } = await import("./core/governor.js");

  const host = new Host();
  host.requestCount = 0;
  const holder = "tab-a";
  const held = lease(host, holder, { ttlMs: 60000 });
  await held.acquire();

  const machine = (leaseFor) => new Machine({
    host, branch: "machine-1", lease: leaseFor,
    device: new MemoryDevice({ diskSize: 1024 * 1024 }),
    governor: new Governor({ ratePerMin: 6e6, concurrency: 4 })
  });

  const mine = machine(held);
  await mine.load({ diskSize: 1024 * 1024, chunkSize: 256 * 1024, base: "blank", baseIsBlank: true });
  const ok = await mine.sync({ message: "the holder writes" });
  check("the holder syncs", !!ok.commit);

  // A second tab, with its own lease object, holding nothing.
  const other = lease(host, "tab-b", { ttlMs: 60000 });
  const theirs = machine(other);
  await theirs.load({ diskSize: 1024 * 1024, chunkSize: 256 * 1024, base: "blank", baseIsBlank: true });
  theirs.markHydrated();
  let refused = null;
  try { await theirs.sync({ message: "the other tab writes" }); } catch (err) { refused = err; }
  check("a tab that does not hold the machine cannot sync", refused instanceof LeaseError);
  check("and is told who does", /tab-a/.test(refused.message), refused && refused.message);

  clock += 61000;
  let lapsed = null;
  try { await mine.sync({ message: "after the lease lapsed" }); } catch (err) { lapsed = err; }
  check("and neither can the holder once it has lapsed", lapsed instanceof LeaseError);
  check("which is a different message from being outbid", lapsed.expired === true);

  await held.renew();
  const again = await mine.sync({ message: "renewed" });
  check("renewing lets it write again", !!again.commit);
}

// ------------------------------------------------------- keeping a lease

/** A clock and timers the test advances by hand. */
function fakeTime() {
  let now = 0;
  let timers = [];
  return {
    now: () => now,
    setTimer: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; },
    clearTimer: (t) => { timers = timers.filter((x) => x !== t); },
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > until) break;
        timers.shift();
        now = next.at;
        await next.fn();
        await new Promise((r) => setTimeout(r, 0));
      }
      now = until;
    },
    pending: () => timers.length
  };
}

console.log("\nkeeping a lease, and saying when it is not kept");
{
  const time = fakeTime();
  const outcomes = [];
  let answer = "ok";
  const lease = { renewals: 0, async renew() {
    this.renewals++;
    if (answer === "down") throw Object.assign(new Error("fetch failed"), { status: 503 });
    if (answer === "taken") throw new LeaseError("held by tab-other", { holder: "tab-other" });
    return {};
  } };
  const keeper = new LeaseKeeper({
    lease, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer,
    onLost: (err) => outcomes.push(["lost", err.holder]),
    onTrouble: (err, info) => outcomes.push(["trouble", info.expired]),
    onRecovered: () => outcomes.push(["recovered"])
  });
  keeper.start();
  check("a lease just taken holds", keeper.holds());
  await time.advance(4 * 60 * 1000);
  eq("it is renewed on the 4-minute beat", lease.renewals, 1);

  answer = "down";
  await time.advance(4 * 60 * 1000);
  eq("a failed renewal is reported, not swallowed", outcomes, [["trouble", false]]);
  await time.advance(30 * 1000);
  eq("and retried after 30 s, not at the next beat", lease.renewals, 3);
  check("while the confirmation is recent, it still holds", keeper.holds());

  // Down past the TTL: the lease may have lapsed. holds() stops vouching.
  await time.advance(TTL_MS);
  check("past the TTL it no longer holds", !keeper.holds());
  check("and the trouble says expired", outcomes.some(([kind, expired]) => kind === "trouble" && expired));

  answer = "ok";
  await time.advance(30 * 1000);
  check("a renewal that lands afterwards recovers it", outcomes.at(-1)[0] === "recovered" && keeper.holds());

  answer = "taken";
  await time.advance(4 * 60 * 1000);
  eq("somebody else holding it is a loss, with their name", outcomes.at(-1), ["lost", "tab-other"]);
  check("a lost lease holds nothing", !keeper.holds() && keeper.lost);
  const after = lease.renewals;
  await time.advance(60 * 60 * 1000);
  eq("and is not renewed again", lease.renewals, after);
  eq("no timer is left behind", time.pending(), 0);
}

console.log("\nthe keeper's default timers, called the way a browser allows");
{
  // A browser's setTimeout must be called with the window (or nothing) as
  // `this`; stored as an option and called as this.setTimer() it throws
  // "Illegal invocation" -- which a real tab hit at boot, after acquire,
  // leaving the lease unrenewed and the tab unable to sync. Node does not
  // check the receiver, so the check is put back here for the test.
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
    const keeper = new LeaseKeeper({ lease: { async renew() { return {}; } } });
    keeper.start();
    keeper.stop();
  } catch (err) { error = err; }
  finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
  check("start and stop with the default timers do not throw", error === null, error && error.message);
}

console.log("\nstopping the keeper while a renewal is in flight");
{
  // A stop is what a failed boot does to its keeper. A renewal already in
  // flight must not land, reschedule itself, and keep renewing a lease the
  // page has given up on.
  let finish = null;
  const lease = { async renew() { return new Promise((resolve) => { finish = resolve; }); } };
  const timers = [];
  const keeper = new LeaseKeeper({
    lease, intervalMs: 1000,
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: (timer) => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); }
  });
  keeper.start();
  eq("a started keeper has one renewal scheduled", timers.length, 1);
  const inFlight = keeper.tick();
  eq("the renewal takes the scheduled timer's place", timers.length, 0);
  keeper.stop();
  finish({});
  await inFlight;
  eq("a stop during the renewal leaves no timer behind", timers.length, 0);
  check("and the keeper stays stopped", keeper.stopped);
}

// ------------------------------------------------------- duplicated tabs

/** A BroadcastChannel between tabs: a message reaches every other member. */
function fakeBus() {
  const members = [];
  return {
    join() {
      const listeners = new Set();
      const member = {
        listeners,
        addEventListener: (type, fn) => listeners.add(fn),
        removeEventListener: (type, fn) => listeners.delete(fn),
        postMessage: (data) => {
          for (const other of members) {
            if (other === member) continue;
            setTimeout(() => { for (const fn of [...other.listeners]) fn({ data }); }, 1);
          }
        }
      };
      members.push(member);
      return member;
    },
    leave(member) { members.splice(members.indexOf(member), 1); }
  };
}
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, v), map };
}

console.log("\none holder name per live tab");
{
  const bus = fakeBus();
  const first = fakeStorage();
  const original = await uniqueHolderName({ channel: bus.join(), storage: first, waitMs: 20 });
  check("a first tab gets a name", /^tab-/.test(original));

  // Duplicating a tab copies its sessionStorage, name included.
  const copied = fakeStorage(Object.fromEntries(first.map));
  check("the duplicate starts with the same stored name", copied.getItem("machine-holder") === original);
  const duplicate = await uniqueHolderName({ channel: bus.join(), storage: copied, waitMs: 20 });
  check("but the live original answers for it, so the duplicate takes another", duplicate !== original,
        `${duplicate} vs ${original}`);
  eq("and keeps that one for its own reloads", copied.getItem("machine-holder"), duplicate);

  // A reload: the page that had the name is gone, so nobody answers.
  const lone = fakeBus();
  const reloaded = fakeStorage({ "machine-holder": "tab-abc123" });
  eq("a reloaded tab keeps its name, so it can retake its own lease",
     await uniqueHolderName({ channel: lone.join(), storage: reloaded, waitMs: 20 }), "tab-abc123");

  eq("without a channel the stored name is used as before",
     await uniqueHolderName({ channel: null, storage: fakeStorage({ "machine-holder": "tab-zzz" }) }), "tab-zzz");
}

// A tab closed without letting go -- the pagehide release is seven requests
// on GitHub, and the browser ends the page first -- left its lease held for
// up to TTL_MS. The same project opened in another tab of the same browser
// could not sync ("is held by tab-x, not by tab-y"). A holder this browser
// named, that no live tab answers for, is gone and its lease is taken now; a
// holder named anywhere else is waited out or taken over by hand.
console.log("\na lease left by a tab that has gone");
{
  const local = fakeStorage();
  const bus = fakeBus();
  const name = await uniqueHolderName({ channel: bus.join(), storage: fakeStorage(), local, waitMs: 20 });
  check("a tab's name is recorded as this browser's", isOwnHolder(name, local));
  check("a name minted elsewhere is not", !isOwnHolder("tab-elsewhere", local));
  for (let i = 0; i < 60; i++) rememberHolder(`tab-${i}`, local);
  check("the record keeps the newest fifty", isOwnHolder("tab-59", local) && !isOwnHolder("tab-0", local));
  rememberHolder("tab-59", local);
  check("and a name once", JSON.parse(local.getItem("rrd.lease.holders")).filter((n) => n === "tab-59").length === 1);

  // Liveness: a live page answers for its name; a gone one does not.
  const live = fakeBus();
  await uniqueHolderName({ channel: live.join(), storage: fakeStorage({ "machine-holder": "tab-live" }), local: fakeStorage(), waitMs: 20 });
  check("a live tab answers", await holderAlive("tab-live", { channel: live.join(), waitMs: 50 }));
  check("a gone tab does not", !(await holderAlive("tab-gone", { channel: live.join(), waitMs: 50 })));
  check("without a channel nothing is assumed gone", await holderAlive("tab-gone", { channel: null }));

  let clock = 1_000_000;
  const now = () => clock;
  const host = new Host();
  const closed = new Lease({ host, branch: "paper", holder: "tab-closed", now });
  await closed.acquire();
  clock += 60_000;
  const next = new Lease({ host, branch: "paper", holder: "tab-next", now });

  const gone = await claimLease(next, { isOwn: (n) => n === "tab-closed", alive: async () => false });
  eq("this browser's closed tab: taken over at once", gone, { held: true, tookOver: "tab-closed" });
  check("the lease names the new tab", (await next.read()).holder === "tab-next");
  await throws("the closed tab cannot renew it any more", () => closed.renew(), /no longer held by tab-closed/);

  const other = new Lease({ host, branch: "paper", holder: "tab-other", now });
  const alive = await claimLease(other, { isOwn: () => true, alive: async () => true });
  eq("a live tab of this browser: waited for, with its expiry", [alive.held, alive.holder, alive.expiresAt], [false, "tab-next", clock + TTL_MS]);
  check("and its lease untouched", (await next.read()).holder === "tab-next");
  const elsewhere = await claimLease(other, { isOwn: () => false, alive: async () => false });
  eq("another browser's or device's: waited for, never assumed gone", [elsewhere.held, elsewhere.holder], [false, "tab-next"]);

  clock += TTL_MS + 1;
  eq("once it lapses, an ordinary claim takes it", await claimLease(other, { isOwn: () => false }), { held: true });
  check("the lease names that tab", (await other.read()).holder === "tab-other");

  // Take over by hand: the user's choice, for a holder elsewhere.
  const device = new Lease({ host, branch: "paper", holder: "laptop-tab", now });
  const refused = await claimLease(device, { isOwn: () => false });
  check("a holder elsewhere is reported", refused.held === false && refused.holder === "tab-other");
  await device.acquire({ steal: true });
  check("Take over makes it this tab's", (await device.read()).holder === "laptop-tab");
  await throws("and the other tab's next renewal finds it gone", () => other.renew(), /no longer held by tab-other/);

  const fresh = new Lease({ host, branch: "new-paper", holder: "tab-first", now });
  eq("a lease nobody holds is simply taken", await claimLease(fresh), { held: true });
}

// A project named like a lease, beside the project its name points at: it
// read as a free lease, and the write that followed was refused as "taken
// by somebody else" here and added lease.json to it on a merging host.
console.log("a project named like a lease");
{
  const host = new Host();
  const bytes = new TextEncoder().encode("a project's main.tex");
  await host.commit({ branch: "notes-lease", message: "project: a new project",
    files: [{ path: "project/main.tex", bytes, id: await blobId(bytes) }] });
  const head = host.branches.get("notes-lease");
  const lease = new Lease({ host, branch: "notes", holder: "tab-a" });
  await throws("it is not read as a lease, and says why", () => lease.read(), /notes-lease is a branch of its own, not the lease of notes/);
  await throws("taking it is refused the same way", () => lease.acquire(), /branch of its own/);
  await throws("and claimLease() passes it on, naming no holder to wait for",
    () => claimLease(lease, { isOwn: () => false, alive: async () => false }), /branch of its own/);
  check("nothing was written to it", host.branches.get("notes-lease") === head && host.rejected === 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
process.exit(0);
