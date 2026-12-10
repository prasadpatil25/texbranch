// Tests for the full-screen terminal (src/ui/screen.js): the grid the
// terminal panel's shell draws on.
//
// terminal.js's suite pins down a console's faults; this one pins down what a
// program that owns the screen does to it: the cursor placed anywhere, a part
// of the screen scrolled, the second screen vi and less draw on and leave, the
// question "where is the cursor?" answered, the last column's deferred wrap,
// and a character two cells wide. Each was played as the guest's programs
// send it; a few are whole sessions in miniature (vi, less, top's header).
//
// Run with: node src/test-ui-screen.mjs

import { PALETTES } from "./ui/shell.js";
import { Screen, PAGE_OSC, rowHtml, cellWidth, nearestColour, attrStyle, fgOf, bgOf, flagsOf, BOLD, REVERSE, DEFAULT } from "./ui/screen.js";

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

const ESC = "\x1b";
const CSI = ESC + "[";
const screen = (rows = 5, cols = 10, options = {}) => new Screen({ rows, cols, ...options });
const at = (s) => [s.row, s.col];

console.log("\ntext, lines and the deferred wrap");
{
  const s = screen();
  s.write("ab\r\ncd");
  eq("two lines", s.screenText(), "ab\ncd");
  eq("the cursor after the last character", at(s), [1, 2]);

  const w = screen(3, 5);
  w.write("abcde");
  eq("a full line leaves the cursor on its last column", at(w), [0, 4]);
  check("with the wrap still owed", w.wrapPending);
  w.write("\r\n");
  eq("so CR LF after it makes no empty line", w.screenText(), "abcde");
  eq("and the next line starts below", at(w), [1, 0]);
  w.write("fghijk");
  eq("the sixth character wraps", w.screenText(), "abcde\nfghij\nk");
  check("and the row says it wrapped", w.lines[1].wrapped && !w.lines[2].wrapped);

  const b = screen(2, 5);
  b.write("abcde\b");
  eq("backspace after a full line cancels the owed wrap, not a column", at(b), [0, 4]);
  b.write("X");
  eq("so the last column is overwritten", b.screenText(), "abcdX");

  const n = screen(2, 5);
  n.write(CSI + "?7l" + "abcdefg");
  eq("with autowrap off the last column takes every character", n.screenText(), "abcdg");
}

console.log("\nthe cursor placed anywhere, and erasing");
{
  const s = screen(4, 8);
  s.write("11111111\r\n22222222\r\n33333333\r\n44444444");
  s.write(CSI + "2;3H");
  eq("CUP is 1-based, row then column", at(s), [1, 2]);
  s.write(CSI + "K");
  eq("EL 0 erases to the end of the line", s.rowText(1), "22");
  s.write(CSI + "3;5H" + CSI + "1K");
  eq("EL 1 erases from the start through the cursor", s.lines[2].ch.join(""), "     333");
  s.write(CSI + "1;8H" + CSI + "J");
  eq("ED 0 erases from the cursor to the end of the screen", s.screenText(), "1111111");
  s.write(CSI + "2J");
  eq("ED 2 erases it all", s.screenText(), "");
  eq("and leaves the cursor where it was", at(s), [0, 7]);
  s.write(CSI + "H");
  eq("CUP with no parameters is home", at(s), [0, 0]);
  s.write(CSI + "99;99H");
  eq("and is held to the screen", at(s), [3, 7]);
  s.write(CSI + "5A" + CSI + "2C" );
  eq("CUU stops at the top, CUF at the margin", at(s), [0, 7]);
  s.write(CSI + "3G");
  eq("CHA sets the column", at(s), [0, 2]);
  s.write(CSI + "3d");
  eq("VPA sets the row", at(s), [2, 2]);
}

console.log("\ninserting and deleting");
{
  const s = screen(3, 8);
  s.write("abcdefgh" + CSI + "1;3H" + CSI + "2@");
  eq("ICH opens blanks, pushing the rest off the edge", s.rowText(0), "ab  cdef");
  s.write(CSI + "3P");
  eq("DCH closes them up, blanks coming in at the end", s.rowText(0), "abdef");
  s.write(CSI + "2X");
  eq("ECH blanks in place", s.rowText(0), "ab  f");

  const l = screen(4, 4);
  l.write("1\r\n2\r\n3\r\n4" + CSI + "2;1H" + CSI + "L");
  eq("IL pushes the lines below down", l.screenText(), "1\n\n2\n3");
  l.write(CSI + "2M");
  eq("DL pulls them up", l.screenText(), "1\n3");

  const i = screen(2, 6);
  i.write("abc" + CSI + "1;2H" + CSI + "4h" + "XY" + CSI + "4l" + "Z");
  eq("insert mode shifts as it types; replace mode overwrites", i.rowText(0), "aXYZc");
}

