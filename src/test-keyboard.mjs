// Tests for what a keypress sends to a terminal.
//
// The values here are not arbitrary: they are what a real terminal emits, and a
// guest shell will not behave correctly if they are close but wrong. Backspace
// sending 0x08 instead of 0x7f moves the cursor without erasing; Enter sending
// a line feed instead of a carriage return misbehaves under raw mode.
//
// Run with: node src/test-keyboard.mjs

import { keyToBytes, textToBytes, pasteNeedsConfirming, macOptionTypes } from "./ui/keyboard.js";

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

const key = (k, mods = {}) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false, ...mods });

// ------------------------------------------------------------------ printable

console.log("\nordinary typing");
{
  eq("a letter is its own byte", keyToBytes(key("a")), [0x61]);
  eq("so is a digit", keyToBytes(key("7")), [0x37]);
  eq("and a space", keyToBytes(key(" ")), [0x20]);
  eq("a character outside ASCII is several bytes",
     keyToBytes(key("é")), [0xc3, 0xa9]);
  eq("an emoji is four", keyToBytes(key("😀")), [0xf0, 0x9f, 0x98, 0x80]);
}
{
  // Modifier keys arrive as key events too and are not text.
  for (const name of ["Shift", "Control", "Alt", "CapsLock", "Meta"]) {
    check(`${name} sends nothing`, keyToBytes(key(name)) === null);
  }
}

// -------------------------------------------------------------------- editing

console.log("\nthe keys the line discipline acts on");
{
  // Terminals send carriage return; the tty turns it into a newline for the
  // program. Sending a line feed instead misbehaves the moment a program takes
  // the tty out of canonical mode.
  eq("Enter sends a carriage return, not a line feed", keyToBytes(key("Enter")), [0x0d]);
  // DEL, not backspace: the tty's erase character is set to match, and 0x08
  // reaches programs that read it as "move left" without erasing.
  eq("Backspace sends DEL", keyToBytes(key("Backspace")), [0x7f]);
  eq("Tab is a tab", keyToBytes(key("Tab")), [0x09]);
  eq("Escape is escape", keyToBytes(key("Escape")), [0x1b]);
}

// ------------------------------------------------------------------- control

console.log("\ncontrol keys");
{
  // A control character is the letter with its top bits cleared, which is what
  // makes these the numbers they are.
  eq("ctrl-c is 0x03, the interrupt", keyToBytes(key("c", { ctrlKey: true })), [0x03]);
  eq("ctrl-d is 0x04, end of file", keyToBytes(key("d", { ctrlKey: true })), [0x04]);
  eq("ctrl-z is 0x1a, suspend", keyToBytes(key("z", { ctrlKey: true })), [0x1a]);
  eq("ctrl-u is 0x15, kill line", keyToBytes(key("u", { ctrlKey: true })), [0x15]);
  eq("ctrl-w is 0x17, erase word", keyToBytes(key("w", { ctrlKey: true })), [0x17]);
  eq("ctrl-l is 0x0c, clear", keyToBytes(key("l", { ctrlKey: true })), [0x0c]);
  eq("case does not matter", keyToBytes(key("C", { ctrlKey: true })), [0x03]);
  eq("ctrl-space sends NUL", keyToBytes(key(" ", { ctrlKey: true })), [0x00]);
  eq("ctrl-bracket sends escape", keyToBytes(key("[", { ctrlKey: true })), [0x1b]);
  check("ctrl with a digit is the browser's (its tabs), and sends nothing",
        keyToBytes(key("1", { ctrlKey: true })) === null);
  check("so is ctrl with - or = (its zoom)",
        keyToBytes(key("-", { ctrlKey: true })) === null && keyToBytes(key("=", { ctrlKey: true })) === null);
}
{
  // The browser's own shortcuts have to keep working. A terminal that swallowed
  // the platform modifier would take copy and paste with it.
  for (const k of ["c", "v", "a", "r"]) {
    check(`the platform modifier leaves ${k} to the browser`,
          keyToBytes(key(k, { metaKey: true })) === null);
  }
}

// ------------------------------------------------------------------ sequences

