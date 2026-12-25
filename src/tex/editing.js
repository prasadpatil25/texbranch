// The editor's bookkeeping, apart from the editor.
//
// The page keeps one CodeMirror view and moves files through it, saves on a
// debounce, and remembers which paths still owe the branch a commit. Each of
// those had a race or a leak that a browser test would have to stage with
// timers, so the decisions live here as plain objects the suites can drive:
//
// - a save that finished while the user kept typing marked the buffer clean,
//   and the keystrokes typed during the write were never written (SaveGate);
// - a project commit cleared the whole dirty set after its round trip,
//   dropping paths saved while it was in flight (DirtyPaths);
// - one shared editor history meant Ctrl+Z after switching files put the
//   previous file's text into this one (Buffers);
// - an image opened as text, and a keystroke saved the replacement characters
//   over it (isBinary);
// - every error went into the open file's gutter, so line 40 of an included
//   chapter was drawn on line 40 of main.tex (placeDiagnostics);
// - a file the compile or the terminal wrote never reached the project lane,
//   because only the editor's own saves were counted (guestChanges).

import { safePath } from "./files.js";
import { isBuildOutput, isTreePath } from "./project.js";
import { collapseRepeats } from "./log.js";
import { hintFor, RUNAWAY } from "./hints.js";

/**
 * Whether a save left the buffer clean. Every edit bumps a revision; a save
 * records the revision it wrote, and only a save whose revision is still the
 * current one may call the buffer saved.
 */
export class SaveGate {
  constructor() { this.revision = 0; }
  /** An edit happened. */
  edit() { this.revision++; }
  /** A save is about to read the buffer; the token is what it wrote. */
  begin() { return this.revision; }
  /** Whether nothing was typed between begin() and now. */
  clean(token) { return token === this.revision; }
}

/**
 * The paths that owe the branch a commit, each with the generation of its
 * latest save. A commit reads the files, pushes, and then settles only the
 * generations it read: a path saved again during the push stays owed.
 */
export class DirtyPaths {
  constructor() { this._gen = 0; this._paths = new Map(); }
  mark(path) { this._paths.set(path, ++this._gen); }
  has(path) { return this._paths.has(path); }
  get size() { return this._paths.size; }
  [Symbol.iterator]() { return this._paths.keys(); }
  /** What a commit is about to carry, frozen. */
  snapshot() { return new Map(this._paths); }
  /** The commit landed: forget what it carried, unless saved again since. */
  settle(snapshot) {
    for (const [path, gen] of snapshot) {
      if (this._paths.get(path) === gen) this._paths.delete(path);
    }
  }
}

/**
 * One editor state per file, so history, selection and scroll belong to the
 * file they were made in. A cached state is reused only while its text is
 * still what the disk holds: a compile, a pull, an upload or the terminal can
 * change a file behind the editor, and undoing onto bytes that are gone would
 * be the same bug in a new place.
 */
export class Buffers {
  /** @param {{textOf: (state: any) => string}} options */
  constructor({ textOf }) { this._textOf = textOf; this._states = new Map(); }
  /** The cached state for `path` if it still matches `text`, else null. */
  take(path, text) {
    const cached = this._states.get(path);
    if (cached === undefined) return null;
    if (this._textOf(cached) === text) return cached;
    this._states.delete(path);
    return null;
  }
  put(path, state) { this._states.set(path, state); }
  drop(path) { this._states.delete(path); }
  /** A renamed file keeps its history under the new name. */
  move(from, to) {
    if (!this._states.has(from)) return;
    this._states.set(to, this._states.get(from));
    this._states.delete(from);
  }
  clear() { this._states.clear(); }
}

/**
 * The last bytes the page read or wrote of each project file, so a file can
 * be opened while the guest is busy.
 *
 * Every read goes through the guest's console, one command at a time, and a
 * compile pass is one command: a file clicked during a compile did not open
 * until the pass ended -- tens of seconds, minutes on a long document -- and
 * looked like a click that did nothing. A copy opens at once; the page reads
 * the disk again once the guest is free and follows it if it moved.
 *
 * A copy is tied to the scan (files.scan(): size and nanosecond mtime) that
 * last vouched for it. One written or read since the last scan has none yet
 * and takes the next scan's; one whose file that scan shows changed is
 * dropped, as is one whose file is gone. So a compile, the terminal or a
 * restore that rewrote a file invalidates its copy at the scan that follows
 * them, and a write of the page's own between two scans (a save) is adopted.
 * A copy can still be stale until that scan -- the reason the page reads the
 * disk again after opening one. Kept within `limit` bytes, the least
 * recently used dropped first.
 */
