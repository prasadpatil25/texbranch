// Formatting a LaTeX source: indentation by structure, trailing spaces gone.
//
// The editor's Format document (Shift+Alt+F; with a selection, the selected
// lines). latexindent, TeX Live's own tool, is Perl: it runs on the machine
// or on a GitHub build, not in the page, so it could not answer a key press
// at once, nor work in a project opened without its machine. This is a
// smaller set of rules, in the page, none of which changes what TeX reads:
//
// - Each line's leading whitespace becomes the indent unit once per level
//   it is nested at: an open environment (\begin{x} ... \end{x}), an open
//   brace group, an open display (\[ ... \]). `document` adds no level, as
//   in latexindent's defaults and Overleaf's templates: a paper's whole body
//   one level in helps no one.
// - A line that begins by closing something (\end{x}, }, \]) stands at the
//   level it closes to.
// - Trailing spaces and tabs go, and a blank line is empty. TeX drops the
//   spaces at the end of every input line itself.
// - What is not structure does not count: a comment (an unescaped %), an
//   escaped \{ \} \% or any other control symbol, and \verb's argument.
// - Verbatim-like environments (verbatim, lstlisting, minted, comment...)
//   are left exactly as they are, their \end line too: their spaces are
//   their content.
// - Lines are never joined, split or moved, so line N of the result is
//   line N of the source formatted: a selection's lines take their levels
//   from the whole document (formatEdits()), and undo is one step.

/** Environments whose lines are their content, byte for byte. */
export const VERBATIM_ENVIRONMENTS = new Set([
  "verbatim", "verbatim*", "Verbatim", "Verbatim*", "BVerbatim", "LVerbatim", "lstlisting", "minted",
  "comment", "alltt", "filecontents", "filecontents*", "tcblisting", "pycode", "sagesilent", "luacode",
  "luacode*", "VerbatimOut", "codebox", "spverbatim", "verbatimtab", "listing"
]);

/** Environments that add no level. */
export const FLAT_ENVIRONMENTS = new Set(["document"]);

/**
 * A line without its comment and its \verb arguments: what counts as
 * structure. A % after a backslash (\%) is text; \verb|...| is blanked.
 */
export function codeOf(line) {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") {
      const verb = /^\\verb\*?([^a-zA-Z\s*])/.exec(line.slice(i));
      if (verb) {
        const close = line.indexOf(verb[1], i + verb[0].length);
        i = close < 0 ? line.length : close;
        out += " ";
        continue;
      }
      out += c + (line[i + 1] ?? "");
      i++;
      continue;
    }
    if (c === "%") break;
    out += c;
  }
  return out;
}

const TOKENS = /\\begin\s*\{([^}]*)\}|\\end\s*\{([^}]*)\}|\\\[|\\\]|\\[^a-zA-Z]|\\[a-zA-Z]+|[{}]/g;

/**
 * What a line's code does to the nesting: the levels it closes before
 * anything else on it (`lead`), its net change (`delta`), and the verbatim
 * environment it opens, if one (nothing after its \begin counts).
 */
export function levelsOf(code) {
  let lead = 0, delta = 0, leading = true, verbatim = null;
  TOKENS.lastIndex = 0;
  let m, last = 0;
  while ((m = TOKENS.exec(code))) {
    if (code.slice(last, m.index).trim()) leading = false;
    last = m.index + m[0].length;
    let change = 0;
    if (m[1] !== undefined) {
      const name = m[1].trim();
      if (VERBATIM_ENVIRONMENTS.has(name)) { verbatim = name; delta += 1; break; }
      if (!FLAT_ENVIRONMENTS.has(name)) change = 1;
    } else if (m[2] !== undefined) {
      if (!FLAT_ENVIRONMENTS.has(m[2].trim())) change = -1;
    } else if (m[0] === "\\[" || m[0] === "{") change = 1;
    else if (m[0] === "\\]" || m[0] === "}") change = -1;
    else { leading = false; continue; } // a control word or symbol: text
    if (change < 0 && leading) lead += 1;
    else if (change !== 0) leading = false;
    delta += change;
  }
  return { lead, delta, verbatim };
}

const endOf = (name) => new RegExp(`\\\\end\\s*\\{${name.replace(/[*]/g, "\\*")}\\}`);

/** The source's lines and the break after each ("" after the last). */
function splitLines(text) {
  const lines = [], breaks = [];
  const re = /\r\n|\n|\r/g;
  let at = 0, m;
  while ((m = re.exec(text))) { lines.push(text.slice(at, m.index)); breaks.push(m[0]); at = m.index + m[0].length; }
  lines.push(text.slice(at));
  breaks.push("");
  return { lines, breaks };
}

/** Each line of `lines` formatted, in order: the same count. */
export function formatLines(lines, { indent = "  " } = {}) {
  const out = [];
  let depth = 0, verbatim = null;
  for (const line of lines) {
    if (verbatim) {
      out.push(line);
      if (endOf(verbatim).test(line)) { verbatim = null; depth = Math.max(0, depth - 1); }
      continue;
    }
    const body = line.replace(/[ \t]+$/, "").replace(/^[ \t]+/, "");
    if (!body) { out.push(""); continue; }
    const { lead, delta, verbatim: opened } = levelsOf(codeOf(body));
    out.push(indent.repeat(Math.max(0, depth - lead)) + body);
    depth = Math.max(0, depth + delta);
    if (opened) {
      // Opened and closed on this one line, it is not open.
      if (endOf(opened).test(body.slice(body.search(/\\begin\s*\{/)))) depth = Math.max(0, depth - 1);
      else verbatim = opened;
    }
  }
  return out;
}

/** The source formatted, its line breaks as they were. */
export function formatLatex(text, { indent = "  " } = {}) {
  const { lines, breaks } = splitLines(String(text));
  return formatLines(lines, { indent }).map((line, i) => line + breaks[i]).join("");
}

/**
 * The edits that format lines `fromLine`..`toLine` (1-based, inclusive) of
 * `text`: {from, to, insert} offsets into it, one per line that changes,
 * in order. The levels are the whole document's; without a range, every
 * line is formatted.
 */
export function formatEdits(text, { indent = "  ", fromLine = 1, toLine = Infinity } = {}) {
  const { lines, breaks } = splitLines(String(text));
  const after = formatLines(lines, { indent });
  const edits = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    if (n >= fromLine && n <= toLine && lines[i] !== after[i]) {
      edits.push({ from: offset, to: offset + lines[i].length, insert: after[i] });
    }
    offset += lines[i].length + breaks[i].length;
  }
  return edits;
}