console.log("\nkeys that send escape sequences");
{
  eq("up arrow", keyToBytes(key("ArrowUp")), [0x1b, 0x5b, 0x41]);
  eq("down arrow", keyToBytes(key("ArrowDown")), [0x1b, 0x5b, 0x42]);
  eq("right arrow", keyToBytes(key("ArrowRight")), [0x1b, 0x5b, 0x43]);
  eq("left arrow", keyToBytes(key("ArrowLeft")), [0x1b, 0x5b, 0x44]);
  eq("home", keyToBytes(key("Home")), [0x1b, 0x5b, 0x48]);
  eq("end", keyToBytes(key("End")), [0x1b, 0x5b, 0x46]);
  eq("delete", keyToBytes(key("Delete")), [0x1b, 0x5b, 0x33, 0x7e]);
  eq("page up", keyToBytes(key("PageUp")), [0x1b, 0x5b, 0x35, 0x7e]);
}
{
  eq("F1 uses the older form", keyToBytes(key("F1")), [0x1b, 0x4f, 0x50]);
  eq("F5 is numbered", keyToBytes(key("F5")), [0x1b, 0x5b, 0x31, 0x35, 0x7e]);
  eq("F12 is numbered too", keyToBytes(key("F12")), [0x1b, 0x5b, 0x32, 0x34, 0x7e]);
}
{
  // Meta has always been carried as an escape prefix over a byte stream.
  eq("alt prefixes with escape", keyToBytes(key("b", { altKey: true })), [0x1b, 0x62]);
  eq("alt with an arrow carries the modifier inside the sequence, as xterm does",
     keyToBytes(key("ArrowLeft", { altKey: true })), [...Buffer.from("\x1b[1;3D")]);
  check("alt with a key that sends nothing sends nothing",
        keyToBytes(key("Shift", { altKey: true })) === null);
}

// ---------------------------------------------------------------------- paste

console.log("\npasting");
{
  eq("plain text is its bytes", textToBytes("ls -l"), [...Buffer.from("ls -l")]);
  // A paste should be indistinguishable from typing, and typing Enter sends CR.
  eq("a newline becomes a carriage return", textToBytes("a\nb"), [0x61, 0x0d, 0x62]);
  eq("so does a Windows line ending", textToBytes("a\r\nb"), [0x61, 0x0d, 0x62]);
  eq("a trailing newline runs the line", textToBytes("ls\n"), [0x6c, 0x73, 0x0d]);
}
{
  // A multi-line paste executes without the user pressing anything, which is a
  // well known way to get someone to run a line they did not read.
  check("a multi-line paste is worth confirming", pasteNeedsConfirming("ls\nrm -rf /"));
  check("so is one with a trailing newline mid-text", pasteNeedsConfirming("a\nb"));
  check("a single line is not", !pasteNeedsConfirming("ls -l"));
  check("nor is one with only a trailing newline",
        !pasteNeedsConfirming("ls -l\n"), "trailing newline alone is what Enter does anyway");
}

// ------------------------------------------------------- what multiline needs

console.log("\nmultiline needs nothing from the terminal");
{
  // The shell decides a command is incomplete and keeps reading. Every line of
  // this is the same Enter that ends a complete command; nothing about the
  // terminal changes between them.
  const typed = ["for i in 1 2 3; do", "  echo $i", "done"];
  const bytes = typed.flatMap((line) => [
    ...textToBytes(line), ...keyToBytes(key("Enter"))
  ]);
  const carriageReturns = bytes.filter((b) => b === 0x0d).length;
  eq("three lines send three carriage returns and nothing else special",
     carriageReturns, 3);
  check("and no escape sequence appears anywhere in them",
        !bytes.includes(0x1b), "the terminal is not interpreting the construct");
}

console.log("\nwhat a full-screen program asks of the keys");
{
  // vi and less turn on application cursor keys (ESC [ ? 1 h); the arrows
  // then travel as ESC O x, which is what they read as an arrow.
  eq("an arrow is ESC [ A by default", keyToBytes(key("ArrowUp")), [0x1b, 0x5b, 0x41]);
  eq("and ESC O A in application mode", keyToBytes(key("ArrowUp"), { appCursor: true }), [0x1b, 0x4f, 0x41]);
  eq("Home too", keyToBytes(key("Home"), { appCursor: true }), [0x1b, 0x4f, 0x48]);
  eq("not the numbered keys", keyToBytes(key("PageDown"), { appCursor: true }), [0x1b, 0x5b, 0x36, 0x7e]);
  eq("a modified arrow is the CSI form in either mode", keyToBytes(key("ArrowLeft", { altKey: true }), { appCursor: true }), [...Buffer.from("\x1b[1;3D")]);
  eq("Shift+Tab is back-tab", keyToBytes(key("Tab", { shiftKey: true })), [0x1b, 0x5b, 0x5a]);
}

