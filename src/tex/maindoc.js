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
