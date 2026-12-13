// A full-screen terminal: the character grid a program like vi, less or top
// draws on.
//
// terminal.js renders the machine's console, which the page drives: lines go
// by, a progress meter rewrites the one it is on, and nothing else moves the
// cursor. A shell the reader types into is another thing. Its programs place
// the cursor anywhere on the screen, scroll part of it, switch to a second
// screen and back (vi and less leave the shell's lines where they were), ask
// where the cursor is, and expect a character written in the last column to
// wrap only when the next one comes. None of that fits a list of lines, so
// this is a grid of cells and a parser for the escape sequences xterm's
// programs send -- the ones a Linux machine's programs use, not every one
// xterm knows. TERM is xterm-256color for the shell that draws here.
//
// What it does not do, on purpose: the mouse (a program that asks for it gets
// no events and goes on with the keys), sixel and other pictures, double-width
// lines, and the VT52 mode. An escape it does not know is consumed, never
// printed: one that leaked as text would garble the screen for good.
//
// The screen does not touch the DOM. `rowHtml()` turns a row into markup and
// shell.js puts it on the page, so the suite plays programs' output into a
// Screen and reads the grid back.

/** Attribute bits, below the colours. */
export const BOLD = 1, DIM = 2, ITALIC = 4, UNDERLINE = 8, REVERSE = 16, HIDDEN = 32, STRIKE = 64;
/** A colour's slot holds 0-255, or this for the terminal's own. */
export const DEFAULT = 256;
const FLAGS = 127;

const pack = (flags, fg, bg) => (flags & FLAGS) | (fg << 7) | (bg << 16);
export const fgOf = (attr) => (attr >> 7) & 511;
export const bgOf = (attr) => (attr >> 16) & 511;
export const flagsOf = (attr) => attr & FLAGS;
const PLAIN = pack(0, DEFAULT, DEFAULT);

// DEC's line-drawing set, chosen with ESC ( 0: what box-drawing programs
// send when they do not trust the terminal with UTF-8.
const GRAPHICS = {
  "`": "◆", a: "▒", b: "␉", c: "␌", d: "␍", e: "␊", f: "°", g: "±", h: "␤", i: "␋",
  j: "┘", k: "┐", l: "┌", m: "└", n: "┼", o: "⎺", p: "⎻", q: "─", r: "⎼", s: "⎽",
  t: "├", u: "┤", v: "┴", w: "┬", x: "│", y: "≤", z: "≥", "{": "π", "|": "≠", "}": "£", "~": "·", _: " "
};

// Characters that take two cells (East Asian wide and the emoji blocks) and
// those that take none (combining marks, joiners): the ranges a terminal
// needs, not Unicode's whole table. `ls` lining up a column of 论文.tex beside
// main.tex depends on it.
const WIDE = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd]
];
const ZERO = [[0x0300, 0x036f], [0x200b, 0x200f], [0x20d0, 0x20ff], [0xfe00, 0xfe0f], [0xfe20, 0xfe2f]];
const within = (ranges, cp) => ranges.some(([lo, hi]) => cp >= lo && cp <= hi);

/** How many cells a code point takes: 0, 1 or 2. */
export function cellWidth(cp) {
  if (cp < 0x300) return 1;
  if (within(ZERO, cp)) return 0;
  return within(WIDE, cp) ? 2 : 1;
}

/** The 256-colour palette's index nearest to an RGB colour (24-bit SGR). */
export function nearestColour(r, g, b) {
  const levels = [0, 95, 135, 175, 215, 255];
  const step = (v) => levels.reduce((best, l, i) => (Math.abs(l - v) < Math.abs(levels[best] - v) ? i : best), 0);
  const [ri, gi, bi] = [step(r), step(g), step(b)];
  const cube = 16 + 36 * ri + 6 * gi + bi;
  const cubeDist = (levels[ri] - r) ** 2 + (levels[gi] - g) ** 2 + (levels[bi] - b) ** 2;
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const level = 8 + grey * 10;
  const greyDist = (level - r) ** 2 + (level - g) ** 2 + (level - b) ** 2;
  return greyDist < cubeDist ? 232 + grey : cube;
}

/** A row of cells: the characters, their attributes, and whether it wrapped. */
function blankRow(cols, attr = PLAIN) {
  return { ch: new Array(cols).fill(" "), at: new Array(cols).fill(attr), wrapped: false };
}