export class FileCopies {
  constructor({ limit = 64 * 1048576 } = {}) {
    this.limit = limit;
    this._copies = new Map();   // path -> { bytes, signature }, oldest use first
    this._bytes = 0;
  }

  /** @param {string} path @param {Uint8Array} bytes @param {string|null} [signature] the scan's, if it vouches for these bytes */
  put(path, bytes, signature = null) {
    this.drop(path);
    if (bytes.length > this.limit) return;
    this._copies.set(path, { bytes, signature });
    this._bytes += bytes.length;
    for (const [oldest, copy] of this._copies) {
      if (this._bytes <= this.limit) break;
      this._copies.delete(oldest);
      this._bytes -= copy.bytes.length;
    }
  }

  /** The copy's bytes, or undefined. */
  get(path) {
    const copy = this._copies.get(path);
    if (!copy) return undefined;
    this._copies.delete(path);
    this._copies.set(path, copy);
    return copy.bytes;
  }

  drop(path) {
    const copy = this._copies.get(path);
    if (!copy) return;
    this._copies.delete(path);
    this._bytes -= copy.bytes.length;
  }

  /** A renamed file keeps its copy under the new name. */
  move(from, to) {
    const copy = this._copies.get(from);
    if (!copy) return;
    this.drop(from);
    this.drop(to);
    this._copies.set(to, copy);
    this._bytes += copy.bytes.length;
  }

  /** @param {Map<string, string>} scan path -> signature, from files.scan() */
  scanned(scan) {
    for (const [path, copy] of [...this._copies]) {
      const signature = scan.get(path);
      if (signature === undefined) this.drop(path);
      else if (copy.signature === null) copy.signature = signature;
      else if (copy.signature !== signature) this.drop(path);
    }
  }

  clear() { this._copies.clear(); this._bytes = 0; }

  get size() { return this._copies.size; }
}

/**
 * Edits a queued save could not put on the disk, kept in memory until a later
 * write or a project commit carries them.
 *
 * The page saves a file behind a holder (a compile, a sync) by queueing the
 * write; the editor is already showing the next file and the buffer's own
 * state belongs to the old one. If that write fails, dropping the bytes left
 * the edits nowhere: reopening the file read the disk's older text, and
 * Buffers.take then discarded the modified buffer because its text no longer
 * matched the disk. Keeping the bytes here lets the next open show them (and
 * mark the buffer dirty) and lets readProjectChanges() hand them to the
 * project lane without waiting for the file to be opened again.
 */
export class PendingSaves {
  constructor() { this._saves = new Map(); }
  put(path, bytes) {
    if (!(bytes instanceof Uint8Array)) throw new Error("a pending save holds bytes");
    this._saves.set(path, bytes);
  }
  get(path) { return this._saves.get(path); }
  has(path) { return this._saves.has(path); }
  drop(path) { this._saves.delete(path); }
  /** A renamed file keeps its unsaved bytes under the new name. */
  move(from, to) {
    if (!this._saves.has(from)) return;
    this._saves.set(to, this._saves.get(from));
    this._saves.delete(from);
  }
  /** What a push is about to carry, frozen, like DirtyPaths.snapshot(). */
  snapshot() { return new Map(this._saves); }
  clear() { this._saves.clear(); }
  get size() { return this._saves.size; }
}

/** Extensions that are never text, whatever the bytes look like. */
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "tif", "tiff", "webp", "ico", "pdf",
  "zip", "gz", "tgz", "bz2", "xz", "7z", "tar", "ttf", "otf", "woff", "woff2",
  "pfb", "tfm", "vf", "dvi", "xdv", "fmt", "mp3", "mp4", "wav", "ogg", "doc",
  "docx", "xls", "xlsx", "ppt", "pptx", "odt"
]);

const SNIFF_BYTES = 8192;

/**
 * Whether a file must not be opened in a text editor. By extension first
 * (a PDF is mostly ASCII and would pass a sniff), then by content: a NUL in
 * the first 8 KB, or bytes that are not UTF-8. Saving a decoded binary writes
 * U+FFFD where the undecodable bytes were, which is a destroyed file.
 */