console.log("\nscrolling, the region, and the scrollback");
{
  const s = screen(3, 6);
  s.write("one\r\ntwo\r\nthree\r\nfour");
  eq("a line past the bottom scrolls the screen", s.screenText(), "two\nthree\nfour");
  eq("and the line that left is in the scrollback", s.scrollback.map((r) => r.ch.join("").trim()), ["one"]);
  eq("counted for the view", s.scrolled, 1);

  const r = screen(5, 6);
  r.write("head\r\na\r\nb\r\nc\r\nfoot");
  r.write(CSI + "2;4r");
  eq("DECSTBM homes the cursor", at(r), [0, 0]);
  r.write(CSI + "4;1H\nd");
  eq("a line feed at the region's bottom scrolls only the region", r.screenText(), "head\nb\nc\nd\nfoot");
  eq("and nothing from inside a region reaches the scrollback", r.scrollback.length, 0);
  r.write(CSI + "2;1H" + ESC + "M");
  eq("reverse index at its top scrolls it down", r.screenText(), "head\n\nb\nc\nfoot");
  r.write(CSI + "S");
  eq("SU scrolls the region up", r.screenText(), "head\nb\nc\n\nfoot");
  r.write(CSI + "2T");
  eq("SD down", r.screenText(), "head\n\n\nb\nfoot");

  const o = screen(5, 6);
  o.write(CSI + "2;4r" + CSI + "?6h");
  eq("origin mode homes to the region", at(o), [1, 0]);
  o.write(CSI + "2;2H");
  eq("and CUP counts from it", at(o), [2, 1]);
  o.write(CSI + "9;1H");
  eq("held inside it", at(o), [3, 0]);

  const k = screen(2, 4, { scrollback: 3 });
  for (let n = 0; n < 8; n++) k.write(`${n}\r\n`);
  eq("the scrollback keeps its newest lines", k.scrollback.map((r) => r.ch.join("").trim()), ["4", "5", "6"]);
  k.write(CSI + "3J");
  eq("ED 3 clears it", k.scrollback.length, 0);
}

console.log("\nthe second screen (vi, less)");
{
  const s = screen(4, 12);
  s.write("$ ls\r\nmain.tex\r\n$ vi");
  s.write(CSI + "?1049h");
  check("1049 switches to the second screen", s.alt);
  eq("which starts blank", s.screenText(), "");
  s.write(CSI + "H" + CSI + "J" + "~\r\n~\r\n~" + CSI + "4;1H" + "main.tex" + CSI + "1;1H" + "\\documentcl");
  eq("a program draws on it", s.screenText(), "\\documentcl\n~\n~\nmain.tex");
  s.write("\r\n\r\n\r\n\r\nmore");
  eq("and what scrolls off it is not kept", s.scrollback.length, 0);
  s.write(CSI + "?1049l");
  check("1049 off is the shell's screen again", !s.alt);
  eq("as it was", s.screenText(), "$ ls\nmain.tex\n$ vi");
  eq("the cursor where it was", at(s), [2, 4]);
  s.write(CSI + "?1049h");
  eq("and the second screen is blank again next time", s.screenText(), "");

  // less, as it starts and quits: the keypad and cursor keys, then back.
  const l = screen(3, 10);
  l.write("$ less x");
  l.write(CSI + "?1049h" + CSI + "?1h" + ESC + "=" + "line 1\r\n:" + CSI + "?1l" + ESC + ">" + CSI + "?1049l");
  eq("less leaves the screen as it found it", l.screenText(), "$ less x");
  check("and the cursor keys back to normal", !l.appCursor);
}

