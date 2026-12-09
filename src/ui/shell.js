// The terminal panel's shell, on the page: a Screen (screen.js) drawn into a
// node, the keys sent as a terminal sends them (keyboard.js), and the size
// the pane leaves for it.
//
// It is a view and nothing else. Where the bytes come from and go to is the
// caller's (app/tex.js hands it the machine's second serial port); what
// happens to a key is the far side's: the tty echoes, the shell edits the
// line, vi draws. So nothing typed is drawn here until it comes back.
//
// The grid is a div a row, each row's markup rebuilt only when the screen
// says it changed (or the cursor came or left), once an animation frame
// however many bytes arrived. Lines that scroll off the top of the shell's
// screen are kept above it as rows of their own, which the pane scrolls
// through as any page does; the second screen (vi, less) shows no scrollback,
// as a terminal's does not. Text is real text, so the browser selects and
// copies it.
//
// Copy and paste keep the browser's keys where a terminal can: Ctrl+C copies
// when something is selected and is the interrupt otherwise, Ctrl+Shift+C
// copies always, Ctrl+V and Ctrl+Shift+V paste. A paste of several lines is
// asked about first unless the program said it takes pastes as pastes
// (bracketed paste, which it then reads as one).

import { Screen, rowHtml } from "./screen.js";
import { keyToBytes, textToBytes, pasteNeedsConfirming } from "./keyboard.js";

const STYLE_ID = "shellview-style";
// One colour scheme for both page themes: a terminal's programs choose their
// colours against a dark ground, and each of these passes 4.5:1 on it
// (tools/contrast.mjs, through the smoke tests).
const CSS = `
.shellview { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; position: relative;
  padding: 6px 10px; background: #0F1715; color: #DCE5E2; outline: none; cursor: text;
  font: 12.5px/18px "IBM Plex Mono", ui-monospace, Consolas, monospace; white-space: pre; }
.shellview:focus-visible { box-shadow: inset 0 0 0 2px #55C4A6; }
.shellview .sh-row { height: 18px; overflow: hidden; }
.shellview .sh-back .sh-row { color: #C3CEC9; }
.shellview .sh-probe { position: absolute; visibility: hidden; left: 0; top: 0; }
.shellview .cur { background: #DCE5E2; color: #0F1715; }
.shellview:not(:focus) .cur { background: transparent; color: inherit; box-shadow: inset 0 0 0 1px #8FA39D; }
.shellview .sh-hidecur .cur { background: transparent; color: inherit; box-shadow: none; }
.shellview .sh-note { position: sticky; bottom: 0; margin-top: 8px; padding: 6px 10px; border-radius: 4px;
  background: #1D2A26; color: #DCE5E2; font-family: "IBM Plex Sans", system-ui, sans-serif; white-space: normal; }
.shellview .sh-note[hidden] { display: none; }
.shellview .f0 { color: #8A9793; } .shellview .f1 { color: #F08A7A; } .shellview .f2 { color: #86D391; }
.shellview .f3 { color: #E3C26B; } .shellview .f4 { color: #8DB2F2; } .shellview .f5 { color: #D89BE3; }
.shellview .f6 { color: #74D1D2; } .shellview .f7 { color: #C9D2CF; } .shellview .f8 { color: #A0ACA9; }
.shellview .f9 { color: #FFA697; } .shellview .f10 { color: #A2E8AB; } .shellview .f11 { color: #F5DA8A; }
.shellview .f12 { color: #AFC9FF; } .shellview .f13 { color: #EBB8F4; } .shellview .f14 { color: #9BE8E8; }
.shellview .f15 { color: #F2F6F5; } .shellview .fi { color: #0F1715; } .shellview .bi { background: #DCE5E2; }
.shellview .b0 { background: #000000; } .shellview .b1 { background: #8E3B2F; } .shellview .b2 { background: #2C6537; }
.shellview .b3 { background: #6E5A1C; } .shellview .b4 { background: #2D4E8C; } .shellview .b5 { background: #6E3A7A; }
.shellview .b6 { background: #22615F; } .shellview .b7 { background: #B8C2BF; color: #0F1715; } .shellview .b8 { background: #3A4542; }
.shellview .b9 { background: #9C4238; } .shellview .b10 { background: #2E6B3A; } .shellview .b11 { background: #6E5D18; }
.shellview .b12 { background: #3A5EA0; } .shellview .b13 { background: #824790; } .shellview .b14 { background: #23686A; }
.shellview .b15 { background: #E8EEEC; color: #0F1715; }
.shellview .sb { font-weight: 600; } .shellview .sd { opacity: .75; } .shellview .si { font-style: italic; }
.shellview .su { text-decoration: underline; } .shellview .ss { text-decoration: line-through; }
.shellview .su.ss { text-decoration: underline line-through; } .shellview .sh { visibility: hidden; }
`;

function addStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.appendChild(style);
}

export class ShellView {
  /**
   * @param {Element} container where the view goes (appended)
   * @param {Object} options
   * @param {(bytes: Uint8Array) => void} options.send keys and answers, to the far side
   * @param {(rows: number, cols: number) => void} [options.onResize] the grid's new size
   * @param {(event: KeyboardEvent) => boolean|void} [options.onKey] a key before it is sent;
   *   true keeps it from being sent (the page starts the machine on one)
   * @param {(text: string) => boolean} [options.confirmPaste] whether a paste of several lines goes
   * @param {number} [options.scrollback]
   */
  constructor(container, { send, onResize = () => {}, onKey = () => {}, confirmPaste, scrollback = 1000 }) {
    const doc = container.ownerDocument;
    addStyle(doc);
    this.doc = doc;
    this.send = send;
    this.onResize = onResize;
    this.onKey = onKey;
    this.confirmPaste = confirmPaste || ((text) => {
      const lines = text.split(/\r\n|\n|\r/).length;
      return doc.defaultView.confirm(`Paste ${lines} lines into the shell? Each line runs as it arrives.`);
    });
    this.maxBack = scrollback;
    this.encoder = new TextEncoder();

    this.el = doc.createElement("div");
    this.el.className = "shellview";
    this.el.id = "shellView";
    this.el.tabIndex = 0;
    this.el.setAttribute("role", "textbox");
    this.el.setAttribute("aria-multiline", "true");
    this.el.setAttribute("aria-label", "Shell in the machine");
    this.back = doc.createElement("div");
    this.back.className = "sh-back";
    this.grid = doc.createElement("div");
    this.grid.className = "sh-grid";
    this.probe = doc.createElement("span");
    this.probe.className = "sh-probe";
    this.probe.textContent = "0123456789".repeat(4);
    this.note = doc.createElement("div");
    this.note.className = "sh-note";
    this.note.hidden = true;
    this.el.append(this.probe, this.back, this.grid, this.note);
    container.appendChild(this.el);

    this.screen = new Screen({ rows: 24, cols: 80, scrollback, onReply: (text) => this.send(this.encoder.encode(text)) });
    this.rowNodes = [];
    this.cursorAt = -1;
    this.frame = 0;
    this.pending = [];

    this.el.addEventListener("keydown", (event) => this._key(event));
    this.el.addEventListener("paste", (event) => this._paste(event));
    this.el.addEventListener("focus", () => this._cursorRows());
    this.el.addEventListener("blur", () => this._cursorRows());
    const View = doc.defaultView;
    if (View && View.ResizeObserver) {
      this.observer = new View.ResizeObserver(() => {
        // Not inside the observer's own callback: a fit changes what it observes.
        View.requestAnimationFrame(() => this.fit());
      });
      this.observer.observe(this.el);
    }
    this._rows();
    this.fit();
  }

  /** Bytes from the far side; drawn at the next frame. */
  write(bytes) {
    this.pending.push(bytes);
    this._schedule();
  }

  /** A line of the page's own, not the far side's (the shell ended, the machine stopped). */
  say(text) {
    this.write(this.encoder.encode(`\r\n\x1b[2m${text}\x1b[0m\r\n`));
  }

  /** A notice over the grid, or none. */
  notice(text) {
    this.note.textContent = text || "";
    this.note.hidden = !text;
  }

  /** A new machine: a blank screen, the scrollback kept. */
  reset() {
    this.pending = [];
    this.screen.reset();
    this._schedule();
  }

  focus() {
    this.el.focus({ preventScroll: true });
  }

  get size() {
    return { rows: this.screen.rows, cols: this.screen.cols };
  }

  /** The grid the pane has room for; told on when it changed. */
  fit() {
    const width = this.el.clientWidth;
    const height = this.el.clientHeight;
    if (!width || !height) return false; // hidden: the size it had stands
    const style = this.doc.defaultView.getComputedStyle(this.el);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const cell = this.probe.getBoundingClientRect().width / this.probe.textContent.length || 7.5;
    const line = parseFloat(style.lineHeight) || 18;
    const cols = Math.max(20, Math.floor((width - padX - 2) / cell));
    const rows = Math.max(4, Math.floor((height - padY) / line));
    if (!this.screen.resize(rows, cols)) return false;
    this._rows();
    this._render();
    this.onResize(rows, cols);
    return true;
  }