export function isBinary(path, bytes) {
  const dot = path.lastIndexOf(".");
  if (dot > path.lastIndexOf("/") && BINARY_EXTENSIONS.has(path.slice(dot + 1).toLowerCase())) {
    return true;
  }
  const head = bytes.subarray(0, SNIFF_BYTES);
  if (head.includes(0)) return true;
  try {
    // stream: a multi-byte character cut by the sniff window is not an error.
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: head.length < bytes.length });
    return false;
  } catch {
    return true;
  }
}

/**
 * The project file a log names, or null for a file outside the project
 * (a class, a package, texmf). The log strips `./`; the chroot's cwd is
 * /project, so an absolute path under it is a project path too.
 */
export function projectFile(name, files) {
  if (!name) return null;
  const norm = name.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/project\//, "");
  return files.includes(norm) ? norm : null;
}

/**
 * What a compile reported, as the panel and the log view list it: errors
 * (each with its hint, src/tex/hints.js), warnings, and info -- overfull and
 * underfull boxes, which are layout to look at, not faults, and which
 * Overleaf lists apart for the same reason: counted as warnings, a thesis's
 * dozens of boxes buried the one undefined reference. A rerun request is the
 * chain's business and the undefined summary repeats the warnings that name
 * each reference, so neither is listed. A cascade -- an error a character at
 * a time -- is one entry with a count (collapseRepeats()).
 *
 * An error whose cause is elsewhere in its file -- an argument never closed,
 * which TeX reports where the file ended -- is placed at the cause when the
 * file's text is at hand (`sources`, diagnosticSources()): the jump and the
 * gutter go to the brace, not to `\end{document}`.
 *
 * @param {{errors: Array<Object>, warnings: Array<Object>}} log from log.js parse()
 * @param {{main?: string|null, sources?: Map<string, string>}} [context] the compiled
 *   document, and the text of the files diagnosticSources() named
 * @returns {Array<{severity: "error"|"warning"|"info", message: string, file: string|null,
 *   line: number|null, count: number, hint?: string, add?: string, excerpt?: string}>}
 */
export function listDiagnostics(log, { main = null, sources = new Map() } = {}) {
  const items = [];
  for (const error of log.errors || []) {
    // A package error whose first line ends at its colon (fontspec's) says
    // what went wrong in its `(name)` lines: the first sentence of them.
    const message = /:\s*$/.test(error.message) && error.more
      ? `${error.message.trim()} ${error.more.split(/(?<=[.;])\s/)[0].replace(/;$/, ".")}`
      : error.message;
    const where = sourceFileOf(error, main);
    const hint = hintFor(error, log, { source: where != null ? sources.get(where) ?? null : null });
    if (hint && hint.line && where != null) {
      items.push({ severity: "error", line: hint.line, file: error.file, message,
                   hint: hint.text, ...(error.excerpt ? { excerpt: error.excerpt } : {}) });
      continue;
    }
    items.push({ severity: "error", line: error.line, file: error.file, message,
                 ...(hint ? { hint: hint.text, ...(hint.add ? { add: hint.add } : {}) } : {}),
                 ...(error.excerpt ? { excerpt: error.excerpt } : {}) });
  }
  for (const warning of log.warnings || []) {
    if (warning.kind === "rerun" || warning.kind === "undefined") continue;
    const severity = warning.kind === "overfull" || warning.kind === "underfull" ? "info" : "warning";
    items.push({ severity, line: warning.line, file: warning.file, message: warning.message,
                 ...(warning.excerpt ? { excerpt: warning.excerpt } : {}) });
  }
  // A collapsed entry keeps its first one's excerpt: the repeats say the same.
  return collapseRepeats(items);
}

/** The file an error that needs its source is in: its own, else the compiled document. */
function sourceFileOf(error, main) {
  if (!RUNAWAY.test(String(error.message || ""))) return null;
  const own = error.file ? String(error.file).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/project\//, "") : null;
  return own || main || null;
}

/**
 * The files listDiagnostics() wants the text of for this log: only those of
 * errors whose cause is elsewhere in the file (an argument never closed).
 * Usually none, so a compile that went well reads nothing more.
 */
export function diagnosticSources(log, main = null) {
  const wanted = new Set();
  for (const error of log.errors || []) {
    const path = sourceFileOf(error, main);
    if (path) wanted.add(path);
  }
  return [...wanted];
}

/**
 * How many entries of each level a list holds, repeats counted once: what
 * the log view's tabs say.
 */
export function diagnosticCounts(items) {
  const counts = { all: items.length, error: 0, warning: 0, info: 0 };
  for (const item of items) counts[item.severity] = (counts[item.severity] || 0) + 1;
  return counts;
}

