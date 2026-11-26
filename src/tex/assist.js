// What the editor knows about LaTeX: completion, the outline, word counts,
// and which text is not prose.
//
// Overleaf's editor offers \ref keys from the document's labels, \cite keys
// from its .bib files, command and environment names, a section outline of
// the open file, a word count (texcount, server-side) and a spellchecker
// that leaves commands alone. The TeX image carries none of texcount,
// aspell or hunspell (checked against the image's /usr/bin), and nothing
// here may add a dependency, so each of these is a reading of the source
// text in the page. They are deliberately readings, not a TeX parser: a
// regex over a line is what a completion popup can afford on every
// keystroke, and the cases they get wrong (a label built by a macro) are the
// ones Overleaf's own client-side completion gets wrong too.

/** Commands whose argument is a label: completion offers label keys inside. */
const REF_COMMANDS = [
  "ref", "eqref", "pageref", "autoref", "nameref", "vref", "Vref", "cref", "Cref",
  "cpageref", "Cpageref", "labelcref", "subref", "Sref", "Mref"
];

/** Commands whose argument is a citation key list. */
const CITE_COMMANDS = [
  "cite", "citep", "citet", "citealp", "citealt", "citeauthor", "citeyear", "nocite",
  "parencite", "textcite", "autocite", "footcite", "smartcite", "supercite",
  "Cite", "Parencite", "Textcite", "Autocite", "fullcite", "citetitle"
];

const REF_RE = new RegExp(`\\\\(?:${REF_COMMANDS.join("|")})\\*?\\{([^{}]*)$`);
// \cite[pre][post]{a, b, partial -- options may be given before the keys.
const CITE_RE = new RegExp(`\\\\(?:${CITE_COMMANDS.join("|")})\\*?(?:\\[[^\\]]*\\]){0,2}\\{([^{}]*)$`);
const ENV_RE = /\\(?:begin|end)\{([A-Za-z*]*)$/;
const COMMAND_RE = /\\([A-Za-z@]*)$/;

/**
 * What the text before the cursor is asking to have completed, if anything.
 *
 * @param {string} before the line up to the cursor
 * @returns {{kind: "ref"|"cite"|"env"|"command", prefix: string, from: number}|null}
 *   `from` is the offset in `before` where the replaced text starts
 */
export function completionContext(before) {
  let match = before.match(REF_RE);
  if (match) return { kind: "ref", prefix: match[1].trim(), from: before.length - match[1].length };
  match = before.match(CITE_RE);
  if (match) {
    // A key list: only the key after the last comma is being typed.
    const keys = match[1];
    const last = keys.slice(keys.lastIndexOf(",") + 1);
    const lead = last.length - last.trimStart().length;
    return { kind: "cite", prefix: last.trim(), from: before.length - last.length + lead };
  }
  match = before.match(ENV_RE);
  if (match) return { kind: "env", prefix: match[1], from: before.length - match[1].length };
  match = before.match(COMMAND_RE);
  if (match) {
    // `\\foo` is a line break followed by text, not a command being typed:
    // the backslash counts only if an even number of backslashes precede it.
    const start = before.length - match[0].length;
    let run = 0;
    for (let i = start - 1; i >= 0 && before[i] === "\\"; i--) run++;
    if (run % 2 === 0) return { kind: "command", prefix: match[1], from: start };
  }
  return null;
}

/** Text with comments removed, line structure kept (so line numbers survive). */
export function stripComments(text) {
  return text.split("\n").map((line) => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === "\\") { i++; continue; }
      if (line[i] === "%") return line.slice(0, i);
    }
    return line;
  }).join("\n");
}

/** Every \label{key} in a source, in order. */
export function labelsIn(text) {
  return [...stripComments(text).matchAll(/\\label\{([^{}]+)\}/g)].map((m) => m[1].trim());
}

/**
 * The entries of a .bib file: key, and the fields a completion shows beside
 * it. @string, @preamble and @comment are not entries.
 *
 * @returns {Array<{key: string, type: string, title: string, author: string, year: string}>}
 */
