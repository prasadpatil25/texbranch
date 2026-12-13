// Holding the terminal's Shell still while a sync reads the disk.
//
// The Shell's programs write to the disk without the guest's lock, so a sync
// stops them (SIGSTOP to the Shell's session) from before it reads the
// project until the disk is captured, and lets them go after (the chroot's
// /proc and /dev back up first: the sync takes them down). It used to stop
// the whole session, the shell itself included, so a Shell at an idle prompt
// took no keys for as long as the sync read the disk: nothing typed was
// echoed until the capture ended.
//
// A shell at its prompt writes nothing; only a command does, and a command
// starts with the line's Enter. So the session is stopped only when
// something is running in it: a command the page sent and has not seen the
// empty prompt end, or a process past the loop that keeps a shell on the
// port and the shell itself (`holdCommand()`; a job left running with `&`).
// The count alone is not enough: a `while` loop of the shell's builtins
// around a `sleep` is, between sleeps, the shell alone, and was taken for
// idle and left running with /proc and /dev down (the smoke test's loop
// found them gone). Otherwise the page holds back what would start a
// command (`InputGate`): Enter, and Ctrl+D,
// which ends the shell at an empty line. Everything else reaches the shell
// and is echoed and edited as usual; what was held is sent once the mounts
// are back. Stopping only the programs and leaving the shell running would
// not do: an interactive ash waits for its foreground job with WUNTRACED,
// so it would see the job stop, report it "Stopped" and take the terminal
// back from it.
//
// A hold's end is a chain the console runs after the sync has let the guest
// go: the remount, the release in the same command (`prepare()`'s `after`),
// then the keys that waited. Nothing awaited it, and the console runs
// commands in the order they come: a sync started right behind one that had
// nothing to upload closed the gate and sent its stop before that chain
// ended, so the release landed after the new stop and the old chain opened
// the new hold's gate. `ShellHold.pause()` waits for the last resume first.

/** The exit status of `holdCommand()` that says nothing was running, so nothing was stopped. */
export const IDLE = 3;

/**
 * The guest command that stops the Shell's session when something runs in
 * it. Exit 0: stopped; IDLE: only the loop and the shell are there, left
 * running; anything else: no shell to hold (no session file, the session
 * gone). `force` stops it whatever runs: the page knows a command is
 * running, which may be the shell alone between its programs.
 * @param {string} sidFile where the loop wrote its session id
 * @param {{force?: boolean}} [options]
 */
export function holdCommand(sidFile, { force = false } = {}) {
  const busy = force ? "true" : `[ "$(pgrep -s "$s" | wc -l)" -gt 2 ]`;
  return `s=$(cat ${sidFile} 2>/dev/null) && [ -n "$s" ] && ` +
    `{ if ${busy}; then pkill -STOP -s "$s"; else (exit ${IDLE}); fi; }`;
}

/** The guest command that lets a stopped session go. */
export function releaseCommand(sidFile) {
  return `s=$(cat ${sidFile} 2>/dev/null) && [ -n "$s" ] && pkill -CONT -s "$s"`;
}

// The bytes that end a line for the shell (CR, LF) or end the shell (EOT).
const SUBMITS = new Set([0x0d, 0x0a, 0x04]);

/** Whether keys sent to the Shell would start a command (or end the shell). */
export function submits(bytes) {
  return bytes.some((b) => SUBMITS.has(b));
}

/**
 * The Shell's keys on their way to the port. Open, every byte goes through.
 * Closed, bytes go through up to the first that would start a command, and
 * from there on everything waits, in order, for `open()`.
 */
export class InputGate {
  /** @param {(bytes: Uint8Array) => void} send */
  constructor(send) {
    this.send = send;
    this.closed = false;
    this.held = [];
  }

  close() {
    this.closed = true;
  }

  /** @param {Uint8Array} bytes */
  write(bytes) {
    if (!this.closed) { this.send(bytes); return; }
    if (this.held.length) { this.held.push(bytes); return; }
    const at = bytes.findIndex((b) => SUBMITS.has(b));
    if (at < 0) { this.send(bytes); return; }
    if (at > 0) this.send(bytes.subarray(0, at));
    this.held.push(bytes.subarray(at));
  }

  /** Let everything through again, what waited first. */
  open() {
    this.closed = false;
    const held = this.held;
    this.held = [];
    for (const bytes of held) this.send(bytes);
  }

  /** Forget what waited (the shell it was typed for is gone). */
  drop() {
    this.closed = false;
    this.held = [];
  }
}

/**
 * One Shell's holds, a sync at a time: the gate, the guest's stop, and the
 * resume in the order the console must run them.
 */
export class ShellHold {
  /**
   * @param {Object} options
   * @param {(command: string) => Promise<{code: number}>} options.rc a console command and its exit status
   * @param {string} options.sidFile where the Shell's loop wrote its session id
   * @param {InputGate} options.gate the Shell's keys
   * @param {(holding: "stopped"|"keys"|null) => void} [options.onChange]
   */
  constructor({ rc, sidFile, gate, onChange = () => {} }) {
    this.rc = rc;
    this.sidFile = sidFile;
    this.gate = gate;
    this.onChange = onChange;
    /** "stopped" (the session), "keys" (only the gate), or null. */
    this.holding = null;
    this.paused = false;
    /** The last resume, settled once its keys go again. */
    this.resuming = Promise.resolve();
  }

  /**
   * Hold the Shell for a sync's read of the disk. True when held (stopped,
   * or idle with its Enter waiting); false when there was no shell to hold.
   * @param {{running?: () => boolean}} [options] whether the page knows a
   *   command runs, asked once the gate is closed and no Enter can follow
   */
  async pause({ running = () => false } = {}) {
    await this.resuming;
    this.gate.close();
    const force = running();
    const { code } = await this.rc(holdCommand(this.sidFile, { force })).catch(() => ({ code: -1 }));
    if (code !== 0 && code !== IDLE) {
      this.gate.open();
      return false;
    }
    this.paused = true;
    this._set(code === 0 ? "stopped" : "keys");
    return true;
  }

  /**
   * Let the Shell go: the remount when one is given, the stopped session's
   * release in its command, then the keys that waited. Called while the
   * caller still holds the guest, so the first command is sent before any
   * other caller's; a second call is the first's.
   * @param {{remount?: ((after: string) => Promise<unknown>) | null}} [options]
   *   puts the chroot's mounts back, running `after` in the same command
   * @returns {Promise<void>} settled once the keys go again
   */
  resume({ remount = null } = {}) {
    if (!this.paused) return this.resuming;
    this.paused = false;
    const release = this.holding === "stopped" ? releaseCommand(this.sidFile) : "";
    let work;
    try {
      work = remount ? remount(release) : release ? this.rc(release) : Promise.resolve();
    } catch (err) {
      work = Promise.reject(err);
    }
    // A remount that failed may not have reached its release: sent again, a
    // session already going is not changed by it.
    if (remount && release) work = Promise.resolve(work).catch(() => this.rc(release));
    this.resuming = Promise.resolve(work).catch(() => {}).then(() => {
      this._set(null);
      this.gate.open();
    });
    return this.resuming;
  }

  /** A new machine's Shell: nothing held, nothing waiting. */
  reset() {
    this.gate.drop();
    this.paused = false;
    this._set(null);
  }

  _set(holding) {
    this.holding = holding;
    this.onChange(holding);
  }
}