/**
 * The diagnostics that belong in the open file's gutter.
 *
 * A message whose file is a project file goes to that file, at its line. A
 * message with no file goes to the compiled document, at its line -- that is
 * where TeX was reading when the stack was empty. A message about a file
 * outside the project (a .sty) is shown on the compiled document without a
 * line: its line number counts lines of the package, not of anything here.
 *
 * @param {Array<{severity: string, message: string, file: string|null, line: number|null, hint?: string}>} items
 * @param {{open: string|null, main: string, files: string[]}} where
 * @returns {Array<{severity: string, message: string, line: number|null, hint?: string}>}
 */
export function placeDiagnostics(items, { open, main, files }) {
  if (!open) return [];
  const placed = [];
  // A hint (src/tex/hints.js) rides along for the gutter's tooltip.
  const hint = (item) => (item.hint ? { hint: item.hint } : {});
  for (const item of items) {
    const file = projectFile(item.file, files);
    if (file) {
      if (file === open) placed.push({ severity: item.severity, message: item.message, line: item.line, ...hint(item) });
    } else if (open === main) {
      placed.push({ severity: item.severity, message: item.message, line: item.file ? null : item.line, ...hint(item) });
    }
  }
  return placed;
}

/**
 * Make an edit in a CodeMirror view the way a key would: false, and nothing
 * done, when the editor takes none. Its read-only state (the machine
 * starting) stops the keyboard and the editor's own commands but not a
 * dispatch, and its change filter (the machine stopping) drops a dispatch's
 * changes without a word; either way the caller must not go on as if the
 * text had changed.
 */
export function applyEdit(view, spec) {
  if (view.state.readOnly) return false;
  const before = view.state.doc;
  view.dispatch(spec);
  return view.state.doc !== before;
}

/** Files a preview can show in place of the editor, by extension. */
const PREVIEW_TYPES = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["gif", "image/gif"], ["webp", "image/webp"], ["bmp", "image/bmp"],
  ["pdf", "application/pdf"]
]);

/**
 * How a binary file is shown: as an image (with its type, for the Blob), as
 * a PDF (first page through pdf.js -- figures are often PDFs), or not at all.
 *
 * @returns {{kind: "image"|"pdf", type: string}|null}
 */
export function previewKind(path) {
  const dot = path.lastIndexOf(".");
  if (dot <= path.lastIndexOf("/")) return null;
  const type = PREVIEW_TYPES.get(path.slice(dot + 1).toLowerCase());
  if (!type) return null;
  return { kind: type === "application/pdf" ? "pdf" : "image", type };
}

/**
 * What changed in the workspace between two scans (files.scan), as the paths
 * the project lane owes a look at.
 *
 * Build outputs are left out, as the lane leaves them out. So is a compiled
 * document's own PDF -- main.pdf beside main.tex -- unless the branch already
 * tracks it: it is the compile's artifact, rewritten by every compile, and
 * publishing is the lane for it. A PDF figure in figures/ is a source and is
 * picked up like any other file. Saves the editor made itself show up here
 * too; the commit hashes them against the index and sends nothing twice.
 * A path no git tree can hold -- a cloned repository's .git/ -- is left out
 * too (project.js isTreePath()).
 *
 * @param {Map<string, string>} before path -> signature
 * @param {Map<string, string>} after
 * @param {{index: Map<string, string>}} options the lane's index
 * @returns {{changed: string[], removed: string[]}}
 */
export function guestChanges(before, after, { index }) {
  const changed = [];
  const removed = [];
  for (const [path, signature] of after) {
    if (before.get(path) === signature || isBuildOutput(path) || !isTreePath(path)) continue;
    if (isCompiledPdf(path, after) && !index.has(path)) continue;
    changed.push(path);
  }
  for (const path of before.keys()) {
    if (after.has(path) || isBuildOutput(path) || !isTreePath(path)) continue;
    if (isCompiledPdf(path, before) && !index.has(path)) continue;
    removed.push(path);
  }
  return { changed: changed.sort(), removed: removed.sort() };
}

/**
 * A root PDF with a root .tex of the same stem: that document's output. Any
 * other PDF -- a logo, a figure, a datasheet a document includes -- is a
 * source, and goes to the branch with the rest.
 *
 * @param {string} path
 * @param {Map<string, *>|Iterable<string>} files the project's paths (a scan's keys, or a list)
 */