console.log("\nquestions the terminal answers");
{
  const replies = [];
  const s = screen(5, 10, { onReply: (text) => replies.push(text) });
  s.write(CSI + "3;4H" + CSI + "6n");
  eq("DSR 6 says where the cursor is (busybox asks this for the size)", replies.pop(), CSI + "3;4R");
  s.write(CSI + "5n");
  eq("DSR 5 says it is well", replies.pop(), CSI + "0n");
  s.write(CSI + "c");
  eq("DA says what it is", replies.pop(), CSI + "?62;22c");
  s.write(CSI + ">c");
  eq("and so does DA 2", replies.pop(), CSI + ">0;95;0c");
  s.write(CSI + "18t");
  eq("its size, asked", replies.pop(), CSI + "8;5;10t");
  s.write(CSI + "2;4r" + CSI + "?6h" + CSI + "2;3H" + CSI + "6n");
  eq("the cursor's place counts from the region in origin mode", replies.pop(), CSI + "2;3R");
  // busybox vi's way to the size: as far as it can go, then ask.
  const v = screen(7, 33, { onReply: (text) => replies.push(text) });
  v.write(CSI + "999;999H" + CSI + "6n");
  eq("a program learns the size by asking from the far corner", replies.pop(), CSI + "7;33R");
}

console.log("\ncolours and styles");
{
  const s = screen(2, 20);
  s.write(CSI + "1;31m" + "R" + CSI + "0m" + "n" + CSI + "38;5;208m" + "o" + CSI + "48;2;255;0;0m" + "t" + CSI + "m");
  const [r, n, o, t] = s.lines[0].at;
  check("bold red", fgOf(r) === 1 && (flagsOf(r) & BOLD));
  check("SGR 0 is plain", fgOf(n) === DEFAULT && bgOf(n) === DEFAULT && flagsOf(n) === 0);
  eq("a 256-colour foreground", fgOf(o), 208);
  eq("24-bit colour falls on the nearest of the 256", bgOf(t), 196);
  eq("and keeps the foreground set before it", fgOf(t), 208);
  s.write(CSI + "38:2::0:255:0m" + "c" + CSI + "4:0m");
  eq("the colon form too", fgOf(s.lines[0].at[4]), 46);

  const v = screen(1, 4);
  v.write(CSI + "7m" + "x" + CSI + "27m" + "y");
  check("reverse video", (flagsOf(v.lines[0].at[0]) & REVERSE) && !(flagsOf(v.lines[0].at[1]) & REVERSE));
  eq("reverse with the defaults draws as the inverse", attrStyle(v.lines[0].at[0]).classes, "fi bi");

  const e = screen(2, 6);
  e.write(CSI + "44m" + CSI + "2K");
  eq("an erase takes the current background", bgOf(e.lines[0].at[3]), 4);
  eq("bold brightens one of the first eight colours", attrStyle(s.lines[0].at[0]).classes, "f9 sb");
  eq("the nearest colour to grey 128 is a grey", nearestColour(128, 128, 128), 244);
}

console.log("\ncharacters that are not one cell");
{
  check("CJK is two cells, Latin one, a combining mark none",
    cellWidth("论".codePointAt(0)) === 2 && cellWidth(0x61) === 1 && cellWidth(0x301) === 0);
  const s = screen(2, 8);
  s.write("论文.tex");
  eq("a wide character takes two columns", s.rowText(0), "论文.tex");
  eq("the cursor moves past both", at(s), [0, 8 - 1]);
  check("its second cell is a placeholder", s.lines[0].ch[1] === "" && s.lines[0].ch[3] === "");
  s.write(CSI + "1;2H" + "x");
  eq("writing over half of one blanks the other half", s.rowText(0), " x文.tex");

  const m = screen(1, 6);
  m.write("e\u0301t");
  eq("a combining mark joins the character before it", m.lines[0].ch.slice(0, 2), ["e\u0301", "t"]);

  const edge = screen(2, 3);
  edge.write("ab论");
  eq("a wide character at the last column goes to the next line", edge.screenText(), "ab\n论");

  const split = screen(1, 4);
  const bytes = new TextEncoder().encode("é!");
  split.write(bytes.slice(0, 1));
  split.write(bytes.slice(1));
  eq("UTF-8 split between two writes is one character", split.rowText(0), "é!");

  const g = screen(1, 6);
  g.write(ESC + "(0" + "lqk" + ESC + "(B" + "q");
  eq("DEC line drawing, and back to ASCII", g.rowText(0), "┌─┐q");
  const so = screen(1, 4);
  so.write(ESC + ")0" + "\x0e" + "x" + "\x0f" + "x");
  eq("G1 shifted in and out", so.rowText(0), "│x");
}

