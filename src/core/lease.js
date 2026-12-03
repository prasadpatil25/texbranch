// One writer at a time.
//
// Conflict retry in the sync engine handles two writes that meet: one lands, the
// other rebuilds on top of it. What it cannot handle is two tabs that both
// believe they own a machine. Each has its own device, its own dirty set, and
// its own idea of what the disk contains; whichever syncs second rebuilds a
// manifest from a device that never saw the first one's writes, and the first
// one's work is gone. Retrying is the wrong tool because nothing went wrong --
// both writes were valid, and both were meant.
//
// So a machine is held rather than shared. The holder is written to a branch of
// its own, and the thing that makes it a lock rather than a note is the host: a
// fast-forward-only reference update rejects a second writer who started from
// the same commit. That is a compare-and-swap, and it is what `casRef` in the
// host capabilities means.
//
// It is a lease and not a lock because a browser tab can close without warning,
// and a lock nobody can release is worse than no lock. A lease expires. Taking
// one that has expired is allowed, and is still arbitrated by the same
// compare-and-swap, so two tabs reclaiming an abandoned machine cannot both win.
//
// Where the host has no compare-and-swap -- GitLab and Forgejo, measured, not
// assumed -- this still records who holds a machine and still refuses the
// obvious collisions. It cannot promise exclusion, and says so rather than
// implying a guarantee the host does not offer.

import { blobId } from "./objectid.js";

/** Where the holder is recorded, inside the lease branch's tree. */
export const FILE = "lease.json";

/** Long enough to survive a slow sync, short enough that a dead tab frees up. */
export const TTL_MS = 10 * 60 * 1000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class LeaseError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "LeaseError";
    Object.assign(this, details);
  }
}

export class Lease {
  /**
   * @param {Object} options
   * @param {Object} options.host
   * @param {string} options.branch the machine's branch; the lease takes its own
   * @param {string} options.holder who is asking, stable for as long as they hold it
   * @param {number} [options.ttlMs]
   * @param {() => number} [options.now]
   * @param {(event: Object) => void} [options.onEvent]
   */
  constructor({ host, branch, holder, ttlMs = TTL_MS, now = () => Date.now(), onEvent } = {}) {
    if (!host) throw new Error("a host is required");
    if (!branch) throw new Error("the machine's branch is required");
    if (!holder) throw new Error("a holder is required: whoever takes a lease has to be nameable");
    this.host = host;
    this.branch = `${branch}-lease`;
    this.machineBranch = branch;
    this.holder = holder;
    this.ttlMs = ttlMs;
    this._now = now;
    this.onEvent = onEvent || (() => {});
    this.state = null;
  }

  /** Whether this host can actually enforce what a lease promises. */
  get enforced() {
    const capabilities = this.host.constructor && this.host.constructor.capabilities;
    return !!(capabilities && capabilities.casRef);
  }

  /** The lease as it stands, or null if nobody has ever taken one. */
  async read() {
    const head = await this.host.resolveRef(this.branch);
    if (!head) return null;
    const entries = await this.host.readTree(head.tree);
    const entry = entries.find((e) => e.path === FILE);
    // A ref of the name holding other files is not a lease: a project named
    // "x-lease" beside a project "x". Taken for a free lease, the write that
    // followed was refused on GitHub as "taken by somebody else" and, on a
    // host that merges trees, added lease.json to that project.
    if (!entry && entries.length) {
      throw new LeaseError(`${this.branch} is a branch of its own, not the lease of ${this.machineBranch}: ` +
        "rename one of the two to open this one with its machine", { foreign: true });
    }
    if (!entry) return null;
    const bytes = await this.host.readObject(entry.id);
    return { ...JSON.parse(decoder.decode(bytes)), commit: head.commit, blob: entry.id };
  }

