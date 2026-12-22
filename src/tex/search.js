// Find and replace across a project's text files (app/tools.js's dialog).
//
// CodeMirror's own search is the open file's. A thesis is dozens of files,
// and renaming a macro or a term was a tour of them. Kept apart from the
// page so the matching and the replacing are checked without a browser.

import { isBuildOutput } from "./project.js";

/** What a search reads: the sources, not build outputs, images or fonts. */
export const SEARCHABLE = /\.(?:tex|ltx|bib|sty|cls|bst|bbx|cbx|lbx|def|cfg|clo|txt|md|csv|dat|tikz|pgf|lua|py|r|m|json|ya?ml)$/i;
export const isSearchable = (path) => SEARCHABLE.test(path) && !isBuildOutput(path);

/** The most matches shown: past it the query is the thing to change. */
export const MATCH_LIMIT = 2000;

/**
 * The expression a query stands for; throws with the browser's words for a
 * regular expression that is not one. A plain query's whole word is told by
 * what stands beside it, since `\b` knows nothing of accented letters.
 */
export function queryPattern(query, { regex = false, matchCase = false, wholeWord = false } = {}) {
  if (!query) return null;
  let source = regex ? query : query.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
  if (wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  // Sources with "u" refuse escapes such as \- that writers expect to work.
  return new RegExp(source, `gm${matchCase ? "" : "i"}${wholeWord || !regex ? "u" : ""}`);
}

/**
 * Every match in the files, in path order.
 * @param {Map<string, string>} files path -> text
 * @returns {{matches: {path: string, line: number, from: number, to: number, before: string, text: string, after: string}[], files: number, more: boolean}}
 */
export function searchFiles(files, query, options = {}) {
  const pattern = queryPattern(query, options);
  const matches = [];
  const hit = new Set();
  if (!pattern) return { matches, files: 0, more: false };
  for (const path of [...files.keys()].sort()) {
    const text = files.get(path);
    let line = 1;
    let lineAt = 0;
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text))) {
      // An expression that can match nothing would match everywhere.
      if (!match[0]) { pattern.lastIndex++; continue; }
      if (matches.length >= MATCH_LIMIT) return { matches, files: hit.size, more: true };
      for (let next = text.indexOf("\n", lineAt); next !== -1 && next < match.index; next = text.indexOf("\n", lineAt)) { line++; lineAt = next + 1; }
      const from = match.index;
      const to = from + match[0].length;
      const lineEnd = text.indexOf("\n", to);
      hit.add(path);
      matches.push({
        path, line, from, to,
        before: text.slice(Math.max(lineAt, from - 60), from).replace(/^\s+/, ""),
        text: match[0].length > 200 ? `${match[0].slice(0, 200)}…` : match[0],
        after: text.slice(to, Math.min(lineEnd === -1 ? text.length : lineEnd, to + 100)).replace(/\r$/, "")
      });
    }
  }
  return { matches, files: hit.size, more: false };
}

/**
 * A text with its matches replaced, and how many. A plain query's
 * replacement is taken as written; a regular expression's may name groups
 * ($1, $<name>, $&).
 */
export function replaceMatches(text, query, replacement, options = {}) {
  const pattern = queryPattern(query, options);
  if (!pattern) return { text, count: 0 };
  let count = 0;
  const out = text.replace(pattern, (...args) => {
    const found = args[0];
    if (!found) return found;
    count++;
    if (!options.regex) return replacement;
    const groups = typeof args.at(-1) === "object" ? args.pop() : {};
    const captured = args.slice(1, -2);
    return replacement.replace(/\$(?:(\$)|(&)|(\d{1,2})|<([^>]*)>)/g, (whole, dollar, all, number, name) =>
      dollar ? "$" : all ? found : name !== undefined ? groups[name] ?? "" : Number(number) >= 1 && Number(number) <= captured.length ? captured[number - 1] ?? "" : whole);
  });
  return { text: out, count };
}
