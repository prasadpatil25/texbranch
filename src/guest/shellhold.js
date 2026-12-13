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
