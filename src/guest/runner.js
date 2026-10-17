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
 */
export function makeRunner({ send, tail, reset, prompt, pollMs = 120 }) {
  if (typeof send !== "function") throw new Error("send is required");
  if (typeof tail !== "function") throw new Error("tail is required");

  return async function run(command, options = {}) {
    const { timeoutMs = 300000, until = null } =
      typeof options === "number" ? { timeoutMs: options } : options;

    if (command.length > MAX_LINE_BYTES) {
      throw new Error(
        `this command is ${command.length} bytes, and the guest's console drops ` +
        `the end of a line past ${MAX_LINE_BYTES}. A line this long would wedge ` +
        `the shell silently. Put the work in a script, pass it through the ` +
        `share, and run that instead.`
      );
    }

    if (reset) reset();
    send(command + "\n");

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (until ? until(tail()) : atPrompt(tail(), prompt ? { prompt } : undefined)) break;
      if (Date.now() > deadline) {
        throw new Error(`the guest did not finish within ${timeoutMs}ms: ${command}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return tail();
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