console.log("\ntabs, saved cursors and reset");
{
  const s = screen(2, 20);
  s.write("a\tb");
  eq("a tab goes to the next eighth column", s.lines[0].ch.indexOf("b"), 8);
  s.write(CSI + "3g" + CSI + "1;4H" + ESC + "H" + CSI + "1;1H\tX");
  eq("tab stops can be cleared and set", s.lines[0].ch.indexOf("X"), 3);
  s.write(CSI + "2;5H" + ESC + "7" + CSI + "H" + ESC + "8");
  eq("DECSC/DECRC put the cursor back", at(s), [1, 4]);
  s.write(CSI + "1;2H" + CSI + "s" + CSI + "H" + CSI + "u");
  eq("and so do CSI s and u", at(s), [0, 1]);
  s.write(CSI + "?25l");
  check("the cursor can be hidden", !s.cursorVisible);
  s.write(CSI + "?2004h");
  check("bracketed paste is noted", s.bracketedPaste);
  s.write(ESC + "c");
  check("RIS resets it all", s.cursorVisible && !s.bracketedPaste && s.screenText() === "" && s.row === 0);
}

console.log("\nwhat is not drawn is not printed");
{
  const s = screen(2, 30);
  s.write(ESC + "]0;the title\x07" + "a" + ESC + "]2;other" + ESC + "\\" + "b");
  eq("OSC sets the title and prints nothing", [s.rowText(0), s.title], ["ab", "other"]);
  s.write(ESC + "P1$r0m" + ESC + "\\" + "c");
  eq("a DCS string is consumed", s.rowText(0), "abc");
  s.write(CSI + "?1000h" + CSI + "?1006h" + CSI + "2 q" + CSI + "?2026$p" + CSI + ">4;1m" + "d");
  eq("modes and requests it does not keep are consumed", s.rowText(0), "abcd");
  s.write(ESC + "]11;?" + ESC + "\\" + "e");
  eq("a colour question is consumed too", s.rowText(0), "abcde");
  s.write(CSI + "1;2" + CSI + "m" + "f");
  eq("an escape inside a sequence starts again", s.rowText(0), "abcdef");
}
{
  // The page's own OSC: the Shell's apk says an install ended, and the page
  // syncs the machine at once.
  const heard = [];
  const s = new Screen({ rows: 2, cols: 30, onCommand: (words) => heard.push(words) });
  s.write("a" + ESC + "]" + PAGE_OSC + ";installed\x07" + "b");
  s.write(ESC + "]" + PAGE_OSC + ";other" + ESC + "\\");
  eq("the page's OSC is handed over with its words and drawn as nothing", [s.rowText(0), heard], ["ab", ["installed", "other"]]);
  s.write(ESC + "]" + PAGE_OSC + "0;installed\x07" + ESC + "]0;" + PAGE_OSC + "\x07");
  eq("another number, or the number as a title, is not it", [heard.length, s.title], [2, String(PAGE_OSC)]);
  const quiet = new Screen({ rows: 2, cols: 30 });
  quiet.write(ESC + "]" + PAGE_OSC + ";installed\x07" + "c");
  eq("a screen nobody listens on draws nothing for it either", quiet.rowText(0), "c");
}

console.log("\na new size");
{
  const s = screen(4, 6);
  s.write("1\r\n2\r\n3\r\n4");
  s.resize(2, 6);
  eq("fewer rows keep the cursor's: the top lines go to the scrollback", s.screenText(), "3\n4");
  eq("in order", s.scrollback.map((r) => r.ch.join("").trim()), ["1", "2"]);
  eq("the cursor stays on its line", at(s), [1, 1]);
  s.resize(3, 10);
  eq("more columns pad every row", s.lines.every((l) => l.ch.length === 10), true);
  eq("and a row more is blank below", s.screenText(), "3\n4");
  s.write(CSI + "1;2r");
  s.resize(3, 4);
  eq("the scrolling region is the whole screen again", [s.top, s.bottom], [0, 2]);
  check("a resize to the same size changes nothing", s.resize(3, 4) === false);

  const a = screen(3, 6);
  a.write("shell");
  a.write(CSI + "?1049h" + "vi");
  a.resize(2, 6);
  a.write(CSI + "?1049l");
  eq("the shell's screen is resized under the second one", a.screenText(), "shell");
}

console.log("\nmarkup");
{
  const s = screen(1, 12);
  s.write("a<b>&" + CSI + "31m" + "red" + CSI + "0m" + "  ");
  eq("text is escaped and runs share a span", rowHtml(s.lines[0]), 'a&lt;b&gt;&amp;<span class="f1">red</span>');
  eq("the cursor's cell is marked", rowHtml(s.lines[0], 1), 'a<span class="cur">&lt;</span>b&gt;&amp;<span class="f1">red</span>');
  eq("a cursor past the text is still drawn", rowHtml(s.lines[0], 9).endsWith('<span class="cur"> </span>'), true);
  const w = screen(1, 6);
  w.write("论x");
  eq("a wide character is written once", rowHtml(w.lines[0]), "论x");
  const c = screen(1, 4);
  c.write(CSI + "38;5;100m" + "x");
  eq("a colour past the sixteen is a style", rowHtml(c.lines[0]), '<span style="color:rgb(135,135,0)">x</span>');
  const bg = screen(1, 4);
  bg.write(CSI + "42m" + CSI + "K");
  eq("a coloured blank is kept to the end", rowHtml(bg.lines[0]), '<span class="b2">    </span>');
}