  /**
   * Take the machine, or say who has it.
   *
   * @returns {Promise<{held: boolean, holder: string, expiresAt: number, enforced: boolean}>}
   * @throws {LeaseError} when somebody else holds it and has not let it expire
   */
  async acquire({ steal = false } = {}) {
    const current = await this.read();
    const now = this._now();

    if (current && current.holder !== this.holder && current.state === "held") {
      const remaining = current.expiresAt - now;
      if (remaining > 0 && !steal) {
        throw new LeaseError(
          `${this.machineBranch} is held by ${current.holder} for another ` +
          `${Math.ceil(remaining / 1000)}s. Syncing from here would commit a disk ` +
          `that never saw their writes.`,
          { holder: current.holder, expiresAt: current.expiresAt, remainingMs: remaining }
        );
      }
      this.onEvent({
        type: remaining > 0 ? "stolen" : "expired",
        from: current.holder, byMs: -remaining
      });
    }

    return this._write("held", current);
  }

  /**
   * Push the expiry out. The holder has to still be the holder: a renewal that
   * finds somebody else in possession is not a renewal, it is a discovery.
   */
  async renew() {
    const current = await this.read();
    if (!current || current.holder !== this.holder || current.state !== "held") {
      throw new LeaseError(
        `${this.machineBranch} is no longer held by ${this.holder}` +
        (current ? `; ${current.state === "held" ? current.holder + " has it" : "it was released"}` : ""),
        { holder: current ? current.holder : null }
      );
    }
    return this._write("held", current);
  }

  /** Give it up. Cheaper for the next holder than waiting out the expiry. */
  async release() {
    const current = await this.read();
    if (!current || current.holder !== this.holder) return { released: false };
    await this._write("released", current);
    return { released: true };
  }

  /** Whether this holder may write to the machine right now. */
  async held() {
    const current = await this.read();
    if (!current) return false;
    return current.holder === this.holder &&
           current.state === "held" &&
           current.expiresAt > this._now();
  }

  /**
   * The check a writer makes before writing.
   *
   * Separate from held() because a caller about to commit wants the reason, not
   * a boolean: what it does next depends on whether the lease lapsed or somebody
   * else took it.
   */
  async assertHeld() {
    const current = await this.read();
    if (!current || current.state !== "held") {
      throw new LeaseError(
        `nothing holds ${this.machineBranch}. Take the lease before writing to it.`,
        { holder: null }
      );
    }
    if (current.holder !== this.holder) {
      throw new LeaseError(
        `${this.machineBranch} is held by ${current.holder}, not by ${this.holder}.`,
        { holder: current.holder, expiresAt: current.expiresAt }
      );
    }
    if (current.expiresAt <= this._now()) {
      throw new LeaseError(
        `the lease on ${this.machineBranch} expired ` +
        `${Math.ceil((this._now() - current.expiresAt) / 1000)}s ago. Renew it before writing: ` +
        `another tab may have taken the machine in the meantime.`,
        { holder: this.holder, expiresAt: current.expiresAt, expired: true }
      );
    }
    return true;
  }

  async _write(state, current) {
    const now = this._now();
    const record = {
      holder: this.holder,
      state,
      machine: this.machineBranch,
      acquiredAt: current && current.holder === this.holder && current.acquiredAt
        ? current.acquiredAt : now,
      renewedAt: now,
      expiresAt: state === "held" ? now + this.ttlMs : now,
      enforced: this.enforced
    };
    const bytes = encoder.encode(JSON.stringify(record, null, 2) + "\n");

    try {
      const result = await this.host.commit({
        branch: this.branch,
        message: `${state} by ${this.holder}`,
        files: [{
          path: FILE, bytes, id: await blobId(bytes),
          // What the file holds now, for a host whose per-file API needs it:
          // GitLab maps a present `replaces` to `update`, Forgejo to an
          // `update` carrying the blob sha. Without it every later write is a
          // `create` over an existing path, which both refuse -- so a renewal
          // or a release would fail, and a tab would lose the machine when
          // the lease expired.
          ...(current && current.blob ? { replaces: current.blob } : {})
        }],
        parent: current ? current.commit : null,
        branchExists: !!current
      });
      this.state = { ...record, commit: result.commit };
      this.onEvent({ type: state, holder: this.holder, expiresAt: record.expiresAt });
      return { ...this.state, held: state === "held", enforced: this.enforced };
    } catch (err) {
      // A rejected fast-forward is the compare-and-swap doing its job: somebody
      // moved the lease between the read and the write, which is exactly the
      // race a lease exists to settle.
      if (err.status === 422 || /fast.?forward|not a fast/i.test(err.message || "")) {
        const now = await this.read();
        throw new LeaseError(
          `${this.machineBranch} was taken by ${now ? now.holder : "somebody else"} ` +
          `while this tab was asking for it.`,
          { holder: now ? now.holder : null, raced: true }
        );
      }
      throw err;
    }
  }
}

