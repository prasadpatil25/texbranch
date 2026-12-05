// The visual editor's reading of a LaTeX source (editor.html's Code/Visual
// switch, app/visual.js).
//
// Overleaf's Visual Editor typesets headings, lists, emphasis, citations and
// figures in place and hides the markup until the cursor goes into it. Its
// parser is a Lezer grammar of LaTeX, a dependency, and its code AGPL; this
// app is MIT and depends on nothing new, so this is a reader of its own: one
// pass over the text that names the spans the page draws differently, and
// nothing else. The text is never changed: Visual is a way of showing the
// same source, every edit is an edit of it, and switching back to Code shows
// exactly what was typed. Math stays source, styled apart; so does anything
// this reader does not know.
//
// What it reads, and what it leaves alone:
// - a comment (an unescaped %) to its line's end, and verbatim environments
//   (verbatim, lstlisting, minted, ...) whole: nothing inside either is markup;
// - math: $...$, $$...$$, \(...\), \[...\] and the display environments, one
//   span each, so a `\textbf` or a `%`-free `$` in math is not read as text;
// - headings (\part to \subparagraph, \title), starred or not, with an
//   optional short title: the command and its braces are the markup, the
//   argument the heading's text;
// - \textbf, \textit, \emph, \textsl, \underline, \texttt, \textsc: the same;
// - itemize, enumerate and description: each \item's marker (a bullet, the
//   item's number in its own list, or the [label] given), the \begin and
//   \end lines marked as structure;
// - \cite and its relatives, \ref and its relatives, \label: one chip each;
// - \includegraphics: a figure, with the file it names resolved against the
//   project (resolveGraphic(), \graphicspath's folders and LaTeX's own
//   extension search).
// An argument is read only within its paragraph (a blank line ends it, as it
// ends TeX's) and within MAX_ARG characters: an unclosed brace makes the
// command plain text, not a span over the rest of the file.

/** Heading commands and their level (0 the largest). */
export const HEADINGS = new Map([
  ["title", 0], ["part", 0], ["chapter", 1], ["section", 2], ["subsection", 3],
  ["subsubsection", 4], ["paragraph", 5], ["subparagraph", 5]
]);

/** Text styles: the command and the style it draws. */
export const STYLES = new Map([
  ["textbf", "bold"], ["textit", "italic"], ["emph", "italic"], ["textsl", "italic"],
  ["underline", "underline"], ["texttt", "mono"], ["textsc", "smallcaps"]
]);

const CITES = new Set(["cite", "citep", "citet", "parencite", "textcite", "autocite", "footcite",
  "citeauthor", "citeyear", "nocite", "Cite", "Citep", "Citet", "Parencite", "Textcite", "Autocite", "supercite", "fullcite"]);
const REFS = new Set(["ref", "eqref", "autoref", "cref", "Cref", "pageref", "nameref", "vref", "Vref", "cpageref"]);
const LISTS = new Set(["itemize", "enumerate", "description"]);
export const VERBATIM = new Set(["verbatim", "Verbatim", "BVerbatim", "lstlisting", "minted", "comment", "filecontents", "filecontents*", "alltt"]);
const MATH_ENVS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*",
  "eqnarray", "eqnarray*", "displaymath", "math", "flalign", "flalign*", "alignat", "alignat*"]);

/** The longest argument read as one: past it, the command is plain text. */
export const MAX_ARG = 4000;

/** The image types a figure preview can show; the rest are named. */
export const GRAPHIC_EXTENSIONS = [".pdf", ".png", ".jpg", ".jpeg", ".svg", ".gif", ".webp", ".eps", ".ps"];

const isLetter = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "@";

/** Where a blank line (the end of a paragraph) starts at or after `from`, or text.length. */
function paragraphEnd(text, from) {
  const re = /\n[ \t]*\n/g;
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? m.index : text.length;
}

/**
 * The group opened by text[at] (`{` or `[`), as [contentFrom, contentTo, end],
 * or null when it does not close within its paragraph and MAX_ARG. Braces
 * nest; an escaped brace (`\{`) is text; a comment's braces are not counted.
 */