console.log("\na session in miniature: top's header");
{
  const s = screen(4, 24);
  // What top writes each second: home, its lines, erase the rest, a reverse header.
  const frame = (load) => CSI + "H" + `Mem: ${load}K used` + CSI + "K\r\n" +
    CSI + "7m" + "  PID USER     COMMAND" + CSI + "K" + CSI + "m\r\n" + "    1 root     init" + CSI + "K\r\n" + CSI + "J";
  s.write(frame(512));
  s.write(frame(64));
  eq("a frame drawn over the last leaves only itself", s.screenText(), "Mem: 64K used\n  PID USER     COMMAND\n    1 root     init");
  check("the header is in reverse video", flagsOf(s.lines[1].at[2]) & REVERSE);
  eq("nothing reached the scrollback", s.scrollback.length, 0);
}

// --- the panel's Clear ------------------------------------------------------
{
  const s = new Screen({ rows: 4, cols: 30 });
  for (let i = 1; i <= 9; i++) s.write(`line ${i}\r\n`);
  s.write("machine:/project# ls");
  check("before: lines in the scrollback", s.scrollback.length > 0);
  s.clear();
  eq("Clear leaves the cursor's line alone, at the top", s.screenText(), "machine:/project# ls");
  eq("and empties the scrollback", s.scrollback.length, 0);
  check("which the view is told of", s.clearedScrollback === true);
  eq("the cursor stays after the prompt, on the top row", [s.row, s.col], [0, "machine:/project# ls".length]);
  s.write("\r\nnext");
  eq("and what comes next follows it", s.screenText(), "machine:/project# ls\nnext");

  const v = new Screen({ rows: 4, cols: 20 });
  for (let i = 1; i <= 6; i++) v.write(`out ${i}\r\n`);
  v.write("\x1b[?1049h\x1b[Hvi screen");
  v.clear();
  eq("on the second screen, Clear leaves the program's drawing", v.screenText(), "vi screen");
  eq("and takes only the scrollback", v.scrollback.length, 0);
  v.write("\x1b[?1049l");
  check("the main screen is there when the program leaves", v.screenText().includes("out"));

  // What `clear` sends (busybox: home, erase below, erase the scrollback).
  const c = new Screen({ rows: 4, cols: 20 });
  for (let i = 1; i <= 9; i++) c.write(`line ${i}\r\n`);
  c.write("\x1b[H\x1b[J\x1b[3J$ ");
  eq("clear empties the screen and the scrollback", [c.screenText(), c.scrollback.length], ["$", 0]);
}

// --- the shell's colours, in each page theme ---------------------------------
{
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const short = (list, at) => list.map((c, i) => [i, at(c, i)]).filter(([, r]) => r < 4.5).map(([i, r]) => `${i}: ${r.toFixed(2)}`);
  for (const [name, p] of Object.entries(PALETTES)) {
    eq(`${name}: sixteen colours and sixteen backgrounds`, [p.f.length, p.b.length], [16, 16]);
    eq(`${name}: every colour reads on the ground (4.5:1)`, short(p.f, (c) => ratio(c, p.bg)), []);
    eq(`${name}: the text reads on every background`, short(p.b, (c, i) => ratio(p.on[i] || p.fg, c)), []);
    check(`${name}: the scrollback, the notice and the cursor read too`,
      ratio(p.back, p.bg) >= 4.5 && ratio(p.fg, p.note) >= 4.5 && ratio(p.bg, p.fg) >= 4.5 && ratio(p.ring, p.bg) >= 3);
  }
  check("the light scheme is light and the dark one dark", lum(PALETTES.light.bg) > 0.8 && lum(PALETTES.dark.bg) < 0.05);
  // "White" and "yellow" text, which programs print expecting a dark ground,
  // are dark on the light one.
  check("light: white and yellow text are dark", [3, 7, 11, 15].every((i) => lum(PALETTES.light.f[i]) < 0.15));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