/**
 * A name for whoever is asking.
 *
 * Stable for as long as a tab lives and different between tabs, which is the
 * whole requirement: two tabs must not accidentally share one. Stable has to
 * include across a reload, because a page cannot count on its unload-time
 * release reaching the host before the browser kills it -- that commit is
 * fired from pagehide and races the teardown. If the next load minted a fresh
 * name, the tab would then be refused by the lease its own predecessor took
 * and lose the machine for the rest of the TTL. Keeping the name in the tab's
 * own storage means the retake is recognized as the same holder.
 */
const HOLDER_KEY = "machine-holder";

export function holderName(prefix = "tab") {
  try {
    const stored = sessionStorage.getItem(HOLDER_KEY);
    if (stored) return stored;
    const name = `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(HOLDER_KEY, name);
    return name;
  } catch {
    // No storage -- a worker, a test, a sandboxed frame. A fresh name per call
    // is the older behaviour, and nothing that has storage ever sees it.
    return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

/**
 * Keep a held lease held, and say so when it is not.
 *
 * The page used to renew on a bare interval with every failure swallowed, so
 * a tab whose lease had lapsed (a laptop asleep past the TTL) or been taken
 * learned it only when a sync was refused -- minutes later, with the edits
 * in between already typed against a branch it no longer owned. This renews
 * on the same 4-minute beat, retries a failure every 30 s rather than at the
 * next beat, and reports the two outcomes apart: trouble (the host did not
 * answer; the lease is probably still ours) and loss (a LeaseError: somebody
 * else holds it, or it was released). A renewal that succeeds after a lapse
 * recovers it -- renew() checks the holder, not the expiry, so a lease nobody
 * took in the meantime is still this tab's.
 *
 * holds() is what a writer that does not read the lease itself asks: whether
 * the last confirmation is recent enough that the lease cannot have expired.
 * Only an explicit steal can take it sooner, and the next renewal notices.
 */
export class LeaseKeeper {
  constructor({
    lease, intervalMs = 4 * 60 * 1000, retryMs = 30 * 1000, ttlMs = TTL_MS,
    // Wrapped, not passed bare: stored on `this` and called as this.setTimer(),
    // a browser's setTimeout throws "Illegal invocation" (its receiver must be
    // the window). Node does not check, so only a real tab showed it.
    now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t),
    onLost = () => {}, onTrouble = () => {}, onRecovered = () => {}
  }) {
    Object.assign(this, { lease, intervalMs, retryMs, ttlMs, now, setTimer, clearTimer, onLost, onTrouble, onRecovered });
    this.confirmedAt = null;
    this.lost = false;
    this.troubled = false;
    this.timer = null;
    // A keeper that has not been started, or has been stopped, must not
    // schedule another renewal. A renewal already in flight when stop() is
    // called would otherwise land, reschedule, and keep renewing a lease the
    // page has given up on (a failed boot, a closed machine).
    this.stopped = true;
  }

  /** Begin keeping a lease just acquired (or renewed) at `confirmedAt`. */
  start(confirmedAt = this.now()) {
    this.confirmedAt = confirmedAt;
    this.lost = false;
    this.stopped = false;
    this._schedule(this.intervalMs);
  }

  stop() {
    this.stopped = true;
    this._clear();
  }

  /** Whether the lease is confirmed with at least `marginMs` of its TTL left. */
  holds(marginMs = 60 * 1000) {
    return !this.lost && this.confirmedAt !== null &&
           this.now() - this.confirmedAt < this.ttlMs - marginMs;
  }

  /** One renewal; the timer calls it, and a caller may too. */
  async tick() {
    // Clear whatever was scheduled, including a timer this manual call is
    // replacing; a stop during the renewal below must leave nothing behind.
    this._clear();
    if (this.lost || this.stopped) return;
    try {
      await this.lease.renew();
      if (this.stopped) return;
      this.confirmedAt = this.now();
      if (this.troubled) { this.troubled = false; this.onRecovered(); }
      this._schedule(this.intervalMs);
    } catch (err) {
      if (err instanceof LeaseError) {
        if (this.stopped) return;
        this.lost = true;
        this.stop();
        this.onLost(err);
        return;
      }
      if (this.stopped) return;
      this.troubled = true;
      const since = this.confirmedAt === null ? Infinity : this.now() - this.confirmedAt;
      this.onTrouble(err, { sinceMs: since, expired: since >= this.ttlMs });
      this._schedule(this.retryMs);
    }
  }

  _clear() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  _schedule(ms) {
    this._clear();
    if (this.stopped) return;
    this.timer = this.setTimer(() => { this.tick(); }, ms);
  }
}

/**
 * A holder name no other open tab is using.
 *
 * holderName() keeps the name in sessionStorage so a reload is the same
 * holder -- but a browser copies sessionStorage into a duplicated tab, and
 * the duplicate then shared the original's name: both tabs "held" the lease,
 * and the lease's whole promise (one writer) was gone. So a page asks, over
 * a BroadcastChannel, whether a live tab already answers to its name. One
 * that does replies "taken", and the asker takes a fresh name (and stores
 * it, so its own reloads keep it). A reload gets no answer -- the page that
 * had the name is gone -- and keeps its name, which is what lets it retake
 * its own lease. The page then answers for its name for as long as it lives.
 *
 * @param {Object} [options]
 * @param {{postMessage: Function, addEventListener: Function}} [options.channel]
 *   defaults to a BroadcastChannel; null (no BroadcastChannel) skips the check
 * @param {number} [options.waitMs] how long an answer may take
 * @returns {Promise<string>}
 */
export async function uniqueHolderName({ prefix = "tab", channel, waitMs = 250, storage, local } = {}) {
  const store = storage !== undefined ? storage : (() => { try { return sessionStorage; } catch { return null; } })();
  const browserStore = local !== undefined ? local : (() => { try { return localStorage; } catch { return null; } })();
  const bus = channel !== undefined
    ? channel
    : (typeof BroadcastChannel === "function" ? new BroadcastChannel("rrd-lease-holders") : null);
  const fresh = () => {
    const minted = `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
    try { if (store) store.setItem(HOLDER_KEY, minted); } catch { /* ignore */ }
    return minted;
  };
  let name = (() => {
    try { const stored = store && store.getItem(HOLDER_KEY); if (stored) return stored; } catch { /* ignore */ }
    return null;
  })() || fresh();
  if (!bus) { rememberHolder(name, browserStore); return name; }

  const nonce = Math.random().toString(36).slice(2);
  const taken = await new Promise((resolve) => {
    const timer = setTimeout(() => { bus.removeEventListener("message", onAnswer); resolve(false); }, waitMs);
    function onAnswer(event) {
      const msg = event.data || {};
      if (msg.type === "taken" && msg.name === name && msg.nonce === nonce) {
        clearTimeout(timer);
        bus.removeEventListener("message", onAnswer);
        resolve(true);
      }
    }
    bus.addEventListener("message", onAnswer);
    bus.postMessage({ type: "claim", name, nonce });
  });
  if (taken) name = fresh();
  rememberHolder(name, browserStore);
  // From here on this page answers for its name.
  bus.addEventListener("message", (event) => {
    const msg = event.data || {};
    if (msg.type === "claim" && msg.name === name && msg.nonce !== nonce) {
      bus.postMessage({ type: "taken", name, nonce: msg.nonce });
    }
  });
  return name;
}