export function isCompiledPdf(path, files) {
  if (path.includes("/") || !/\.pdf$/i.test(path)) return false;
  const stem = path.slice(0, -4);
  const paths = files instanceof Map ? files.keys() : files;
  return [...paths].some((f) => !f.includes("/") && f.toLowerCase() === `${stem.toLowerCase()}.tex`);
}

/** The files under a folder (no trailing slash). */
export function filesUnder(files, folder) {
  return files.filter((f) => f.startsWith(`${folder}/`));
}

/**
 * What a rename moves: [from, to] pairs, one for a file, one per file inside
 * for a folder. Empty when `from` names neither.
 */
export function renames(files, from, to) {
  if (files.includes(from)) return [[from, to]];
  return filesUnder(files, from).map((f) => [f, to + f.slice(from.length)]);
}

/**
 * A file's text, for a change that will be written back: refused when the
 * bytes are not UTF-8, since a Latin-1 .bib read leniently would be written
 * with every accent replaced, and a byte order mark kept.
 */
export function editableText(path, bytes) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch {
    throw new Error(`${path} is not UTF-8 text, so it was not changed`);
  }
}

/**
 * A path typed for a new file or a rename, normalized, or an error saying
 * why not. It must be a valid project path, and free: not an existing file,
 * not an existing folder, and not inside something that is a file.
 */
export function checkNewPath(input, files) {
  const path = String(input || "").trim().replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/");
  if (!path) throw new Error("a name is required");
  if (path.endsWith("/")) throw new Error(`${JSON.stringify(path)} ends in a slash; name the file inside it`);
  safePath(path);
  if (path.split("/").includes(".")) throw new Error(`${JSON.stringify(path)} has a "." segment`);
  if (files.includes(path)) throw new Error(`${path} exists already`);
  if (filesUnder(files, path).length) throw new Error(`${path} is a folder`);
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    if (files.includes(parent)) throw new Error(`${parent} is a file, not a folder`);
  }
  return path;
}

/**
 * Why the machine cannot be stopped now (app/tex.js stopMachine()), or null.
 * Asked twice: before the stop's sync, from what is running, and after it,
 * from what is still owed. Stopping destroys the emulator, and its disk is
 * the only copy of anything the branch does not hold yet, so every way to
 * lose work is a refusal, said in words the page shows.
 *
 * @param {Object} now
 * @param {string} now.engine the engine menu's value: the machine's, "wasm" or "github"
 * @returns {string|null}
 */
export function stopProblem({
  engine, compiling = false, terminal = false, starting = false, leaseWait = null, known = true,
  owed = 0, unsaved = false, pending = 0, machineOwed = false
} = {}) {
  if (engine === "machine") return "Compile runs on the machine: choose the tab or GitHub as the engine first";
  if (starting) return "the machine is still starting";
  // A pull that failed at boot left the branch's files unknown, and the
  // project lane off: without the machine there would be nothing to edit.
  if (!known) return "the branch's project files were not read when the machine started; a reload reads them again";
  if (compiling) return "a compile is running: stop it or let it finish first";
  if (terminal) return "a terminal command is running: Ctrl+C interrupts it";
  if (leaseWait) return `this tab does not hold ${leaseWait.branch} (${leaseWait.holder} does), so the machine's ` +
    "changes cannot reach the branch, and stopping would lose them";
  if (unsaved || pending) return "an edit has not reached the machine's disk yet";
  if (owed) return `${owed} file${owed === 1 ? " has" : "s have"} not reached the branch`;
  if (machineOwed) return "the machine changed after the last sync";
  return null;
}

/**
 * A choice kept per project in this browser (the "Compile in the tab"
 * offer declined): the stored list, as JSON text, with `key` added last.
 * The oldest go past `limit`; stored text that is not a list starts a new
 * one rather than failing the page.
 */
export function rememberKey(stored, key, limit = 50) {
  const list = keysOf(stored).filter((k) => k !== key);
  list.push(key);
  return JSON.stringify(list.slice(-limit));
}

/** The stored list without `key` (a choice taken back), as JSON text. */
export function forgetKey(stored, key) {
  return JSON.stringify(keysOf(stored).filter((k) => k !== key));
}

/** Whether `key` is in the stored list (rememberKey()). */
export function rememberedKey(stored, key) {
  return keysOf(stored).includes(key);
}

function keysOf(stored) {
  try {
    const list = JSON.parse(stored || "[]");
    return Array.isArray(list) ? list.filter((k) => typeof k === "string") : [];
  } catch { return []; }
}
