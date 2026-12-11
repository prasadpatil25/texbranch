// What a keypress sends to a terminal.
//
// A terminal is not a form field. It does not collect a line and submit it: it
// sends the bytes a key produces, the moment the key is pressed, and displays
// whatever comes back. Everything that looks like editing happens on the far
// side.
//
// That division is worth stating because it decides what this file must not do.
//
// The kernel's line discipline sits between the terminal and the program. In
// canonical mode it buffers input by line, implements backspace, word-erase and
// line-kill itself, and hands the program a whole line only when Enter arrives.
// It also echoes: the characters appearing as you type are sent back by the tty,
// not drawn by the terminal. A terminal that echoed locally as well would show
// every character twice, and would show them even when the far side had switched
// echo off to read a password.
//
// Programs that need every keystroke, a shell with line editing or a full-screen
// editor, put the tty in raw mode: no buffering, no echo, no interpretation. The
// terminal cannot tell which mode is in force and does not need to. It sends the
// same bytes either way.
//
// Multiline needs no support here at all. A shell reading `for i in 1 2 3; do`
// sees an incomplete command, prints its secondary prompt, and keeps reading.
// An unclosed quote or a trailing backslash does the same. All of that is the
// shell's parser; the terminal only carries bytes.

const ESC = 0x1b;

/** Keys whose byte sequence is fixed. */
const SIMPLE = {
  // Terminals send carriage return for Enter, not line feed. The tty's ICRNL
  // flag turns it into a newline for the program, which is why a raw-mode
  // program still sees Enter correctly.
  Enter: [0x0d],
  Tab: [0x09],
  Escape: [ESC],
  // Backspace sends DEL on essentially every modern terminal; the tty's erase
  // character is set to match. Sending 0x08 instead reaches programs that treat
  // it as "move left" and does not erase.
  Backspace: [0x7f]
};

/** Keys that send an escape sequence. */
const CSI = {
  ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D",
  Home: "H", End: "F"
};

/** Keys that send a numbered escape sequence. */
const TILDE = {
  Insert: "2", Delete: "3", PageUp: "5", PageDown: "6"
};

const FUNCTION = {
  // F1 to F4 are the older two-character form; F5 upward are numbered.
  F1: [ESC, 0x4f, 0x50], F2: [ESC, 0x4f, 0x51],
  F3: [ESC, 0x4f, 0x52], F4: [ESC, 0x4f, 0x53],
  F5: null, F6: null, F7: null, F8: null,
  F9: null, F10: null, F11: null, F12: null
};
const FUNCTION_NUMBERS = { F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 };

/**
 * The bytes a key event sends, or null when the terminal should ignore it.
 *
 * Returning null rather than an empty array matters: the caller uses it to
 * decide whether to prevent the browser's own handling. A key we do not send
 * should keep working as a browser shortcut.
 *
 * Modifiers on a key that sends a sequence ride inside it, xterm's way:
 * ESC [ 1 ; m x for the arrows, Home and End, ESC [ n ; m ~ for the numbered
 * keys, where m is 1 + Shift + 2 Alt + 4 Ctrl. Ctrl+Left is ESC [ 1 ; 5 D,
 * which the machine's line editor (busybox, libbb/read_key.c) reads as a
 * word to the left, as vim and nano do; Ctrl with any key but a letter sent
 * nothing, and Alt+arrow sent an escape before the plain sequence, which
 * busybox does not read. A sequence busybox does not know it drops whole
 * (read_key()'s "pretend there was no key pressed"), so a modified key no
 * program asked for types nothing at the prompt.
 *
 * Two keys depend on where they land, since no sequence of their own is
 * read at a shell prompt: Ctrl+Backspace and Ctrl+Delete are the line
 * editor's word deletions there (ESC DEL and ESC d, Alt+Backspace and Alt+D
 * in busybox and readline alike), and xterm's ^H and ESC [ 3 ; 5 ~ on the
 * second screen, where a full-screen program reads keys its own way (ESC
 * there would leave vim's insert mode). Ctrl+W, the word erase they stand
 * in for, never arrives: the browser keeps it, as it keeps Ctrl+T and Ctrl+N.
 *
 * @param {Object} event a KeyboardEvent, or anything with the same fields
 * @param {Object} [mode] what the far side asked of the keys
 * @param {boolean} [mode.appCursor] application cursor keys (DECCKM): the
 *   arrows, Home and End as ESC O x, not ESC [ x. A full-screen program (vi,
 *   less) turns it on and reads the other form as Escape and a letter.
 * @param {boolean} [mode.fullScreen] the second screen is shown: a
 *   full-screen program has the keys, not the shell's line editor
 * @param {boolean} [mode.macOption] the keyboard is a Mac's, whose Option
 *   key types characters (macOptionTypes())
 * @returns {number[]|null}
 */