// --- a lease left by a tab that has gone ---------------------------------------

/**
 * The holder names this browser has used, kept in its localStorage.
 *
 * A tab that is closed, or crashes, cannot be counted on to release its
 * lease: the release is a commit -- seven requests on GitHub -- fired from
 * pagehide, and the browser ends the page before they land. The lease then
 * stayed held for up to TTL_MS, and the same project opened in another tab of
 * the same browser could not sync, with "is held by tab-x, not by tab-y" on
 * its first Sync. A holder this browser named, that no tab of this browser
 * answers for, is gone: its lease can be taken at once. A holder named
 * elsewhere -- another browser, another device -- is never assumed gone; its
 * lease is waited out or taken over by hand.
 */
const HOLDERS_KEY = "rrd.lease.holders";
const HOLDERS_KEPT = 50;

export function rememberHolder(name, local) {
  if (!local || !name) return;
  try {
    const list = JSON.parse(local.getItem(HOLDERS_KEY) || "[]").filter((n) => typeof n === "string" && n !== name);
    list.push(name);
    local.setItem(HOLDERS_KEY, JSON.stringify(list.slice(-HOLDERS_KEPT)));
  } catch { /* storage refused: such a tab is treated as another browser's */ }
}

export function isOwnHolder(name, local = (() => { try { return localStorage; } catch { return null; } })()) {
  if (!local || !name) return false;
  try { return JSON.parse(local.getItem(HOLDERS_KEY) || "[]").includes(name); } catch { return false; }
}

