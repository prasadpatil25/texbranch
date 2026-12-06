// Sending a command to the guest and knowing when it is done.
//
// Knowing when a command has finished is the whole difficulty. The serial
// console gives no framing: it echoes what was sent, then whatever the command
// printed, then a prompt, all as one byte stream.
//
// Watching for a prompt character is the obvious approach and it is wrong. While
// the echo is still arriving the tail ends with whatever character has landed
// last, and for one byte that can be a character a prompt ends with. A command
// ending in `; echo rc=$?` ends with `$` at that instant, so a poll landing
// there reads a half-echoed command as a finished one and returns no output at
// all. That is not theoretical; it is what broke a real sync.
//
// So a caller that appends its own marker waits for the marker, which cannot
// appear in what it sent. Only a caller with no marker falls back to the prompt,
// with the two guards in atPrompt.

import { atPrompt } from "./fs.js";

/**
 * The longest line the guest's console will carry.
 *
 * Measured, not guessed: spikes/tex/probe-line.mjs walked a command up in
 * size and the guest counted what arrived. A line whose total stays under
 * ~923 bytes comes through whole; at 1023 the tail is dropped (the shell then
 * dies on a half-parsed redirect); beyond that the newline itself is lost and
 * the shell sits waiting on a continuation prompt forever. Pacing does not
 * help -- a 512-byte chunked send wedges at the same cumulative size -- so
 * this is capacity, not rate, and no caller can work around it by sending
 * more carefully.
 *
 * A command that would cross the line has to fail here, where a sync can name
 * it, rather than hang an hour later with a prompt that never returns. Work
 * that genuinely needs more text belongs in a script passed through the share
 * and run by name, not typed at the console.
 */
export const MAX_LINE_BYTES = 900;

/**
 * Build a `run(command, options) => Promise<string>` for a guest.
 *
 * @param {Object} options
 * @param {(text: string) => void} options.send write to the guest's console
 * @param {() => string} options.tail read recent escape-free output
 * @param {() => void} [options.reset] forget output from before this command
 * @param {RegExp} [options.prompt]
 * @param {number} [options.pollMs]
 * @param {(wake: () => void) => () => void} [options.onOutput] subscribe to
 *   console output, returning an unsubscribe. With it a command is noticed
 *   the moment its marker arrives, and the poll is only the fallback for
 *   deadlines and cancellation. Measured on the TeX image: a `true` round
 *   trip cost 126 ms polled at 120 ms, nearly all of it the sleep, and boot
 *   and a compile each make dozens of round trips.
 * @param {() => unknown} [options.guest] the machine a command goes to (the
 *   page's emulator). A command whose machine is no longer the one this
 *   names fails at once: the page stops a machine and may start another, and
 *   a command the stopped one never answered polled for its whole timeout
 *   (five minutes), holding serialize()'s queue, so the next machine's boot
 *   waited behind it at its first command.
 */