/**
 * The OSC number a program on the machine uses to tell the page something:
 * ESC ] 7701 ; <words> BEL, drawn as nothing. A private number (xterm's run
 * below 1000, and no terminal we know of uses it); any program may send it,
 * so what it asks of the page must be harmless (a sync started early).
 */
export const PAGE_OSC = 7701;

const GROUND = 0, ESCAPE = 1, CSI = 2, OSC = 3, STRING = 4, CHARSET = 5, HASH = 6;

export class Screen {
  /**
   * @param {Object} [options]
   * @param {number} [options.rows]
   * @param {number} [options.cols]
   * @param {number} [options.scrollback] lines kept above the main screen
   * @param {(text: string) => void} [options.onReply] what the terminal
   *   answers a program's question with (where the cursor is, what it is):
   *   bytes to send back down the line
   * @param {(words: string) => void} [options.onCommand] a PAGE_OSC sequence's words
   */
  constructor({ rows = 24, cols = 80, scrollback = 1000, onReply = () => {}, onCommand = () => {} } = {}) {
    this.rows = Math.max(1, rows);
    this.cols = Math.max(2, cols);
    this.maxScrollback = scrollback;
    this.onReply = onReply;
    this.onCommand = onCommand;
    this.decoder = new TextDecoder("utf-8");
    /** Lines scrolled off the top of the main screen, oldest first. */
    this.scrollback = [];
    /** How many lines have gone to the scrollback since `scrolled` was last zeroed. */
    this.scrolled = 0;
    /** Rows changed since `dirty` was last cleared. */
    this.dirty = new Set();
    this.title = "";
    this.reset();
  }

  /** The power-on state (ESC c), keeping the size and the scrollback. */
  reset() {
    this.main = this._blank();
    this.altLines = null;
    this.lines = this.main;
    this.alt = false;
    this.row = 0;
    this.col = 0;
    this.attr = PLAIN;
    this.wrapPending = false;
    this.autowrap = true;
    this.origin = false;
    this.insert = false;
    this.appCursor = false;
    this.bracketedPaste = false;
    this.cursorVisible = true;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.charsets = ["B", "B"];
    this.shift = 0;
    this.saved = null;
    this.savedAlt = null;
    this.lastChar = " ";
    this.tabs = this._tabStops(this.cols);
    this.state = GROUND;
    this.params = "";
    this.text = "";
    this.charsetSlot = 0;
    this._allDirty();
  }

  /**
   * The page's Clear, not the far side's: the scrollback goes and the
   * cursor's line moves to the top, the rest blank, as a terminal's own
   * "clear" button does (VS Code's). Nothing is sent, so the shell's prompt
   * stays where its line now is and the next output follows it. On the
   * second screen (vi, less) only the scrollback goes: the program owns
   * what is drawn.
   */
  clear() {
    this.scrollback = [];
    this.scrolled = 0;
    this.clearedScrollback = true;
    if (this.alt) return;
    const line = this.lines[this.row];
    const rest = Array.from({ length: this.rows - 1 }, () => blankRow(this.cols));
    this.main = [line, ...rest];
    this.lines = this.main;
    this.row = 0;
    this._allDirty();
  }

  _blank() {
    return Array.from({ length: this.rows }, () => blankRow(this.cols));
  }

  _tabStops(cols) {
    const tabs = new Set();
    for (let c = 8; c < cols; c += 8) tabs.add(c);
    return tabs;
  }

  _allDirty() {
    for (let r = 0; r < this.rows; r++) this.dirty.add(r);
  }

  /** The cell a blank takes: the current background, nothing else (xterm's erase). */
  _erased() {
    return pack(0, DEFAULT, bgOf(this.attr));
  }

  /** Bytes from the line: a Uint8Array, an array of numbers, or a string already decoded. */
  write(data) {
    const text = typeof data === "string" ? data
      : this.decoder.decode(data instanceof Uint8Array ? data : new Uint8Array(data), { stream: true });
    for (const ch of text) this._char(ch);
  }