  _rows() {
    while (this.rowNodes.length < this.screen.rows) {
      const node = this.doc.createElement("div");
      node.className = "sh-row";
      this.grid.appendChild(node);
      this.rowNodes.push(node);
    }
    while (this.rowNodes.length > this.screen.rows) this.grid.removeChild(this.rowNodes.pop());
  }

  _schedule() {
    if (this.frame) return;
    const View = this.doc.defaultView;
    this.frame = View.requestAnimationFrame(() => { this.frame = 0; this._render(); });
  }

  _cursorRows() {
    if (this.cursorAt >= 0) this.screen.dirty.add(this.cursorAt);
    this.screen.dirty.add(this.screen.row);
    this._schedule();
  }

  _render() {
    const s = this.screen;
    const stick = this.el.scrollTop + this.el.clientHeight >= this.el.scrollHeight - 4;
    for (const bytes of this.pending.splice(0)) s.write(bytes);
    if (s.clearedScrollback) { this.back.textContent = ""; s.clearedScrollback = false; }
    if (s.scrolled) {
      const lines = s.scrollback.slice(-Math.min(s.scrolled, s.scrollback.length));
      for (const line of lines) {
        const node = this.doc.createElement("div");
        node.className = "sh-row";
        node.innerHTML = rowHtml(line);
        this.back.appendChild(node);
      }
      s.scrolled = 0;
      while (this.back.childElementCount > this.maxBack) this.back.removeChild(this.back.firstChild);
    }
    this.back.hidden = s.alt;
    this._rows();
    // The cursor's old row and new one are drawn again even when nothing in
    // them changed: placing the cursor marks no cell.
    if (this.cursorAt >= 0 && this.cursorAt < s.rows) s.dirty.add(this.cursorAt);
    s.dirty.add(s.row);
    this.grid.classList.toggle("sh-hidecur", !s.cursorVisible);
    for (const r of s.dirty) {
      if (r >= s.rows) continue;
      this.rowNodes[r].innerHTML = rowHtml(s.lines[r], r === s.row ? s.col : -1);
    }
    s.dirty.clear();
    this.cursorAt = s.row;
    if (stick) this.el.scrollTop = this.el.scrollHeight;
  }

  _selection() {
    const selection = this.doc.getSelection();
    if (!selection || selection.isCollapsed) return "";
    return this.el.contains(selection.anchorNode) ? selection.toString() : "";
  }

  _key(event) {
    if (event.isComposing) return;
    const key = event.key;
    const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
    // Copy: Ctrl+Shift+C always, Ctrl+C when there is a selection.
    if (ctrl && (key === "C" || (key === "c" && event.shiftKey))) {
      event.preventDefault();
      const text = this._selection();
      if (text && this.doc.defaultView.navigator.clipboard) this.doc.defaultView.navigator.clipboard.writeText(text).catch(() => {});
      return;
    }
    if (ctrl && key === "c" && this._selection()) return;
    // Paste: the browser's paste event follows, and _paste() sends it.
    if (ctrl && (key === "v" || key === "V")) return;
    if (this.onKey(event) === true) { event.preventDefault(); return; }
    const bytes = keyToBytes(event, { appCursor: this.screen.appCursor });
    if (!bytes) return;
    event.preventDefault();
    this.send(Uint8Array.from(bytes));
    this.el.scrollTop = this.el.scrollHeight;
  }

  _paste(event) {
    event.preventDefault();
    const text = event.clipboardData ? event.clipboardData.getData("text") : "";
    if (!text) return;
    if (this.screen.bracketedPaste) {
      // The program reads a paste as one, and runs none of it as it arrives.
      this.send(Uint8Array.from([...this.encoder.encode("\x1b[200~"), ...textToBytes(text.replace(/\x1b\[201~/g, "")), ...this.encoder.encode("\x1b[201~")]));
      return;
    }
    if (pasteNeedsConfirming(text) && !this.confirmPaste(text)) return;
    this.send(Uint8Array.from(textToBytes(text)));
  }

  dispose() {
    if (this.observer) this.observer.disconnect();
    if (this.frame) this.doc.defaultView.cancelAnimationFrame(this.frame);
    this.el.remove();
  }
}
