// When the page commits which lane.
//
// Every autosave used to be a full sync: the machine lane (dirty disk chunks
// and the manifest, a lease read, the chroot unmounted and remounted) and
// then the project lane -- on GitHub two commits of N+6 requests each, 15
// seconds after every pause in typing, and an "autosave" commit in the
// history each time. The document's own files are what an edit changes and
// what a reader of the branch wants current; the disk is the machine's
// state, which only matters when the machine is next booted.
//
// So the lanes go at different speeds. An edit commits the project lane on
// the short debounce. The machine lane is owed from then on and runs once
// the page has been idle for a while, when the tab is hidden (the moment a
// tab is likeliest to be closed), on Sync and Switch, and never more than
// once per idle stretch. Two guards keep the fast lane honest:
//
// - A project commit on a branch that does not exist yet would create it
//   without a manifest, and the machine could never establish on it (the
//   bug AGENTS.md records for branch 19's sibling). Until the machine lane
//   has committed once, the fast lane is a full sync.
// - The project lane does not read the lease itself (that is four requests
//   on GitHub). It goes only while the lease keeper vouches for the lease;
//   otherwise it is a full sync, whose machine lane asserts the lease.
//
// The planner decides; the page runs the syncs.

export const PROJECT_DELAY_MS = 15 * 1000;
export const MACHINE_IDLE_MS = 2 * 60 * 1000;

export class SyncPlanner {
  /**
   * @param {Object} options
   * @param {(kind: "project"|"full") => void} options.run start a sync
   * @param {() => boolean} options.branchExists the machine lane has committed
   * @param {() => boolean} options.leaseVouched the keeper confirms the lease
   */
  constructor({
    run, branchExists, leaseVouched,
    projectDelayMs = PROJECT_DELAY_MS, machineIdleMs = MACHINE_IDLE_MS,
    // Wrapped, not passed bare: called as this.setTimer(), a browser's
    // setTimeout throws "Illegal invocation" (see LeaseKeeper in lease.js).
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t)
  }) {
    Object.assign(this, { run, branchExists, leaseVouched, projectDelayMs, machineIdleMs, setTimer, clearTimer });
    this.projectTimer = null;
    this.machineTimer = null;
    this.machineOwed = false;
    // An install is running (hold()): the idle sync waits for it to end.
    this.held = false;
    // How many changes the planner has heard of: what a full sync had read
    // when it captured the disk (captured()), told back when it lands.
    this.changes = 0;
  }

  /** Something changed on the disk: a save, a compile, an upload, a restore. */
  changed() {
    this.changes++;
    this.machineOwed = true;
    this._clear("projectTimer");
    this.projectTimer = this.setTimer(() => {
      this.projectTimer = null;
      this.run(this._fastKind());
    }, this.projectDelayMs);
    this._armMachine();
  }

  /**
   * The machine's disk changed outside the project, where the page did not
   * make the change: a program in the terminal (pip, tlmgr, a file in the
   * home folder), seen as writes on the disk device. Only the machine lane
   * owes it, so no project commit is started for it; and a timer already
   * running is left alone, so a program that keeps writing does not hold the
   * sync off. Before this nothing marked such a change owed: the status bar
   * said synced, hiding the tab synced nothing, and closing it lost it.
   */
  machineChanged() {
    this.changes++;
    if (this.machineOwed) return;
    this.machineOwed = true;
    this._armMachine();
  }

  /** The user is working (typing, compiling): the idle sync waits. */
  activity() {
    if (this.machineOwed) this._armMachine();
  }

  /**
   * Something changed the disk that should be on the branch now, not after
   * the idle stretch: an install (the Shell's apk says one ended). It is tens
   * of megabytes, a minute or more of upload at the governor's rate, and
   * waiting two idle minutes before starting left it likely to be in the tab
   * alone when the tab was closed. The machine timer stays armed, so a sync
   * that does not start (no lease) or fails is tried again after the idle
   * stretch, as any owed sync is; the sync's synced() clears it.
   */
  now() {
    this.changes++;
    this.machineOwed = true;
    this._clear("projectTimer");
    this._armMachine();
    this.run("full");
  }

  /**
   * An install is running in the terminal (the Shell's apk says one
   * started): the idle sync waits until it ends. It was not activity -- the
   * Shell's output never was -- so two quiet minutes into `apk add python3`
   * (447 s, measured) the idle sync paused apk, uploaded the half of the
   * install it found, and the sync the install's end started uploaded the
   * chunks rewritten since again. Hiding the tab still syncs (a hidden tab
   * may be discarded), as Sync does; the end of the install, now(), runs
   * what is owed, and hold(false) puts the idle timer back for anything
   * else.
   */
  hold(on) {
    this.held = !!on;
    if (!this.held && this.machineOwed && this.machineTimer === null) this._armMachine();
  }

  /** The tab went out of sight: settle the machine now if it is owed. */
  hidden() {
    if (!this.machineOwed) return;
    this._clear("projectTimer");
    this._clear("machineTimer");
    this.run("full");
  }

  /**
   * A full sync has read the disk. The guest is let go there, before the
   * commits (the page's syncHeld()), so a compile or a save can change the
   * disk while they are out; the mark this returns tells synced() whether
   * one did.
   */
  captured() {
    return this.changes;
  }

  /**
   * A full sync landed (whoever started it): nothing is owed -- unless the
   * disk changed after the sync read it (`mark`, from captured()). That
   * change is the next sync's, and its timers stay as it armed them. Before
   * the guest was let go early nothing could change in between, and
   * clearing here unconditionally would now forget a compile that ran
   * during the upload.
   */
  synced(mark = this.changes) {
    if (mark !== this.changes) return;
    this.machineOwed = false;
    this._clear("projectTimer");
    this._clear("machineTimer");
  }

  /**
   * A sync this planner started did not land. Its work is still owed -- the
   * dirty set is kept -- so the idle timer is armed again, and the sync is
   * tried once more after the next idle stretch. Before this, a failed idle
   * sync waited for the user to type, compile or hide the tab.
   */
  failed() {
    if (this.machineOwed) this._armMachine();
  }

  /**
   * A project commit did not land, though the sync around it may have (the
   * page reports it rather than throwing, so the machine lane is never
   * undone by it). The dirty paths are kept, so the project lane is tried
   * again -- after the idle stretch, not the short debounce: against a host
   * that is down, the debounce would be a failing push every 15 s. Before
   * this, a full sync's synced() cleared every timer, and the branch's
   * project/ waited for the next edit. An edit meanwhile re-arms the short
   * debounce, as ever.
   */
  projectFailed() {
    this._clear("projectTimer");
    this.projectTimer = this.setTimer(() => {
      this.projectTimer = null;
      this.run(this._fastKind());
    }, this.machineIdleMs);
  }

  /** Stop every timer (a closing machine). */
  stop() {
    this._clear("projectTimer");
    this._clear("machineTimer");
  }

  _fastKind() {
    return this.branchExists() && this.leaseVouched() ? "project" : "full";
  }

  _armMachine() {
    this._clear("machineTimer");
    this.machineTimer = this.setTimer(() => {
      this.machineTimer = null;
      // Held: hold(false) arms the timer again.
      if (this.machineOwed && !this.held) this.run("full");
    }, this.machineIdleMs);
  }

  _clear(name) {
    if (this[name] !== null) this.clearTimer(this[name]);
    this[name] = null;
  }
}