  _char(ch) {
    const cp = ch.codePointAt(0);
    switch (this.state) {
      case GROUND:
        if (cp < 0x20 || cp === 0x7f) this._control(cp);
        else this._print(ch, cp);
        return;
      case ESCAPE:
        this._escape(ch, cp);
        return;
      case CSI:
        if (cp >= 0x40 && cp <= 0x7e) {
          this.state = GROUND;
          this._csi(this.params, ch);
        } else if (cp === 0x1b) {
          this.state = ESCAPE;
        } else if (cp < 0x20) {
          this._control(cp);
        } else {
          this.params += ch;
        }
        return;
      case OSC:
      case STRING:
        // Ended by BEL or by ST (ESC \); the ESC of an ST is held back a step.
        if (cp === 0x07) { this._endString(); return; }
        if (this.text.endsWith("\x1b")) {
          this.text = this.text.slice(0, -1);
          if (ch === "\\") { this._endString(); return; }
          this._endString();
          this.state = ESCAPE;
          this._escape(ch, cp);
          return;
        }
        if (this.text.length < 4096) this.text += ch;
        return;
      case CHARSET:
        this.charsets[this.charsetSlot] = ch;
        this.state = GROUND;
        return;
      case HASH:
        if (ch === "8") this._align();
        this.state = GROUND;
        return;
    }
  }

  _endString() {
    if (this.state === OSC) {
      const match = /^(\d+);([\s\S]*)$/.exec(this.text);
      if (match && (match[1] === "0" || match[1] === "2")) this.title = match[2];
      // The page's own: a program on the machine telling it something (the
      // Shell's apk, that an install ended), drawn as nothing as every OSC is.
      else if (match && match[1] === String(PAGE_OSC)) this.onCommand(match[2]);
    }
    this.text = "";
    this.state = GROUND;
  }

  _control(cp) {
    switch (cp) {
      case 0x07: return; // the bell
      case 0x08: // backspace: left, never past the margin
        if (this.wrapPending) this.wrapPending = false;
        else if (this.col > 0) this.col--;
        return;
      case 0x09: this._tab(1); return;
      case 0x0a: case 0x0b: case 0x0c: this._index(); return;
      case 0x0d: this.col = 0; this.wrapPending = false; return;
      case 0x0e: this.shift = 1; return;
      case 0x0f: this.shift = 0; return;
      case 0x1b: this.state = ESCAPE; this.params = ""; return;
      default: return;
    }
  }

  _escape(ch) {
    this.state = GROUND;
    switch (ch) {
      case "[": this.state = CSI; this.params = ""; return;
      case "]": this.state = OSC; this.text = ""; return;
      case "P": case "_": case "^": case "X": this.state = STRING; this.text = ""; return;
      case "(": this.state = CHARSET; this.charsetSlot = 0; return;
      case ")": this.state = CHARSET; this.charsetSlot = 1; return;
      case "*": case "+": case "-": case ".": case "/": this.state = CHARSET; this.charsetSlot = 2; return;
      case "#": this.state = HASH; return;
      case "%": this.state = CHARSET; this.charsetSlot = 2; return;
      case "7": this._save(); return;
      case "8": this._restore(); return;
      case "D": this._index(); return;
      case "E": this.col = 0; this._index(); return;
      case "M": this._reverseIndex(); return;
      case "H": this.tabs.add(this.col); return;
      case "c": this.reset(); return;
      case "=": case ">": return; // the keypad's modes: the keys send the same here
      default: return;
    }
  }

  _print(ch, cp) {
    const set = this.charsets[this.shift] || "B";
    if (set === "0" && GRAPHICS[ch]) { ch = GRAPHICS[ch]; cp = ch.codePointAt(0); }
    const width = cellWidth(cp);
    if (width === 0) {
      // A combining mark joins the character before it.
      const c = this.wrapPending ? this.col : this.col - 1;
      if (c >= 0) {
        const line = this.lines[this.row];
        const at = line.ch[c] === "" && c > 0 ? c - 1 : c;
        line.ch[at] += ch;
        this.dirty.add(this.row);
      }
      return;
    }
    if (this.wrapPending && this.autowrap) {
      this.lines[this.row].wrapped = true;
      this.col = 0;
      this._index();
    }
    this.wrapPending = false;
    if (width === 2 && this.col === this.cols - 1) {
      // A wide character does not split over the margin: it goes to the next line.
      if (!this.autowrap) return;
      this._put(this.col, " ", this._erased());
      this.lines[this.row].wrapped = true;
      this.col = 0;
      this._index();
    }
    const line = this.lines[this.row];
    if (this.insert) {
      line.ch.splice(this.col, 0, ...new Array(width).fill(" "));
      line.at.splice(this.col, 0, ...new Array(width).fill(this.attr));
      line.ch.length = this.cols;
      line.at.length = this.cols;
    }
    this._put(this.col, ch, this.attr);
    if (width === 2) this._put(this.col + 1, "", this.attr);
    this.lastChar = ch;
    this.dirty.add(this.row);
    if (this.col + width >= this.cols) {
      this.col = this.cols - 1;
      this.wrapPending = this.autowrap;
    } else {
      this.col += width;
    }
  }