/**
 * Whether a tab of this browser answers to `name` now: the claim
 * uniqueHolderName() makes, which every live page answers for its own name.
 * A tab the browser has frozen does not answer either; it is woken into a
 * lease it has lost, and its keeper says so at the next renewal.
 */
export async function holderAlive(name, { channel, waitMs = 400 } = {}) {
  const own = channel === undefined;
  const bus = own ? (typeof BroadcastChannel === "function" ? new BroadcastChannel("rrd-lease-holders") : null) : channel;
  // Without a channel nothing can be asked, and nothing is assumed gone.
  if (!bus) return true;
  const nonce = Math.random().toString(36).slice(2);
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => { bus.removeEventListener("message", onAnswer); resolve(false); }, waitMs);
      function onAnswer(event) {
        const msg = event.data || {};
        if (msg.type === "taken" && msg.name === name && msg.nonce === nonce) {
          clearTimeout(timer);
          bus.removeEventListener("message", onAnswer);
          resolve(true);
        }
      }
      bus.addEventListener("message", onAnswer);
      bus.postMessage({ type: "claim", name, nonce });
    });
  } finally {
    if (own && bus.close) bus.close();
  }
}

/**
 * Take the lease, or take it over from a tab of this browser that has gone,
 * or say who holds it and until when.
 *
 * @param {Lease} lease
 * @param {Object} [options]
 * @param {(name: string) => boolean} [options.isOwn] a holder this browser named
 * @param {(name: string) => Promise<boolean>} [options.alive] whether it answers now
 * @returns {Promise<{held: true, tookOver?: string} | {held: false, holder: string, expiresAt: number}>}
 */
export async function claimLease(lease, { isOwn = isOwnHolder, alive = (name) => holderAlive(name) } = {}) {
  try {
    await lease.acquire();
    return { held: true };
  } catch (err) {
    if (!(err instanceof LeaseError) || !err.holder) throw err;
    if (isOwn(err.holder) && !(await alive(err.holder))) {
      try {
        await lease.acquire({ steal: true });
        return { held: true, tookOver: err.holder };
      } catch (raced) {
        // Another tab took it in between: it is that tab's now.
        if (!(raced instanceof LeaseError)) throw raced;
        const now = await lease.read().catch(() => null);
        return { held: false, holder: (now && now.holder) || raced.holder || err.holder, expiresAt: (now && now.expiresAt) || err.expiresAt };
      }
    }
    return { held: false, holder: err.holder, expiresAt: err.expiresAt };
  }
}