export function bibEntries(text) {
  const entries = [];
  const re = /@([A-Za-z]+)\s*[{(]\s*([^,\s]+)\s*,/g;
  let match;
  while ((match = re.exec(text))) {
    const type = match[1].toLowerCase();
    if (type === "string" || type === "preamble" || type === "comment") continue;
    const body = text.slice(re.lastIndex, nextEntry(text, re.lastIndex));
    entries.push({
      key: match[2], type,
      title: field(body, "title"), author: field(body, "author"), year: field(body, "year")
    });
  }
  return entries;
}

function nextEntry(text, from) {
  const at = text.slice(from).search(/\n\s*@[A-Za-z]+\s*[{(]/);
  return at === -1 ? text.length : from + at;
}

/** A field's value, braces or quotes removed, whitespace collapsed. */
function field(body, name) {
  const re = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*`, "i");
  const at = body.search(re);
  if (at === -1) return "";
  let i = body.indexOf("=", at) + 1;
  while (/\s/.test(body[i] || "")) i++;
  let value = "";
  if (body[i] === "{") {
    let depth = 0;
    for (; i < body.length; i++) {
      if (body[i] === "{") { if (depth++ === 0) continue; }
      else if (body[i] === "}") { if (--depth === 0) break; }
      value += body[i];
    }
  } else if (body[i] === "\"") {
    i++;
    while (i < body.length && body[i] !== "\"") value += body[i++];
  } else {
    while (i < body.length && /[^,\s}]/.test(body[i])) value += body[i++];
  }
  return value.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Commands and environments a source defines: \newcommand, \renewcommand,
 * \providecommand, \DeclareMathOperator, \def, \newenvironment and the
 * theorem-like \newtheorem.
 */
export function definitionsIn(text) {
  const source = stripComments(text);
  const commands = new Set();
  const environments = new Set();
  for (const m of source.matchAll(/\\(?:re)?newcommand\*?\s*\{?\\([A-Za-z@]+)\}?/g)) commands.add(m[1]);
  for (const m of source.matchAll(/\\(?:providecommand|DeclareMathOperator|DeclareRobustCommand)\*?\s*\{?\\([A-Za-z@]+)\}?/g)) commands.add(m[1]);
  for (const m of source.matchAll(/\\def\s*\\([A-Za-z@]+)/g)) commands.add(m[1]);
  for (const m of source.matchAll(/\\(?:re)?newenvironment\*?\s*\{([A-Za-z*]+)\}/g)) environments.add(m[1]);
  for (const m of source.matchAll(/\\newtheorem\*?\s*\{([A-Za-z*]+)\}/g)) environments.add(m[1]);
  return { commands: [...commands], environments: [...environments] };
}

/** The commands a completion offers before the project has defined any. */
export const COMMANDS = [
  "documentclass", "usepackage", "begin", "end", "part", "chapter", "section", "subsection",
  "subsubsection", "paragraph", "subparagraph", "label", "ref", "eqref", "pageref", "cite",
  "citep", "citet", "footnote", "emph", "textbf", "textit", "texttt", "textsc", "underline",
  "item", "caption", "includegraphics", "input", "include", "maketitle", "title", "author",
  "date", "tableofcontents", "listoffigures", "listoftables", "bibliography",
  "bibliographystyle", "printbibliography", "addbibresource", "newcommand", "renewcommand",
  "newenvironment", "frac", "sqrt", "sum", "int", "prod", "lim", "infty", "alpha", "beta",
  "gamma", "delta", "epsilon", "lambda", "mu", "pi", "sigma", "theta", "omega", "left",
  "right", "cdot", "times", "leq", "geq", "neq", "approx", "mathbf", "mathrm", "mathcal",
  "mathbb", "hline", "centering", "vspace", "hspace", "newpage", "clearpage", "noindent",
  "url", "href", "autoref", "cref", "Cref", "appendix", "abstract", "today", "textwidth",
  "linewidth", "small", "large", "Large", "footnotesize", "tiny", "huge"
];

/** The environments a completion offers. */
export const ENVIRONMENTS = [
  "document", "abstract", "figure", "figure*", "table", "table*", "tabular", "tabularx",
  "center", "itemize", "enumerate", "description", "equation", "equation*", "align",
  "align*", "gather", "multline", "split", "cases", "matrix", "pmatrix", "bmatrix",
  "verbatim", "quote", "quotation", "minipage", "theorem", "lemma", "proof", "definition",
  "corollary", "proposition", "remark", "example", "thebibliography", "frame", "algorithm",
  "algorithmic", "lstlisting", "minted", "subfigure", "tikzpicture", "longtable", "array"
];

/** Sectioning commands, outermost first. */
const SECTION_LEVELS = ["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph"];
const SECTION_RE = new RegExp(`\\\\(${SECTION_LEVELS.join("|")})(\\*?)\\s*(?:\\[[^\\]]*\\])?\\s*\\{`, "g");

/** A line that opens a section: its command, from the line's start. */
const SECTION_LINE = new RegExp(`^\\s*\\\\(${SECTION_LEVELS.join("|")})\\*?\\s*[\\[{]`);

/**
 * Where a fold that starts on line `at` ends, for the editor's gutter: an
 * environment from its \begin to the line before its \end (which stays in
 * sight), and a section to the line before the next heading of its level or
 * above, before \end{document}, or to the last line -- blank lines at its end
 * left out. A commented-out \begin or heading opens nothing, and an
 * environment closed on its own line or the next one has nothing to fold.
 * The gutter asks this of every line it draws, so it scans at most `limit`
 * lines on.
 *
 * @param {(line: number) => string} lineText a line's text, 1-based
 * @param {number} lines how many lines there are
 * @param {number} at the line asked about, 1-based
 * @returns {number|null} the last line inside the fold, or null when the line opens none
 */
export function foldEnd(lineText, lines, at, { limit = 5000 } = {}) {
  const code = (n) => stripComments(lineText(n));
  const head = code(at);
  const last = Math.min(lines, at + limit);
  const begin = head.match(/\\begin\s*\{([^{}]+)\}/);
  if (begin) {
    const name = begin[1];
    let depth = 0;
    for (let n = at; n <= last; n++) {
      const text = n === at ? head.slice(begin.index) : code(n);
      for (const match of text.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)) {
        if (match[2] !== name) continue;
        depth += match[1] === "begin" ? 1 : -1;
        if (depth === 0) return n > at + 1 ? n - 1 : null;
      }
    }
    return null;
  }
  const section = head.match(SECTION_LINE);
  if (!section) return null;
  const level = SECTION_LEVELS.indexOf(section[1]);
  let end = at;
  for (let n = at + 1; n <= last; n++) {
    const text = code(n);
    const next = text.match(SECTION_LINE);
    if ((next && SECTION_LEVELS.indexOf(next[1]) <= level) || /\\end\s*\{document\}/.test(text)) break;
    end = n;
  }
  while (end > at && !lineText(end).trim()) end--;
  return end > at ? end : null;
}

/**
 * The open file's outline: one entry per sectioning command, with its level
 * (0 = \part), its title as written (balanced braces, commands left in),
 * and its 1-based line. Commented-out sections are not sections.
 *
 * @returns {Array<{level: number, kind: string, starred: boolean, title: string, line: number}>}
 */
export function outline(text) {
  const source = stripComments(text);
  const entries = [];
  let match;
  SECTION_RE.lastIndex = 0;
  while ((match = SECTION_RE.exec(source))) {
    const title = balanced(source, SECTION_RE.lastIndex);
    if (title === null) continue;
    entries.push({
      level: SECTION_LEVELS.indexOf(match[1]), kind: match[1], starred: match[2] === "*",
      title: tidyTitle(title), line: lineAt(source, match.index)
    });
  }
  return entries;
}

/**
 * The outline's shape: `parent[i]` is the nearest earlier entry that encloses
 * entry i (-1 for a top-level one), and `children[i]` its direct children in
 * document order. A jump in levels -- a \subsubsection straight under a
 * \section -- needs no entry for the level it skipped, and a later heading at
 * the same or a shallower level closes every section still open above it, the
 * way TeX's sectioning does.
 */
export function outlineTree(entries) {
  const parent = entries.map(() => -1);
  const children = entries.map(() => []);
  const open = [];
  entries.forEach((entry, index) => {
    while (open.length && entries[open[open.length - 1]].level >= entry.level) open.pop();
    if (open.length) {
      parent[index] = open[open.length - 1];
      children[parent[index]].push(index);
    }
    open.push(index);
  });
  return { parent, children };
}

/** The text up to the brace that closes the group opened just before `from`. */
function balanced(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(from, i);
  }
  return null;
}

/** A title to show: line breaks and formatting commands removed, text kept. */
function tidyTitle(title) {
  return title
    .replace(/\\(?:texorpdfstring)\s*\{([^{}]*)\}\s*\{[^{}]*\}/g, "$1")
    .replace(/\\(?:emph|textbf|textit|texttt|textsc|textrm|mbox|text)\s*\{([^{}]*)\}/g, "$1")
    .replace(/\\\\/g, " ")
    .replace(/\\[A-Za-z@]+\*?/g, "")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** The current section: the last outline entry at or above a line. */
export function sectionAt(entries, line) {
  let current = -1;
  entries.forEach((entry, index) => { if (entry.line <= line) current = index; });
  return current;
}

/**
 * The files a source pulls in with \input, \include and \subfile, as project
 * paths (.tex added where the name has no extension), in order.
 */
export function includesOf(text) {
  const paths = [];
  for (const m of stripComments(text).matchAll(/\\(?:input|include|subfile)\s*\{([^{}]+)\}/g)) {
    const name = m[1].trim().replace(/^\.\//, "");
    paths.push(/\.[A-Za-z]+$/.test(name) ? name : `${name}.tex`);
  }
  return paths;
}

/** Environments whose content is display math, for counting and for spellcheck. */
const MATH_ENVS = ["equation", "equation*", "align", "align*", "gather", "gather*", "multline",
                   "multline*", "eqnarray", "eqnarray*", "displaymath", "math", "flalign", "flalign*"];
/** Environments whose content is neither prose nor math worth counting. */
const SKIP_ENVS = ["verbatim", "lstlisting", "minted", "tikzpicture", "tabular", "comment"];

/** Commands whose arguments are names, not words. */
const NAME_ARGS = [
  "label", "ref", "eqref", "pageref", "autoref", "cref", "Cref", "cite", "citep", "citet",
  "parencite", "textcite", "autocite", "nocite", "usepackage", "documentclass", "input",
  "include", "includegraphics", "bibliography", "bibliographystyle", "addbibresource",
  "url", "href", "begin", "end", "newcommand", "renewcommand", "setlength", "hypersetup",
  "pagestyle", "thispagestyle", "vspace", "hspace", "color", "textcolor", "Sref", "Mref"
];

/**
 * A word count in the shape texcount reports: words in running text, in
 * headings, in captions, and how many inline and display formulas. Counted
 * from \begin{document} when there is one (the preamble is not the paper),
 * comments removed, math and name arguments (labels, keys, file names)
 * excluded, commands themselves not words.
 *
 * @returns {{words: number, headers: number, captions: number, inlineMath: number, displayMath: number}}
 */
export function countWords(text) {
  let source = stripComments(text);
  const begin = source.indexOf("\\begin{document}");
  if (begin !== -1) source = source.slice(begin + "\\begin{document}".length);
  const end = source.indexOf("\\end{document}");
  if (end !== -1) source = source.slice(0, end);

  // A literal \$ is a dollar sign; left in, it would open an inline formula.
  source = source.replace(/\\\$/g, " ");
  let displayMath = 0;
  let inlineMath = 0;
  const envAlt = (names) => names.map((n) => n.replace("*", "\\*")).join("|");
  source = source.replace(new RegExp(`\\\\begin\\{(${envAlt(MATH_ENVS)})\\}[\\s\\S]*?\\\\end\\{\\1\\}`, "g"),
                          () => { displayMath++; return " "; });
  source = source.replace(/\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$/g, () => { displayMath++; return " "; });
  source = source.replace(new RegExp(`\\\\begin\\{(${envAlt(SKIP_ENVS)})\\}[\\s\\S]*?\\\\end\\{\\1\\}`, "g"), " ");
  source = source.replace(/\\\([\s\S]*?\\\)|\$[^$]*\$/g, () => { inlineMath++; return " "; });
  source = source.replace(new RegExp(`\\\\(?:${NAME_ARGS.join("|")})\\*?(?:\\[[^\\]]*\\])?(?:\\{[^{}]*\\})+`, "g"), " ");

  let headers = 0;
  let captions = 0;
  source = extractGroups(source, new RegExp(SECTION_RE.source, "g"), (title) => { headers += words(title); });
  source = extractGroups(source, /\\caption\*?\s*(?:\[[^\]]*\])?\s*\{/g, (caption) => { captions += words(caption); });
  return { words: words(source), headers, captions, inlineMath, displayMath };
}

/**
 * Remove each `\cmd{...}` the pattern opens (it must end at the opening
 * brace), handing its balanced argument to `take`; the rest of the text is
 * returned. Balanced, because a heading or a caption can hold \emph{...}.
 */
function extractGroups(text, opener, take) {
  let out = "";
  let at = 0;
  let match;
  while ((match = opener.exec(text))) {
    const body = balanced(text, opener.lastIndex);
    if (body === null) break;
    take(body);
    out += text.slice(at, match.index) + " ";
    at = opener.lastIndex + body.length + 1;
    opener.lastIndex = at;
  }
  return out + text.slice(at);
}

/** Words in a piece of LaTeX text: commands dropped, letters-with-digits runs counted. */
function words(text) {
  const plain = text
    .replace(/\\[A-Za-z@]+\*?/g, " ")
    .replace(/\\./g, " ")
    .replace(/[{}[\]~&^_#]/g, " ");
  const tokens = plain.match(/[\p{L}\p{N}][\p{L}\p{N}'’\-]*/gu);
  return tokens ? tokens.filter((t) => /\p{L}/u.test(t) || /^\d/.test(t)).length : 0;
}

/**
 * The stretches of a source that a spellchecker must not mark: command
 * names, the name arguments of label/ref/cite/usepackage and the like,
 * environment names, math, and comments. Ranges are [from, to) offsets.
 *
 * The browser's own spellchecker does the checking -- there is no
 * dictionary here to check against -- and it honours spellcheck="false" on
 * the spans the editor draws over these ranges.
 *
 * @returns {Array<[number, number]>}
 */
export function nonProse(text) {
  const ranges = [];
  const add = (re) => { for (const m of text.matchAll(re)) ranges.push([m.index, m.index + m[0].length]); };
  add(/(?<!\\)%.*$/gm);
  add(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$[^$\n]*\$/g);
  add(new RegExp(`\\\\(?:${NAME_ARGS.join("|")})\\*?(?:\\[[^\\]\\n]*\\])?(?:\\{[^{}\\n]*\\})+`, "g"));
  add(/\\[A-Za-z@]+\*?/g);
  return merge(ranges);
}

function merge(ranges) {
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [from, to] of ranges) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/**
 * Wrap a selection in a one-argument command, or take the wrapping off --
 * Overleaf's Ctrl+B and Ctrl+I, \textbf and \textit.
 *
 * A selection that sits just inside `\cmd{...}` (what the wrap leaves
 * selected) or that is `\cmd{...}` whole, with its braces balanced, is
 * unwrapped; anything else is wrapped, and an empty selection gets an empty
 * argument with the cursor inside it. `slice(a, b)` reads the document, so a
 * large file is not copied for a keystroke.
 *
 * @returns {{changes: {from: number, to: number, insert: string}[], anchor: number, head: number}}
 */
export function toggleWrap(slice, length, from, to, command) {
  const open = "\\" + command + "{";
  const before = from >= open.length ? slice(from - open.length, from) : "";
  const after = to < length ? slice(to, to + 1) : "";
  const inner = slice(from, to);
  if (before === open && after === "}" && balancedBraces(inner)) {
    return {
      changes: [{ from: from - open.length, to: from, insert: "" }, { from: to, to: to + 1, insert: "" }],
      anchor: from - open.length, head: to - open.length
    };
  }
  if (inner.length > open.length && inner.startsWith(open) && inner.endsWith("}") &&
      balancedBraces(inner.slice(open.length, -1))) {
    return {
      changes: [{ from, to, insert: inner.slice(open.length, -1) }],
      anchor: from, head: to - open.length - 1
    };
  }
  // One insert for an empty selection: two at one place have no order.
  if (from === to) return { changes: [{ from, to, insert: open + "}" }], anchor: from + open.length, head: from + open.length };
  return {
    changes: [{ from, to: from, insert: open }, { from: to, to, insert: "}" }],
    anchor: from + open.length, head: to + open.length
  };
}

/** Whether every brace in `text` closes one it opened, escaped braces aside. */
function balancedBraces(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth < 0) return false;
  }
  return depth === 0;
}