  /** One cell, mending a wide character it cuts in half. */
  _put(c, ch, attr) {
    const line = this.lines[this.row];
    if (c < 0 || c >= this.cols) return;
    if (line.ch[c] === "" && c > 0 && ch !== "") { line.ch[c - 1] = " "; }
    if (c + 1 < this.cols && line.ch[c + 1] === "" && ch !== "") { line.ch[c + 1] = " "; }
    line.ch[c] = ch;
    line.at[c] = attr;
  }

  _tab(n) {
    this.wrapPending = false;
    for (let i = 0; i < n; i++) {
      let c = this.col + 1;
      while (c < this.cols - 1 && !this.tabs.has(c)) c++;
      this.col = Math.min(c, this.cols - 1);
    }
  }

  _backTab(n) {
    this.wrapPending = false;
    for (let i = 0; i < n; i++) {
      let c = this.col - 1;
      while (c > 0 && !this.tabs.has(c)) c--;
      this.col = Math.max(c, 0);
    }
  }

  _index() {
    this.wrapPending = false;
    if (this.row === this.bottom) this.scrollUp(1);
    else if (this.row < this.rows - 1) this.row++;
  }

  _reverseIndex() {
    this.wrapPending = false;
    if (this.row === this.top) this.scrollDown(1);
    else if (this.row > 0) this.row--;
  }

