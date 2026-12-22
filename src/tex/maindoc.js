// Which document a compile builds.
//
// The page used to compile whatever root-level .tex file was open, falling
// back to main.tex. That made an `\input` target at the root -- abstract.tex,
// macros.tex -- into a job of its own the moment it was opened, and the
// compile failed on a file with no \documentclass. Overleaf's answer is a
// project setting, the main document, which does not move when the open file
// does; this is that setting's choice and its default.
//
// Only root-level .tex files are offered: the chain reads a job's artifacts
// (log, aux, pdf, synctex) from the project root, and a document in a
// subdirectory would write them beside itself. xref-*.tex files are the
// compile chain's own output and never documents.

/** The files a main document can be, sorted. */
export function candidates(files) {
  return files
    .filter((f) => !f.includes("/") && /\.tex$/i.test(f) && !f.startsWith("xref-"))
    .sort();
}

/**
 * Whether a source is a document rather than a fragment: it declares a class
 * on a line that is not a comment.
 */
export function isDocument(text) {
  return /^[^%\n]*\\documentclass\b/m.test(text);
}

/**
 * The main document: the saved choice while it still exists, else main.tex,
 * else the only candidate, else the first candidate known to be a document,
 * else the first candidate. Null when the project has no root .tex at all.
 *
 * @param {Object} options
 * @param {string[]} options.files every project path
 * @param {string|null} [options.saved] the user's earlier choice
 * @param {Set<string>|null} [options.documents] candidates known to declare
 *   \documentclass. The caller reads sources only when this function would
 *   otherwise guess (needsSources), since each read costs console round trips.
 */
export function chooseMain({ files, saved = null, documents = null }) {
  const options = candidates(files);
  if (saved && options.includes(saved)) return saved;
  if (options.includes("main.tex")) return "main.tex";
  if (options.length <= 1) return options[0] ?? null;
  if (documents) {
    const first = options.find((f) => documents.has(f));
    if (first) return first;
  }
  return options[0];
}

/** Whether chooseMain would have to guess without reading the sources. */
export function needsSources({ files, saved = null }) {
  const options = candidates(files);
  return !(saved && options.includes(saved)) && !options.includes("main.tex") && options.length > 1;
}

/** The job name of a main document: its name without .tex. */
export function jobOf(file) {
  return file.replace(/\.tex$/i, "");
}

/**
 * The name `path` is \include'd by in a main document, as written there
 * (what \includeonly compares), or null: not one of its chapters, or a
 * document that chooses its chapters itself.
 */
export function chapterName(mainText, path) {
  const code = String(mainText || "").split(/\r?\n/).map((line) => line.replace(/((?:^|[^\\])(?:\\\\)*)%.*$/, "$1")).join("\n");
  if (/\\includeonly\s*\{/.test(code)) return null;
  const plain = (name) => name.trim().replace(/^(?:\.\/)+/, "").replace(/\.tex$/i, "");
  for (const match of code.matchAll(/\\include\s*\{([^}#\\,]+)\}/g)) {
    if (plain(match[1]) === plain(path)) return match[1].trim();
  }
  return null;
}

/**
 * The main document's bytes compiling one chapter alone. On its first line,
 * so every line keeps its number: errors, SyncTeX and the editor agree. The
 * other chapters' .aux files are still read, so numbers, references and the
 * table of contents stay the whole document's.
 */
export function onlyChapter(bytes, name) {
  const prefix = new TextEncoder().encode(`\\includeonly{${name}}`);
  const from = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const out = new Uint8Array(prefix.length + bytes.length - from);
  out.set(prefix);
  out.set(bytes.subarray(from), prefix.length);
  return out;
}
