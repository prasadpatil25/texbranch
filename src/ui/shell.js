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
import { keyToBytes, textToBytes, pasteNeedsConfirming, macOptionTypes } from "./keyboard.js";

const STYLE_ID = "shellview-style";

/** A Mac's Option types characters (keyToBytes()'s macOption); read once. */
const MAC_OPTION = macOptionTypes();

/**
 * The shell's colours in each page theme. A terminal's programs choose their
 * colours expecting a dark ground, so the light scheme is not the dark one
 * inverted: "white" text (7, 15) is a dark grey there and "yellow" (3, 11) a
 * dark amber, as light terminal themes do, and every background is a light
 * tint the default text reads on. Each foreground passes 4.5:1 on the ground,
 * and the default text on each background (src/test-ui-screen.mjs checks
 * both; tools/contrast.mjs measures the page). `on` is the text colour forced
 * over the backgrounds that need it (the dark scheme's light ones).
 */
export const PALETTES = {
  light: {
    bg: "#F7F9F8", fg: "#1D2623", back: "#3D4946", ring: "#5F6B67", note: "#E3E9E7", focus: "#1F7A63",
    f: ["#3A4542", "#B3261E", "#1E7234", "#755700", "#1F5BB8", "#8A3399", "#0F6A6C", "#4D5956",
      "#5A6663", "#9E2A1E", "#18642C", "#664C00", "#1A4FA3", "#762B84", "#0B5D5F", "#2A3330"],
    b: ["#D2D9D6", "#F7DAD6", "#D6EDDA", "#F1E6C2", "#D9E4F7", "#EFDDF3", "#D2ECEB", "#E1E6E4",
      "#C9D1CE", "#F5CEC8", "#C8E7CE", "#EEDFAF", "#C9DAF5", "#E7CEEE", "#C3E8E7", "#FFFFFF"],
    on: {}
  },
  dark: {
    bg: "#0F1715", fg: "#DCE5E2", back: "#C3CEC9", ring: "#8FA39D", note: "#1D2A26", focus: "#55C4A6",
    f: ["#8A9793", "#F08A7A", "#86D391", "#E3C26B", "#8DB2F2", "#D89BE3", "#74D1D2", "#C9D2CF",
      "#A0ACA9", "#FFA697", "#A2E8AB", "#F5DA8A", "#AFC9FF", "#EBB8F4", "#9BE8E8", "#F2F6F5"],
    b: ["#000000", "#8E3B2F", "#2C6537", "#6E5A1C", "#2D4E8C", "#6E3A7A", "#22615F", "#B8C2BF",
      "#3A4542", "#9C4238", "#2E6B3A", "#6E5D18", "#3A5EA0", "#824790", "#23686A", "#E8EEEC"],
    on: { 7: "#0F1715", 15: "#0F1715" }
  }
};

function variables(p) {
  const out = [`--sh-bg:${p.bg}`, `--sh-fg:${p.fg}`, `--sh-back:${p.back}`, `--sh-ring:${p.ring}`,
    `--sh-note:${p.note}`, `--sh-focus:${p.focus}`];
  p.f.forEach((c, i) => out.push(`--sh-f${i}:${c}`));
  p.b.forEach((c, i) => out.push(`--sh-b${i}:${c}`));
  return out.join(";");
}

// The dark scheme where the pages are dark: the same rules as their own
// (editor.html, tex.html): data-theme="dark", or the system's dark with no
// light chosen. Only variables change, so no rule's order or weight moves.
function themed(selector, p) {
  const on = Object.entries(p.on).map(([i, c]) => `${selector} .shellview .b${i} { color: ${c}; }`).join("\n");
  return `${selector} .shellview { ${variables(p)}; }
${on}`;
}