export function group(text, at, limit = Math.min(paragraphEnd(text, at), at + MAX_ARG)) {
  const open = text[at];
  const close = open === "{" ? "}" : open === "[" ? "]" : null;
  if (!close) return null;
  let depth = 0;
  for (let i = at; i < limit; i++) {
    const c = text[i];
    if (c === "\\") { i++; continue; }
    if (c === "%") { const nl = text.indexOf("\n", i); if (nl < 0) return null; i = nl; continue; }
    if (open === "[" && c === "{") {
      // A brace group inside an optional argument hides its brackets.
      const inner = group(text, i, limit);
      if (!inner) return null;
      i = inner[2] - 1;
      continue;
    }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return [at + 1, i, i + 1];
  }
  return null;
}

/** Spaces (not a blank line) from `at`: the index of the next other character. */
function skipSpace(text, at) {
  let i = at;
  let newlines = 0;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) {
    if (text[i] === "\n" && ++newlines > 1) return at;
    i++;
  }
  return i;
}

/**
 * The spans of `text` the visual editor draws, in order of `from`:
 *   { kind: "comment" | "math" | "env", from, to }
 *   { kind: "heading", level, from, to, open: [from, to], close: [from, to] }
 *   { kind: "style", style, from, to, open, close }
 *   { kind: "item", from, to, marker, list }           (to: the end of \item and its [label])
 *   { kind: "cite" | "ref" | "label", command, keys, from, to }
 *   { kind: "figure", from, to, name, options }
 * `open` and `close` are the markup around the argument, hidden while the
 * cursor is outside the span; a heading's or a style's argument is read on
 * for spans inside it.
 */
export function visualSpans(text) {
  const spans = [];
  const lists = [];   // { name, count }
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "%") {
      const nl = text.indexOf("\n", i);
      const to = nl < 0 ? n : nl;
      spans.push({ kind: "comment", from: i, to });
      i = to;
      continue;
    }
    if (c === "$") {
      const display = text[i + 1] === "$";
      const end = findMath(text, i + (display ? 2 : 1), display ? "$$" : "$");
      if (end < 0) { i += display ? 2 : 1; continue; }
      spans.push({ kind: "math", from: i, to: end });
      i = end;
      continue;
    }
    if (c !== "\\") { i++; continue; }

    const next = text[i + 1];
    if (next === undefined) break;
    if (next === "(" || next === "[") {
      const closer = next === "(" ? "\\)" : "\\]";
      const at = text.indexOf(closer, i + 2);
      if (at < 0 || (next === "(" && at > paragraphEnd(text, i))) { i += 2; continue; }
      spans.push({ kind: "math", from: i, to: at + 2 });
      i = at + 2;
      continue;
    }
    if (!isLetter(next)) { i += 2; continue; }   // \\, \%, \$, \{ ...: one character, never markup
    let j = i + 1;
    while (j < n && isLetter(text[j])) j++;
    const name = text.slice(i + 1, j);
    let after = j;
    const star = text[after] === "*";
    if (star) after++;

    if (name === "begin" || name === "end") {
      const at = skipSpace(text, after);
      const arg = text[at] === "{" ? group(text, at) : null;
      if (!arg) { i = j; continue; }
      const env = text.slice(arg[0], arg[1]).trim();
      if (name === "begin" && (VERBATIM.has(env) || MATH_ENVS.has(env))) {
        const endTag = new RegExp(`\\\\end\\s*\\{${env.replace(/[*]/g, "\\*")}\\}`, "g");
        endTag.lastIndex = arg[2];
        const m = endTag.exec(text);
        const to = m ? m.index + m[0].length : n;
        if (MATH_ENVS.has(env)) spans.push({ kind: "math", from: i, to });
        i = to;
        continue;
      }
      if (LISTS.has(env)) {
        if (name === "begin") lists.push({ name: env, count: 0 });
        else if (lists.length && lists[lists.length - 1].name === env) lists.pop();
        spans.push({ kind: "env", from: i, to: arg[2], env });
      }
      i = arg[2];
      continue;
    }

    if (name === "item" && !star) {
      const list = lists[lists.length - 1] || null;
      let to = j;
      let marker = null;
      const at = skipSpace(text, j);
      if (text[at] === "[") {
        const opt = group(text, at);
        if (opt) { marker = text.slice(opt[0], opt[1]).trim(); to = opt[2]; }
      }
      if (marker === null) {
        if (list && list.name === "enumerate") marker = `${++list.count}.`;
        else if (list && list.name === "description") marker = "";
        else marker = "•";
      }
      spans.push({ kind: "item", from: i, to, marker, list: list ? list.name : null });
      i = to;
      continue;
    }

    const heading = HEADINGS.has(name);
    const style = STYLES.get(name);
    if (heading || style) {
      let at = skipSpace(text, after);
      if (heading && text[at] === "[") {
        const short = group(text, at);
        if (short) at = skipSpace(text, short[2]);
      }
      const arg = text[at] === "{" ? group(text, at) : null;
      if (!arg) { i = j; continue; }
      const span = { from: i, to: arg[2], open: [i, arg[0]], close: [arg[1], arg[2]] };
      spans.push(heading ? { kind: "heading", level: HEADINGS.get(name), command: name, ...span }
        : { kind: "style", style, command: name, ...span });
      i = arg[0];   // read on inside the argument
      continue;
    }

    const cite = CITES.has(name);
    const ref = REFS.has(name);
    if (cite || ref || name === "label" || name === "includegraphics") {
      let at = skipSpace(text, after);
      const options = [];
      // \cite's pre- and post-notes, \includegraphics's keys.
      while (text[at] === "[") {
        const opt = group(text, at);
        if (!opt) break;
        options.push(text.slice(opt[0], opt[1]));
        at = skipSpace(text, opt[2]);
      }
      const arg = text[at] === "{" ? group(text, at) : null;
      if (!arg) { i = j; continue; }
      const value = text.slice(arg[0], arg[1]);
      if (name === "includegraphics") {
        spans.push({ kind: "figure", command: name, from: i, to: arg[2], name: value.trim(), options: options[0] || "" });
      } else {
        spans.push({ kind: cite ? "cite" : ref ? "ref" : "label", command: name + (star ? "*" : ""), from: i, to: arg[2],
          keys: value.split(",").map((k) => k.trim()).filter(Boolean) });
      }
      i = arg[2];
      continue;
    }
    i = j;
  }
  return spans;
}