  /** Scroll the region up: its top line leaves (to the scrollback, on the main screen's full region). */
  scrollUp(n = 1) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < n; i++) {
      const [gone] = this.lines.splice(this.top, 1);
      if (!this.alt && this.top === 0) {
        this.scrollback.push(gone);
        this.scrolled++;
        if (this.scrollback.length > this.maxScrollback) this.scrollback.shift();
      }
      this.lines.splice(this.bottom, 0, blankRow(this.cols, this._erased()));
    }
    for (let r = this.top; r <= this.bottom; r++) this.dirty.add(r);
  }

  scrollDown(n = 1) {
    n = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < n; i++) {
      this.lines.splice(this.bottom, 1);
      this.lines.splice(this.top, 0, blankRow(this.cols, this._erased()));
    }
    for (let r = this.top; r <= this.bottom; r++) this.dirty.add(r);
  }

  _save() {
    const saved = {
      row: this.row, col: this.col, attr: this.attr, origin: this.origin,
      wrapPending: this.wrapPending, charsets: [...this.charsets], shift: this.shift
    };
    if (this.alt) this.savedAlt = saved; else this.saved = saved;
  }

  _restore() {
    const saved = this.alt ? this.savedAlt : this.saved;
    if (!saved) { this.row = 0; this.col = 0; this.attr = PLAIN; this.wrapPending = false; return; }
    this.row = Math.min(saved.row, this.rows - 1);
    this.col = Math.min(saved.col, this.cols - 1);
    this.attr = saved.attr;
    this.origin = saved.origin;
    this.wrapPending = saved.wrapPending;
    this.charsets = [...saved.charsets];
    this.shift = saved.shift;
  }

  _align() {
    for (const line of this.lines) { line.ch.fill("E"); line.at.fill(PLAIN); line.wrapped = false; }
    this.top = 0; this.bottom = this.rows - 1; this.row = 0; this.col = 0;
    this._allDirty();
  }

  /** The second screen (vi, less): kept apart, so the shell's lines come back as they were. */
  _altScreen(on, { saveCursor = false, clear = false } = {}) {
    if (on === this.alt) return;
    if (on) {
      if (saveCursor) this._save();
      this.alt = true;
      if (!this.altLines || clear) this.altLines = this._blank();
      this.lines = this.altLines;
      if (saveCursor) this.savedAlt = this.saved;
    } else {
      if (clear) this.altLines = this._blank();
      this.alt = false;
      this.lines = this.main;
      if (saveCursor) this._restore();
    }
    this.top = 0;
    this.bottom = this.rows - 1;
    this.wrapPending = false;
    this._allDirty();
  }

  _eraseCells(row, from, to) {
    const line = this.lines[row];
    const blank = this._erased();
    for (let c = Math.max(0, from); c < Math.min(this.cols, to); c++) { line.ch[c] = " "; line.at[c] = blank; }
    if (to >= this.cols) line.wrapped = false;
    this.dirty.add(row);
  }

  _eraseRows(from, to) {
    for (let r = Math.max(0, from); r < Math.min(this.rows, to); r++) this._eraseCells(r, 0, this.cols);
  }

  _home() {
    this.row = this.origin ? this.top : 0;
    this.col = 0;
    this.wrapPending = false;
  }

  _moveTo(row, col) {
    const lo = this.origin ? this.top : 0;
    const hi = this.origin ? this.bottom : this.rows - 1;
    this.row = Math.max(lo, Math.min(hi, row + lo));
    this.col = Math.max(0, Math.min(this.cols - 1, col));
    this.wrapPending = false;
  }

  _csi(raw, final) {
    // A leading ?, > or = makes a private sequence; trailing space, $, ! or "
    // an intermediate. Parameters are ;-separated, sub-parameters :-separated.
    const lead = /^[?>=<]/.test(raw) ? raw[0] : "";
    const middle = (raw.match(/[ !"$'#*]+$/) || [""])[0];
    const body = raw.slice(lead.length, raw.length - middle.length);
    const groups = body === "" ? [] : body.split(";").map((p) => p.split(":").map((v) => (v === "" ? NaN : Number(v))));
    const p = (i, fallback) => {
      const v = groups[i] ? groups[i][0] : NaN;
      return Number.isFinite(v) && v !== 0 ? v : fallback;
    };
    const p0 = (i) => {
      const v = groups[i] ? groups[i][0] : NaN;
      return Number.isFinite(v) ? v : 0;
    };
    const line = () => this.lines[this.row];

    if (middle) {
      if (middle === "!" && final === "p") this._softReset();
      return; // DECSCUSR (cursor shape), DECRQM and the rest: nothing to draw
    }
    if (lead === "?") {
      if (final === "h" || final === "l") for (const g of groups) this._privateMode(g[0], final === "h");
      else if (final === "n" && p0(0) === 6) this.onReply(`\x1b[?${this.row + 1};${this.col + 1}R`);
      return;
    }
    if (lead === ">") {
      if (final === "c") this.onReply("\x1b[>0;95;0c");
      return;
    }
    if (lead) return;

    switch (final) {
      case "@": { // ICH
        const n = Math.min(p(0, 1), this.cols - this.col);
        const l = line();
        l.ch.splice(this.col, 0, ...new Array(n).fill(" "));
        l.at.splice(this.col, 0, ...new Array(n).fill(this._erased()));
        l.ch.length = this.cols; l.at.length = this.cols;
        this.wrapPending = false;
        this.dirty.add(this.row);
        return;
      }
      case "A": this.row = Math.max(this.row >= this.top ? this.top : 0, this.row - p(0, 1)); this.wrapPending = false; return;
      case "B": this.row = Math.min(this.row <= this.bottom ? this.bottom : this.rows - 1, this.row + p(0, 1)); this.wrapPending = false; return;
      case "C": case "a": this.col = Math.min(this.cols - 1, this.col + p(0, 1)); this.wrapPending = false; return;
      case "D": this.col = Math.max(0, this.col - p(0, 1)); this.wrapPending = false; return;
      case "E": this.row = Math.min(this.bottom, this.row + p(0, 1)); this.col = 0; this.wrapPending = false; return;
      case "F": this.row = Math.max(this.top, this.row - p(0, 1)); this.col = 0; this.wrapPending = false; return;
      case "G": case "`": this.col = Math.min(this.cols - 1, p(0, 1) - 1); this.wrapPending = false; return;
      case "H": case "f": this._moveTo(p(0, 1) - 1, p(1, 1) - 1); return;
      case "I": this._tab(p(0, 1)); return;
      case "J": {
        const mode = p0(0);
        if (mode === 0) { this._eraseCells(this.row, this.col, this.cols); this._eraseRows(this.row + 1, this.rows); }
        else if (mode === 1) { this._eraseRows(0, this.row); this._eraseCells(this.row, 0, this.col + 1); }
        else if (mode === 2) this._eraseRows(0, this.rows);
        else if (mode === 3) { this.scrollback = []; this.scrolled = 0; this.clearedScrollback = true; }
        this.wrapPending = false;
        return;
      }
      case "K": {
        const mode = p0(0);
        if (mode === 0) this._eraseCells(this.row, this.col, this.cols);
        else if (mode === 1) this._eraseCells(this.row, 0, this.col + 1);
        else if (mode === 2) this._eraseCells(this.row, 0, this.cols);
        this.wrapPending = false;
        return;
      }
      case "L": case "M": { // IL, DL: only inside the scrolling region
        if (this.row < this.top || this.row > this.bottom) return;
        const n = Math.min(p(0, 1), this.bottom - this.row + 1);
        for (let i = 0; i < n; i++) {
          if (final === "L") {
            this.lines.splice(this.bottom, 1);
            this.lines.splice(this.row, 0, blankRow(this.cols, this._erased()));
          } else {
            this.lines.splice(this.row, 1);
            this.lines.splice(this.bottom, 0, blankRow(this.cols, this._erased()));
          }
        }
        for (let r = this.row; r <= this.bottom; r++) this.dirty.add(r);
        this.col = 0;
        this.wrapPending = false;
        return;
      }
      case "P": { // DCH
        const n = Math.min(p(0, 1), this.cols - this.col);
        const l = line();
        l.ch.splice(this.col, n);
        l.at.splice(this.col, n);
        while (l.ch.length < this.cols) { l.ch.push(" "); l.at.push(this._erased()); }
        this.wrapPending = false;
        this.dirty.add(this.row);
        return;
      }
      case "S": this.scrollUp(p(0, 1)); return;
      case "T": this.scrollDown(p(0, 1)); return;
      case "X": this._eraseCells(this.row, this.col, this.col + p(0, 1)); this.wrapPending = false; return;
      case "Z": this._backTab(p(0, 1)); return;
      case "b": for (let i = 0, n = Math.min(p(0, 1), 65535); i < n; i++) this._print(this.lastChar, this.lastChar.codePointAt(0)); return;
      case "c": if (p0(0) === 0) this.onReply("\x1b[?62;22c"); return;
      case "d": this._moveTo(p(0, 1) - 1, this.col); return;
      case "e": this.row = Math.min(this.rows - 1, this.row + p(0, 1)); this.wrapPending = false; return;
      case "g": if (p0(0) === 3) this.tabs.clear(); else if (p0(0) === 0) this.tabs.delete(this.col); return;
      case "h": case "l": for (const g of groups) { if (g[0] === 4) this.insert = final === "h"; } return;
      case "m": this._sgr(groups); return;
      case "n":
        if (p0(0) === 5) this.onReply("\x1b[0n");
        else if (p0(0) === 6) this.onReply(`\x1b[${this.row + 1 - (this.origin ? this.top : 0)};${this.col + 1}R`);
        return;
      case "r": {
        const top = p(0, 1) - 1;
        const bottom = Math.min(this.rows, p(1, this.rows)) - 1;
        if (top < bottom) { this.top = top; this.bottom = bottom; this._home(); }
        return;
      }
      case "s": this._save(); return;
      case "u": this._restore(); return;
      case "t":
        if (p0(0) === 18) this.onReply(`\x1b[8;${this.rows};${this.cols}t`);
        return;
      default: return;
    }
  }

  _softReset() {
    this.cursorVisible = true; this.insert = false; this.origin = false; this.autowrap = true;
    this.appCursor = false; this.attr = PLAIN; this.top = 0; this.bottom = this.rows - 1;
    this.charsets = ["B", "B"]; this.shift = 0; this.saved = null; this.wrapPending = false;
  }

  _privateMode(mode, on) {
    switch (mode) {
      case 1: this.appCursor = on; return;
      case 6: this.origin = on; this._home(); return;
      case 7: this.autowrap = on; if (!on) this.wrapPending = false; return;
      case 25: this.cursorVisible = on; this.dirty.add(this.row); return;
      case 47: this._altScreen(on); return;
      case 1047: this._altScreen(on, { clear: !on }); return;
      case 1048: if (on) this._save(); else this._restore(); return;
      case 1049: this._altScreen(on, { saveCursor: true, clear: on }); return;
      case 2004: this.bracketedPaste = on; return;
      default: return; // the mouse, focus events, blinking: nothing to do
    }
  }

  _sgr(groups) {
    if (!groups.length) groups = [[0]];
    let flags = flagsOf(this.attr), fg = fgOf(this.attr), bg = bgOf(this.attr);
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const n = Number.isFinite(g[0]) ? g[0] : 0;
      // An extended colour: 38;5;n or 38;2;r;g;b, or the same with colons.
      const extended = () => {
        let kind, rest;
        if (g.length > 1) { kind = g[1]; rest = g.slice(2); if (kind === 2 && rest.length === 4) rest = rest.slice(1); }
        else {
          kind = groups[i + 1] ? groups[i + 1][0] : NaN;
          const take = kind === 5 ? 1 : kind === 2 ? 3 : 0;
          rest = groups.slice(i + 2, i + 2 + take).map((x) => x[0]);
          i += 1 + take;
        }
        if (kind === 5 && Number.isFinite(rest[0])) return Math.max(0, Math.min(255, rest[0]));
        if (kind === 2 && rest.length >= 3) return nearestColour(rest[0] || 0, rest[1] || 0, rest[2] || 0);
        return null;
      };
      if (n === 0) { flags = 0; fg = DEFAULT; bg = DEFAULT; }
      else if (n === 1) flags |= BOLD;
      else if (n === 2) flags |= DIM;
      else if (n === 3) flags |= ITALIC;
      else if (n === 4) flags = g[1] === 0 ? flags & ~UNDERLINE : flags | UNDERLINE;
      else if (n === 7) flags |= REVERSE;
      else if (n === 8) flags |= HIDDEN;
      else if (n === 9) flags |= STRIKE;
      else if (n === 21 || n === 22) flags &= ~(BOLD | DIM);
      else if (n === 23) flags &= ~ITALIC;
      else if (n === 24) flags &= ~UNDERLINE;
      else if (n === 27) flags &= ~REVERSE;
      else if (n === 28) flags &= ~HIDDEN;
      else if (n === 29) flags &= ~STRIKE;
      else if (n >= 30 && n <= 37) fg = n - 30;
      else if (n === 38) { const c = extended(); if (c !== null) fg = c; }
      else if (n === 39) fg = DEFAULT;
      else if (n >= 40 && n <= 47) bg = n - 40;
      else if (n === 48) { const c = extended(); if (c !== null) bg = c; }
      else if (n === 49) bg = DEFAULT;
      else if (n >= 90 && n <= 97) fg = n - 90 + 8;
      else if (n >= 100 && n <= 107) bg = n - 100 + 8;
    }
    this.attr = pack(flags, fg, bg);
  }

  /**
   * A new size. Rows that no longer fit above the cursor go to the
   * scrollback (as xterm does), the lines are cut or padded, the scrolling
   * region is the whole screen again.
   */
  resize(rows, cols) {
    rows = Math.max(1, rows | 0);
    cols = Math.max(2, cols | 0);
    if (rows === this.rows && cols === this.cols) return false;
    const fit = (lines, keepCursor) => {
      for (const line of lines) {
        if (cols < line.ch.length) { line.ch.length = cols; line.at.length = cols; if (line.ch[cols - 1] === "" ) line.ch[cols - 1] = " "; }
        while (line.ch.length < cols) { line.ch.push(" "); line.at.push(PLAIN); }
      }
      let shift = 0;
      if (rows < lines.length) {
        // Drop from the top what the cursor allows, then from the bottom.
        const fromTop = keepCursor ? Math.max(0, Math.min(lines.length - rows, this.row - rows + 1)) : 0;
        const gone = lines.splice(0, fromTop);
        shift = fromTop;
        if (keepCursor && !this.alt) { this.scrollback.push(...gone); this.scrolled += gone.length; }
        lines.length = rows;
      }
      while (lines.length < rows) lines.push(blankRow(cols));
      return shift;
    };
    const shift = fit(this.main, !this.alt);
    if (this.altLines) fit(this.altLines, this.alt);
    if (this.alt) this.row -= Math.max(0, this.row - rows + 1);
    else this.row -= shift;
    while (this.scrollback.length > this.maxScrollback) this.scrollback.shift();
    this.rows = rows;
    this.cols = cols;
    this.row = Math.max(0, Math.min(rows - 1, this.row));
    this.col = Math.max(0, Math.min(cols - 1, this.col));
    this.wrapPending = false;
    this.top = 0;
    this.bottom = rows - 1;
    this.tabs = this._tabStops(cols);
    this.dirty.clear();
    this._allDirty();
    return true;
  }

  /** A row's text, trailing blanks cut. */
  rowText(r, lines = this.lines) {
    return lines[r].ch.join("").replace(/\s+$/, "");
  }

  /**
   * The last row with anything on it, trailing blanks cut: where a shell's
   * prompt is when it waits ("" on a blank screen). Read from the model, so
   * it is current as soon as the bytes are written, drawn or not.
   */
  lastText() {
    for (let r = this.rows - 1; r >= 0; r--) {
      const text = this.rowText(r);
      if (text) return text;
    }
    return "";
  }

  /** The screen as text, one row a line: what the suite reads. */
  screenText() {
    return this.lines.map((_, r) => this.rowText(r)).join("\n").replace(/\n+$/, "");
  }
}

const escapeHtml = (text) => text.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));