export function makeRunner({ send, tail, reset, prompt, pollMs = 120, onOutput = null, guest = null }) {
  if (typeof send !== "function") throw new Error("send is required");
  if (typeof tail !== "function") throw new Error("tail is required");

  // The waiter currently sleeping, woken early by output. Output arriving
  // between checks coalesces: one wake per turn of the event loop, not per
  // byte, because the waiter is gone once it has been woken.
  let waiter = null;
  if (onOutput) onOutput(() => { const wake = waiter; waiter = null; wake?.(); });
  const pause = () => new Promise((resolve) => {
    const timer = setTimeout(done, pollMs);
    function done() { clearTimeout(timer); waiter = null; resolve(); }
    waiter = done;
  });

  return async function run(command, options = {}) {
    const { timeoutMs = 300000, until = null } =
      typeof options === "number" ? { timeoutMs: options } : options;

    const wire = toWire(command + "\n");
    if (wire.length - 1 > MAX_LINE_BYTES) {
      throw new Error(
        `this command is ${wire.length - 1} bytes, and the guest's console drops ` +
        `the end of a line past ${MAX_LINE_BYTES}. A line this long would wedge ` +
        `the shell silently. Put the work in a script, pass it through the ` +
        `share, and run that instead.`
      );
    }

    const cancel = typeof options === "object" && options ? options.cancel : null;
    if (cancel && cancel.requested) throw new CancelledError(command);

    if (reset) reset();
    const target = guest ? guest() : null;
    send(wire);

    const deadline = Date.now() + timeoutMs;
    let interruptedAt = 0;
    for (;;) {
      if (guest && guest() !== target) throw new Error(`the machine stopped before it answered: ${command}`);
      if (until ? until(tail()) : atPrompt(tail(), prompt ? { prompt } : undefined)) {
        if (interruptedAt) throw new CancelledError(command);
        break;
      }
      if (cancel && cancel.requested && !interruptedAt) {
        // The guest's own interrupt, as the terminal sends it. The shell
        // abandons the line, so the command's marker may never come; a prompt
        // is the other way it is over. Then the call fails as cancelled, and
        // the console is free for whoever is next.
        send("\x03");
        interruptedAt = Date.now();
      }
      if (interruptedAt && atPrompt(tail(), prompt ? { prompt } : undefined)) {
        throw new CancelledError(command);
      }
      if (interruptedAt && Date.now() - interruptedAt > INTERRUPT_GRACE_MS) {
        throw new Error(`the guest did not return to a prompt after an interrupt: ${command}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`the guest did not finish within ${timeoutMs}ms: ${command}`);
      }
      await pause();
    }
    return tail();
  };
}

/**
 * A command as the bytes the guest must receive: UTF-8, one character per
 * byte, which is what v86's serial0_send() writes (each code unit as one
 * byte). Sent as it was, a name like "résumé.tex" reached the guest as
 * Latin-1 -- é as the single byte e9 -- and anything past U+00FF not at all,
 * while every name the guest wrote back through the share, and every name a
 * tar in the share carried, was UTF-8: the file tree showed "r�sum�.tex",
 * opening it failed, and one file could exist under two names. The terminal
 * already decodes what comes back as UTF-8, so the echo of such a command
 * reads as it was sent. ASCII is unchanged.
 */
export function toWire(text) {
  let wire = "";
  for (const byte of new TextEncoder().encode(text)) wire += String.fromCharCode(byte);
  return wire;
}

/** How long a shell may take to come back after Ctrl+C. */
const INTERRUPT_GRACE_MS = 15000;

/** A command that was stopped on request, not one that failed. */
export class CancelledError extends Error {
  constructor(command) {
    super("stopped");
    this.name = "CancelledError";
    this.cancelled = true;
    this.command = command;
  }
}

/**
 * A runner whose commands a token can stop: the one in flight is interrupted
 * with Ctrl+C, and every later one is refused before it is sent. Handed to an
 * operation (a compile) in place of the shared runner, so a Stop reaches that
 * operation's commands and nobody else's -- and not the work it delegates
 * through the shared runner on purpose (an apk install interrupted halfway
 * leaves a broken package database, so installs run to the end).
 *
 * The helpers build their own options ({timeoutMs, until}, or a bare
 * timeout); the token rides along with whatever they pass.
 *
 * @param {Function} run a runner from makeRunner, or serialize() of one
 * @param {{requested: boolean}} token
 */
export function cancellable(run, token) {
  return (command, options) => {
    if (token.requested) return Promise.reject(new CancelledError(command));
    const base = typeof options === "number" ? { timeoutMs: options } : (options || {});
    return run(command, { ...base, cancel: token });
  };
}

/**
 * Put one guest command on the wire at a time.
 *
 * Every caller waits for its own completion, but completion is read from a
 * shared console tail, so two callers with commands in flight at once can each
 * match the other's completion. The shell would still run both commands -- the
 * tty buffers what is typed while something else runs -- but the waiter that
 * matched early reads the other command's output, and for a read that is empty
 * bytes where a file was expected. This is not hypothetical: a debounced save
 * races a compile that is reading the same console.
 *
 * Chaining the calls removes the overlap: a command starts only once the
 * previous call's waiter has returned. A failure is not the next caller's
 * failure, so the chain swallows it and the original promise still rejects
 * for whoever made the call.
 */
export function serialize(run) {
  let chain = Promise.resolve();
  return function queued(command, options) {
    const result = chain.then(() => run(command, options));
    chain = result.catch(() => {});
    return result;
  };
}

/**
 * Hold the guest for a whole operation, not one command.
 *
 * serialize() orders commands, but a compile, a sync and a terminal command
 * are each many commands, and their commands can interleave: the debounced
 * autosave fires 15 s after an edit, inside a ~28 s compile, and the sync's
 * unmount of /proc and /dev can land between two passes -- the next pass then
 * runs a chroot with no /dev, its `> /dev/null` makes an ordinary file on the
 * disk, and the sync commits a disk the compile is still writing. A lock
 * taken around each operation makes them take turns. It does not nest: a
 * holder that calls something which takes it again waits on itself forever,
 * so locked operations call the unlocked inner functions.
 *
 * @returns {{acquire: () => Promise<() => void>, run: <T>(fn: () => Promise<T>) => Promise<T>, readonly busy: boolean}}
 */
export function exclusive() {
  let chain = Promise.resolve();
  let pending = 0;
  return {
    /** Wait for the turn; the function it resolves to ends it (once). */
    acquire() {
      pending++;
      let release;
      const turn = new Promise((resolve) => { release = resolve; });
      const previous = chain;
      chain = turn;
      return previous.then(() => {
        let done = false;
        return () => {
          if (done) return;
          done = true;
          pending--;
          release();
        };
      });
    },
    async run(fn) {
      const release = await this.acquire();
      try { return await fn(); } finally { release(); }
    },
    /** Whether anyone holds the lock or is waiting for it. */
    get busy() { return pending > 0; }
  };
}