const CSS = `
.shellview { ${variables(PALETTES.light)}; }
${themed(":root[data-theme=\"dark\"]", PALETTES.dark)}
@media (prefers-color-scheme: dark) {
${themed(":root:not([data-theme=\"light\"])", PALETTES.dark)}
}
.shellview { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; position: relative;
  padding: 6px 10px; background: var(--sh-bg); color: var(--sh-fg); outline: none; cursor: text;
  font: 12.5px/18px "IBM Plex Mono", ui-monospace, Consolas, monospace; white-space: pre; }
.shellview:focus-visible { box-shadow: inset 0 0 0 2px var(--sh-focus); }
.shellview .sh-row { height: 18px; overflow: hidden; }
.shellview .sh-back .sh-row { color: var(--sh-back); }
.shellview .sh-probe { position: absolute; visibility: hidden; left: 0; top: 0; }
.shellview .cur { background: var(--sh-fg); color: var(--sh-bg); }
.shellview:not(:focus) .cur { background: transparent; color: inherit; box-shadow: inset 0 0 0 1px var(--sh-ring); }
.shellview .sh-hidecur .cur { background: transparent; color: inherit; box-shadow: none; }
.shellview .sh-note { position: sticky; bottom: 0; margin-top: 8px; padding: 6px 10px; border-radius: 4px;
  background: var(--sh-note); color: var(--sh-fg); font-family: "IBM Plex Sans", system-ui, sans-serif; white-space: normal; }
.shellview .sh-note[hidden] { display: none; }
${Array.from({ length: 16 }, (_, i) => `.shellview .f${i} { color: var(--sh-f${i}); }`).join("\n")}
.shellview .fi { color: var(--sh-bg); } .shellview .bi { background: var(--sh-fg); }
${Array.from({ length: 16 }, (_, i) => `.shellview .b${i} { background: var(--sh-b${i}); }`).join("\n")}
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
  constructor(container, { send, onResize = () => {}, onKey = () => {}, onCommand = () => {}, confirmPaste, scrollback = 1000 }) {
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
    // The pane's height less the grid's whole rows. Below the grid, as a
    // terminal leaves it: above, it showed the last few pixels of the line
    // before the screen, which after `clear` was old output over the prompt.
    this.spare = doc.createElement("div");
    this.spare.className = "sh-spare";
    this.spare.setAttribute("aria-hidden", "true");
    this.probe = doc.createElement("span");
    this.probe.className = "sh-probe";
    this.probe.textContent = "0123456789".repeat(4);
    this.note = doc.createElement("div");
    this.note.className = "sh-note";
    this.note.hidden = true;
    this.el.append(this.probe, this.back, this.grid, this.spare, this.note);
    container.appendChild(this.el);

    this.screen = new Screen({ rows: 24, cols: 80, scrollback, onCommand, onReply: (text) => this.send(this.encoder.encode(text)) });
    this.rowNodes = [];
    this.cursorAt = -1;
    this.frame = 0;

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

  /**
   * Bytes from the far side: read into the screen now, drawn at the next
   * frame. Read at the frame, a hidden tab (which has none) read nothing
   * until it was shown again: a program's beep or an install's end waited
   * for the reader to come back, and the page's own test of the prompt saw
   * the screen as it last was.
   */
  write(bytes) {
    this.screen.write(bytes);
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

  /** The panel's Clear: the scrollback goes, the cursor's line to the top (Screen.clear()). */
  clear() {
    this._render();
    this.screen.clear();
    this._render();
    this.el.scrollTop = 0;
  }

  /** A new machine: a blank screen, the scrollback kept. */
  reset() {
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
    this.spare.style.height = `${Math.max(0, Math.floor(height - padY - rows * line))}px`;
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
    // A keydown with no key (Chrome's autofill sends some) is no keystroke.
    if (event.isComposing || typeof event.key !== "string" || !event.key) return;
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
    // Shift+PageUp and Shift+PageDown scroll the view's own history, as a
    // terminal's do; on the second screen there is none, and the program has them.
    if (event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
        (key === "PageUp" || key === "PageDown") && !this.screen.alt) {
      event.preventDefault();
      const page = Math.max(18, this.el.clientHeight - 18);   // a screen less a row, the rows 18 px
      this.el.scrollTop += key === "PageUp" ? -page : page;
      return;
    }
    const bytes = keyToBytes(event, {
      appCursor: this.screen.appCursor, fullScreen: this.screen.alt, macOption: MAC_OPTION
    });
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