/** The classes and style a cell's attribute draws with. */
export function attrStyle(attr) {
  const flags = flagsOf(attr);
  let fg = fgOf(attr), bg = bgOf(attr);
  // Bold brightens the first eight colours, as terminals do.
  if (flags & BOLD && fg < 8) fg += 8;
  if (flags & REVERSE) [fg, bg] = [bg, fg];
  const classes = [];
  const style = [];
  if (fg === DEFAULT) { if (flags & REVERSE) classes.push("fi"); }
  else if (fg < 16) classes.push(`f${fg}`);
  else style.push(`color:${xtermColour(fg)}`);
  if (bg === DEFAULT) { if (flags & REVERSE) classes.push("bi"); }
  else if (bg < 16) classes.push(`b${bg}`);
  else style.push(`background:${xtermColour(bg)}`);
  if (flags & BOLD) classes.push("sb");
  if (flags & DIM) classes.push("sd");
  if (flags & ITALIC) classes.push("si");
  if (flags & UNDERLINE) classes.push("su");
  if (flags & STRIKE) classes.push("ss");
  if (flags & HIDDEN) classes.push("sh");
  return { classes: classes.join(" "), style: style.join(";") };
}

/** The 256-colour palette's colours from 16 up: the 6x6x6 cube and the greys. */
export function xtermColour(n) {
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  const i = n - 16;
  const level = (x) => (x === 0 ? 0 : 55 + x * 40);
  return `rgb(${level(Math.floor(i / 36))},${level(Math.floor(i / 6) % 6)},${level(i % 6)})`;
}