/** The end of inline math opened before `from` ($ or $$), or -1 within its paragraph. */
function findMath(text, from, closer) {
  const limit = paragraphEnd(text, from);
  for (let i = from; i < limit; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text.startsWith(closer, i)) return i + closer.length;
  }
  return -1;
}

/** \graphicspath's folders, in order: `\graphicspath{{figures/}{img/}}`. */
export function graphicsPaths(text) {
  const dirs = [];
  const re = /\\graphicspath\s*\{/g;
  let m;
  while ((m = re.exec(text))) {
    const outer = group(text, m.index + m[0].length - 1);
    if (!outer) continue;
    for (const inner of text.slice(outer[0], outer[1]).matchAll(/\{([^{}]*)\}/g)) {
      const dir = inner[1].trim();
      if (dir) dirs.push(dir.endsWith("/") ? dir : dir + "/");
    }
  }
  return dirs;
}

/** A path with "./" and "x/../" taken out, or null when it leaves the project. */
function normalize(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!out.length) return null; out.pop(); continue; }
    out.push(part);
  }
  return out.join("/");
}

/**
 * The project file \includegraphics{name} shows, as LaTeX would find it: the
 * name as given and then under each \graphicspath folder, relative to the
 * project's root (where the main document compiles) and then to the folder
 * of the file that names it; with no extension, each of LaTeX's in turn.
 * Null when none is in `files`.
 * @param {string} name
 * @param {Iterable<string>} files  the project's paths
 * @param {{dirs?: string[], from?: string}} [options]  \graphicspath's folders; the naming file's path
 */
export function resolveGraphic(name, files, { dirs = [], from = "" } = {}) {
  const have = files instanceof Set ? files : new Set(files);
  const clean = String(name || "").trim().replace(/^"(.*)"$/, "$1");
  if (!clean) return null;
  const here = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
  const bases = ["", ...dirs];
  const roots = here ? ["", here] : [""];
  const last = clean.split("/").pop();
  const hasExtension = /\.[A-Za-z0-9]+$/.test(last);
  for (const root of roots) {
    for (const base of bases) {
      const stem = normalize(root + base + clean);
      if (!stem) continue;
      if (have.has(stem)) return stem;
      if (!hasExtension || !GRAPHIC_EXTENSIONS.includes(last.slice(last.lastIndexOf(".")).toLowerCase())) {
        for (const ext of GRAPHIC_EXTENSIONS) {
          if (have.has(stem + ext)) return stem + ext;
          if (have.has(stem + ext.toUpperCase())) return stem + ext.toUpperCase();
        }
      }
    }
  }
  return null;
}

/** Whether a file is one the visual editor draws: a LaTeX source, not a package or a class. */
export function isVisualFile(path) {
  return /\.(tex|ltx)$/i.test(String(path || ""));
}