// --- modifiers on keys that send sequences ------------------------------------
// Ctrl+Backspace and Ctrl+arrows sent nothing: Ctrl with any key but a letter
// was dropped. The machine's line editor is busybox's, whose key table
// (libbb/read_key.c) reads ESC [ 1 ; 5 C as Ctrl+Right, ESC [ 1 ; 3 C as
// Alt+Right, ESC DEL as Alt+Backspace and ESC d as Alt+D.
console.log("\nmodifiers, as xterm sends them");
{
  const bytes = (text) => [...Buffer.from(text)];
  eq("Ctrl+Left is ESC [ 1 ; 5 D, a word left in busybox, vim and nano",
     keyToBytes(key("ArrowLeft", { ctrlKey: true })), bytes("\x1b[1;5D"));
  eq("Ctrl+Right a word right", keyToBytes(key("ArrowRight", { ctrlKey: true })), bytes("\x1b[1;5C"));
  eq("in application mode too: a modified key is always the CSI form",
     keyToBytes(key("ArrowRight", { ctrlKey: true }), { appCursor: true }), bytes("\x1b[1;5C"));
  eq("Shift+Up is ESC [ 1 ; 2 A", keyToBytes(key("ArrowUp", { shiftKey: true })), bytes("\x1b[1;2A"));
  eq("Ctrl+Shift+Left adds both", keyToBytes(key("ArrowLeft", { ctrlKey: true, shiftKey: true })), bytes("\x1b[1;6D"));
  eq("Ctrl+Home is ESC [ 1 ; 5 H", keyToBytes(key("Home", { ctrlKey: true })), bytes("\x1b[1;5H"));
  eq("Shift+End is ESC [ 1 ; 2 F", keyToBytes(key("End", { shiftKey: true })), bytes("\x1b[1;2F"));
  eq("a numbered key carries it before its ~: Shift+PageDown", keyToBytes(key("PageDown", { shiftKey: true })), bytes("\x1b[6;2~"));
  eq("Alt+Insert", keyToBytes(key("Insert", { altKey: true })), bytes("\x1b[2;3~"));
  eq("Ctrl+F5 is ESC [ 15 ; 5 ~", keyToBytes(key("F5", { ctrlKey: true })), bytes("\x1b[15;5~"));
  eq("Shift+F1 is ESC [ 1 ; 2 P", keyToBytes(key("F1", { shiftKey: true })), bytes("\x1b[1;2P"));
}
{
  const bytes = (text) => [...Buffer.from(text)];
  // At the prompt there is no sequence of their own to read, so they are the
  // line editor's word deletions; a full-screen program gets xterm's.
  eq("Ctrl+Backspace at the prompt deletes the word before (ESC DEL, Alt+Backspace)",
     keyToBytes(key("Backspace", { ctrlKey: true })), [0x1b, 0x7f]);
  eq("Ctrl+Delete at the prompt deletes the word after (ESC d, Alt+D)",
     keyToBytes(key("Delete", { ctrlKey: true })), [0x1b, 0x64]);
  eq("Ctrl+Backspace in a full-screen program is ^H, with no escape to leave vim's insert mode",
     keyToBytes(key("Backspace", { ctrlKey: true }), { fullScreen: true }), [0x08]);
  eq("Ctrl+Delete there is ESC [ 3 ; 5 ~", keyToBytes(key("Delete", { ctrlKey: true }), { fullScreen: true }), bytes("\x1b[3;5~"));
  eq("Alt+Backspace is ESC DEL wherever", keyToBytes(key("Backspace", { altKey: true }), { fullScreen: true }), [0x1b, 0x7f]);
  eq("Shift+Backspace is Backspace", keyToBytes(key("Backspace", { shiftKey: true })), [0x7f]);
  eq("plain Delete is unchanged", keyToBytes(key("Delete")), bytes("\x1b[3~"));
}
{
  eq("Ctrl+/ is 0x1f, the undo of Ctrl+_", keyToBytes(key("/", { ctrlKey: true })), [0x1f]);
  eq("Ctrl+_ (Ctrl+Shift+-) is 0x1f too", keyToBytes(key("_", { ctrlKey: true, shiftKey: true })), [0x1f]);
  eq("Ctrl+? is DEL", keyToBytes(key("?", { ctrlKey: true, shiftKey: true })), [0x7f]);
  eq("Ctrl+\\ is 0x1c, the quit", keyToBytes(key("\\", { ctrlKey: true })), [0x1c]);
  eq("Ctrl+Alt+b is ESC then Ctrl+B", keyToBytes(key("b", { ctrlKey: true, altKey: true })), [0x1b, 0x02]);
  eq("Alt+Shift+b keeps the capital", keyToBytes(key("B", { altKey: true, shiftKey: true })), [0x1b, 0x42]);
  eq("Alt+Enter is ESC CR", keyToBytes(key("Enter", { altKey: true })), [0x1b, 0x0d]);
}
{
  // Windows reports AltGr as Ctrl+Alt: read as that, an @ typed on a German
  // keyboard (AltGr+Q) sent ESC NUL.
  const altGr = (k) => ({ ...key(k, { ctrlKey: true, altKey: true }), getModifierState: (m) => m === "AltGraph" });
  eq("AltGr+Q's @ is typed as @", keyToBytes(altGr("@")), [0x40]);
  eq("AltGr's { too", keyToBytes(altGr("{")), [0x7b]);
  eq("and AltGr's € as its UTF-8", keyToBytes(altGr("€")), [0xe2, 0x82, 0xac]);
  eq("Ctrl+Alt+@ without AltGr is still ESC NUL", keyToBytes(key("@", { ctrlKey: true, altKey: true })), [0x1b, 0x00]);
}
{
  // A Mac's Option composes characters, reported as Alt and the character:
  // sent as ESC and the character, nano took a British # for M-# and vim
  // left insert mode.
  const mac = { macOption: true };
  const option = (k, code, mods = {}) => ({ ...key(k, { altKey: true, ...mods }), code });
  eq("Option+3's # on a British Mac is typed", keyToBytes(option("#", "Digit3"), mac), [0x23]);
  eq("Option+L's @ on a German Mac is typed", keyToBytes(option("@", "KeyL"), mac), [0x40]);
  eq("Option+Shift+7's backslash on a German Mac is typed", keyToBytes(option("\\", "Digit7", { shiftKey: true }), mac), [0x5c]);
  eq("Option+5's [ is typed", keyToBytes(option("[", "Digit5"), mac), [0x5b]);
  eq("Option+b's ∫ on a US Mac is its UTF-8", keyToBytes(option("∫", "KeyB"), mac), [0xe2, 0x88, 0xab]);
  eq("Option with a key it leaves as it is is still meta", keyToBytes(option("b", "KeyB"), mac), [0x1b, 0x62]);
  eq("and with a digit it leaves as it is", keyToBytes(option("3", "Digit3"), mac), [0x1b, 0x33]);
  eq("Option+Left still moves a word", keyToBytes(option("ArrowLeft", "ArrowLeft"), mac), [0x1b, 0x5b, 0x31, 0x3b, 0x33, 0x44]);
  eq("Option+Backspace still deletes a word", keyToBytes(option("Backspace", "Backspace"), mac), [0x1b, 0x7f]);
  eq("a dead key (Option+e) sends nothing", keyToBytes(option("Dead", "KeyE"), mac), null);
  eq("off a Mac, Alt+# is still meta", keyToBytes(option("#", "Digit3")), [0x1b, 0x23]);
  check("a Mac is told by the platform it reports",
    macOptionTypes({ platform: "MacIntel" }) && macOptionTypes({ userAgentData: { platform: "macOS" } }) &&
    !macOptionTypes({ platform: "Win32" }) && !macOptionTypes({ userAgentData: { platform: "Windows" }, platform: "Win32" }) &&
    !macOptionTypes(undefined));
}

// --- a keydown that names no key ---------------------------------------------
// Chrome sends some keydowns with no `key` (its autofill among them), and the
// shell's handler threw "key is not iterable" on one.
{
  for (const [name, event] of [["no key", {}], ["an undefined key", { key: undefined }], ["an empty key", { key: "" }],
    ["no key, with Ctrl", { ctrlKey: true }], ["no key, with Alt", { altKey: true }]]) {
    let bytes = "threw";
    try { bytes = keyToBytes(event); } catch { /* counted below */ }
    eq(`${name} sends nothing and does not throw`, bytes, null);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
