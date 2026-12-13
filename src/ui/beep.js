// The machine's beeps, played by the page.
//
// The machine has no speaker the page could hear: v86's kernel has no PC
// speaker driver, so `beep` (a console ioctl, KIOCSOUND) changes nothing,
// and the page builds the emulator with v86's own speaker off anyway
// (app/tex.js: its destroy() closes the AudioContext a stopped machine then
// touched). So the Shell's beep (src/guest/beep.sh) tells the page each tone
// with the page's OSC, `beep <hz> <ms>`, and this plays it: a square wave,
// as a PC speaker's, one tone at a time -- a new one replaces the one
// sounding, `beep 0 0` silences it. Any program may send the OSC (see
// PAGE_OSC in screen.js), so what it can ask is bounded: an audible
// frequency, at most ten seconds, at a quiet level.

export const MAX_MS = 10000;
const MIN_HZ = 20, MAX_HZ = 20000;
const LEVEL = 0.06;
// Ramps at each end: a square wave switched on or off mid-cycle clicks.
const RAMP_S = 0.004;

/**
 * The tone a PAGE_OSC's words ask for, or null when they are not a beep.
 * `{ hz: 0, ms: 0 }` is silence (a beep cut short).
 * @param {string} words
 * @returns {{hz: number, ms: number} | null}
 */
export function beepOf(words) {
  const match = /^beep (\d{1,6}) (\d{1,7})$/.exec(String(words).trim());
  if (!match) return null;
  const hz = Number(match[1]), ms = Number(match[2]);
  if (hz === 0 || ms === 0) return { hz: 0, ms: 0 };
  return { hz: Math.min(MAX_HZ, Math.max(MIN_HZ, hz)), ms: Math.min(MAX_MS, ms) };
}

export class Speaker {
  /**
   * @param {Object} [options]
   * @param {() => AudioContext} [options.context] made on the first tone,
   *   which follows the keys that ran beep, so the browser lets it sound
   */
  constructor({ context = () => new (globalThis.AudioContext || globalThis.webkitAudioContext)() } = {}) {
    this.makeContext = context;
    this.context = null;
    this.sounding = null;
  }

  /** Play a tone from beepOf(); a later one replaces it. */
  play({ hz, ms }) {
    this.stop();
    if (!hz || !ms) return;
    let ctx;
    try {
      ctx = this.context ??= this.makeContext();
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
    } catch {
      return; // no audio here: a beep is not worth an error
    }
    const now = ctx.currentTime;
    const end = now + ms / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(LEVEL, now + Math.min(RAMP_S, ms / 2000));
    gain.gain.setValueAtTime(LEVEL, Math.max(now, end - RAMP_S));
    gain.gain.linearRampToValueAtTime(0, end);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(end);
    const sounding = { osc, gain };
    osc.onended = () => {
      gain.disconnect();
      if (this.sounding === sounding) this.sounding = null;
    };
    this.sounding = sounding;
  }

  /** Silence the tone sounding, if any. */
  stop() {
    const sounding = this.sounding;
    if (!sounding) return;
    this.sounding = null;
    try {
      const now = this.context.currentTime;
      sounding.gain.gain.cancelScheduledValues(now);
      sounding.gain.gain.setValueAtTime(sounding.gain.gain.value, now);
      sounding.gain.gain.linearRampToValueAtTime(0, now + RAMP_S);
      sounding.osc.stop(now + RAMP_S);
    } catch {
      // already stopped
    }
  }
}