/**
 * A row as markup: a span per run of one attribute, the cursor's cell its
 * own span. `cursor` is the column to mark, or -1.
 *
 * @param {{ch: string[], at: number[]}} row
 * @param {number} [cursor]
 */
export function rowHtml(row, cursor = -1) {
  let html = "";
  let run = "";
  let runAttr = null;
  const flush = () => {
    if (!run) return;
    if (runAttr === PLAIN) html += escapeHtml(run);
    else {
      const { classes, style } = attrStyle(runAttr);
      html += `<span${classes ? ` class="${classes}"` : ""}${style ? ` style="${style}"` : ""}>${escapeHtml(run)}</span>`;
    }
    run = "";
  };
  // Trailing blanks with no background are left off: the row is a div, and
  // the line is as long as what is on it.
  let end = row.ch.length;
  while (end > 0 && (row.ch[end - 1] === " " || row.ch[end - 1] === "") && bgOf(row.at[end - 1]) === DEFAULT &&
    !(flagsOf(row.at[end - 1]) & REVERSE) && end - 1 !== cursor) end--;
  for (let c = 0; c < end; c++) {
    const ch = row.ch[c];
    if (ch === "") continue; // the second half of a wide character
    if (c === cursor) {
      flush();
      const { classes, style } = attrStyle(row.at[c]);
      html += `<span class="cur${classes ? " " + classes : ""}"${style ? ` style="${style}"` : ""}>${escapeHtml(ch)}</span>`;
      runAttr = null;
      continue;
    }
    if (row.at[c] !== runAttr) { flush(); runAttr = row.at[c]; }
    run += ch;
  }
  flush();
  return html;
}