export function keyToBytes(event, { appCursor = false, fullScreen = false, macOption = false } = {}) {
  const { key, ctrlKey, altKey, metaKey, shiftKey } = event;
  // Not every keydown names a key: Chrome sends some with none at all (its
  // autofill, an input method), and reading one as text threw "key is not
  // iterable" from the terminal's handler.
  if (typeof key !== "string" || !key) return null;

  // Leave the browser's own shortcuts alone. Copy and paste in particular must
  // not be swallowed: a terminal that eats ctrl-c has no way to copy text, which
  // is why real ones bind copy to ctrl-shift-c.
  if (metaKey) return null;

  // AltGr, which types @ { [ ] } \ on many European keyboards, reaches the
  // page as Ctrl+Alt on Windows; the key is the character it typed, and read
  // as Ctrl+Alt+@ it sent ESC NUL.
  const single = [...key].length === 1;
  if (single && typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) return utf8(key);

  const mod = 1 + (shiftKey ? 1 : 0) + (altKey ? 2 : 0) + (ctrlKey ? 4 : 0);
  const word = ctrlKey && !altKey && !shiftKey;
  if (key === "Backspace") {
    if (word) return fullScreen ? [0x08] : [ESC, 0x7f];
    return altKey ? [ESC, 0x7f] : [0x7f];
  }
  if (key === "Delete" && word && !fullScreen) return [ESC, 0x64];
  if (CSI[key]) {
    const final = CSI[key].charCodeAt(0);
    if (mod === 1) return [ESC, appCursor ? 0x4f : 0x5b, final];
    return [ESC, 0x5b, 0x31, 0x3b, ...ascii(mod), final];
  }
  if (TILDE[key]) return [ESC, 0x5b, TILDE[key].charCodeAt(0), ...(mod > 1 ? [0x3b, ...ascii(mod)] : []), 0x7e];
  if (key in FUNCTION) {
    if (FUNCTION[key]) return mod === 1 ? [...FUNCTION[key]] : [ESC, 0x5b, 0x31, 0x3b, ...ascii(mod), FUNCTION[key][2]];
    return [ESC, 0x5b, ...ascii(FUNCTION_NUMBERS[key]), ...(mod > 1 ? [0x3b, ...ascii(mod)] : []), 0x7e];
  }

  if (ctrlKey) {
    const code = single ? control(key) : null;
    if (code === null) return null;
    return altKey ? [ESC, code] : [code];
  }

  // A Mac's Option is how its keyboards type characters: # on a British one,
  // @ [ ] { } | and the backslash on a German one. The browser reports those as Alt and the
  // character, and sent as meta (ESC and the character) they worked at
  // busybox's prompt, which drops a lone escape, and nowhere else: nano took
  // Option+3 for M-# (line numbers), vim left insert mode, Python's readline
  // ran a command. So on a Mac Option types what it composed, as Terminal
  // does unless told otherwise; Option with a key it leaves as it is (a
  // layout with nothing there) is still meta, and Option+arrows still move
  // by words, above.
  if (altKey && macOption && single && composed(key, event.code)) return utf8(key);

  if (altKey) {
    // Alt sends the key prefixed by escape, which is how meta has always been
    // carried over a byte stream.
    const inner = keyToBytes({ key, shiftKey }, { appCursor, fullScreen });
    return inner ? [ESC, ...inner] : null;
  }

  // Shift+Tab is back-tab, which completion menus and forms step back with.
  if (key === "Tab" && shiftKey) return [ESC, 0x5b, 0x5a];
  if (SIMPLE[key]) return [...SIMPLE[key]];

  // A single printable character, which for anything outside ASCII is several
  // bytes. Keys like "Shift" and "CapsLock" arrive with multi-character names
  // and are not text.
  if (single) return utf8(key);

  return null;
}

/**
 * The control character Ctrl and a key send, or null for none. A control
 * character is the key with its top three bits cleared, which is what makes
 * ctrl-c 0x03 and ctrl-d 0x04, over @, the letters and [ \ ] ^ _. Ctrl-space
 * is NUL as Ctrl-@ is, Ctrl-/ the 0x1f of Ctrl-_ (undo, where a program has
 * it), and Ctrl-? DEL. Ctrl with a digit, - or = is the browser's (its tabs
 * and its zoom), and is left to it.
 */
function control(key) {
  if (key === " ") return 0x00;
  if (key === "/") return 0x1f;
  if (key === "?") return 0x7f;
  const code = key.toUpperCase().charCodeAt(0);
  return code >= 0x40 && code <= 0x5f ? code & 0x1f : null;
}

const utf8 = (text) => [...new TextEncoder().encode(text)];

/**
 * Whether Option made the character: the key is not the letter or digit
 * its physical key types (KeyL with "@", Digit3 with "#"). A key with no
 * letter or digit on it (Minus, BracketLeft) cannot be told apart, and
 * Option on one is taken for a character, as the Mac's own Terminal takes it.
 */
function composed(key, code) {
  const match = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code || "");
  if (!match) return true;
  return key.toLowerCase() !== (match[1] || match[2]).toLowerCase();
}

/**
 * Whether this browser's keyboard is a Mac's, whose Option composes
 * characters. Read from the platform the browser reports: a Mac's keyboard
 * cannot be told from its events alone.
 */
export function macOptionTypes(nav = globalThis.navigator) {
  if (!nav) return false;
  const platform = (nav.userAgentData && nav.userAgentData.platform) || nav.platform || "";
  return /^mac/i.test(platform);
}
const ascii = (n) => [...String(n)].map((c) => c.charCodeAt(0));

/**
 * Bytes for pasted or typed text.
 *
 * Newlines become carriage returns, because that is what pressing Enter sends
 * and a paste should be indistinguishable from typing. Pasting a multi-line
 * script therefore runs each line, exactly as it would if typed, and a shell
 * reading an unfinished construct keeps reading with its secondary prompt.
 */
export function textToBytes(text) {
  return [...new TextEncoder().encode(text.replace(/\r\n|\n/g, "\r"))];
}

/**
 * Whether a paste needs confirming.
 *
 * Pasted text is executed as it arrives, so a paste carrying a newline runs
 * whatever preceded it without the user pressing anything. That is a well known
 * way to get someone to run a command they did not read, and terminals that care
 * about it warn before a multi-line paste rather than after.
 */
export function pasteNeedsConfirming(text) {
  return /\r|\n/.test(text.trim());
}
