// What an error means, in a sentence a writer can act on, and the line that
// fixes it when there is one.
//
// TeX's own words are written for whoever wrote the macro, not the document:
// "Undefined control sequence" under `\toprule` means "load booktabs", and
// "Font ... not loadable: Metric (TFM) file or installed font not found"
// under Georgia means "Georgia is a Microsoft font; Gelasio has its
// metrics". Overleaf shows such hints beside its log (149 explanations and
// 36 package suggestions in services/web/.../human-readable-logs); that code
// is AGPL-3.0 and this app is MIT, so the idea is taken and nothing else:
// the rules here are written from TeX's messages and the packages'
// documentation.
//
// Every engine's log comes through log.js's parse() first, so one table
// serves the machine, the tab and GitHub alike. A hint never replaces the
// message: the panel shows TeX's words, and the hint under them.

/**
 * Commands and the package that defines them, for "Undefined control
 * sequence". Only commands whose package is the usual, unambiguous answer: a
 * command several packages define (`\ac`, `\gls`) names the common one.
 */
const COMMAND_PACKAGES = new Map(Object.entries({
  // Figures and boxes
  includegraphics: "graphicx", graphicspath: "graphicx", resizebox: "graphicx",
  scalebox: "graphicx", rotatebox: "graphicx",
  adjustbox: "adjustbox", captionof: "caption", captionsetup: "caption",
  subfloat: "subfig", FloatBarrier: "placeins",
  // Tables
  toprule: "booktabs", midrule: "booktabs", bottomrule: "booktabs", cmidrule: "booktabs",
  addlinespace: "booktabs", multirow: "multirow", arraybackslash: "array",
  newcolumntype: "array", rowcolor: "colortbl", cellcolor: "colortbl", arrayrulecolor: "colortbl",
  // Mathematics
  text: "amsmath", eqref: "amsmath", tag: "amsmath", notag: "amsmath", dfrac: "amsmath",
  tfrac: "amsmath", binom: "amsmath", DeclareMathOperator: "amsmath", operatorname: "amsmath",
  iint: "amsmath", iiint: "amsmath", numberwithin: "amsmath", intertext: "amsmath",
  boldsymbol: "amsmath", mathbb: "amssymb", mathfrak: "amssymb", varnothing: "amssymb",
  nmid: "amssymb", leqslant: "amssymb", geqslant: "amssymb", therefore: "amssymb",
  because: "amssymb", checkmark: "amssymb", square: "amssymb", blacksquare: "amssymb",
  mathscr: "mathrsfs", bm: "bm", coloneqq: "mathtools", mathclap: "mathtools",
  DeclarePairedDelimiter: "mathtools", newtheorem: "amsthm", theoremstyle: "amsthm",
  qedhere: "amsthm", SI: "siunitx", si: "siunitx", num: "siunitx", qty: "siunitx",
  unit: "siunitx", ang: "siunitx", sisetup: "siunitx", ce: "mhchem",
  // References and citations
  url: "url", href: "hyperref", hypersetup: "hyperref", autoref: "hyperref",
  texorpdfstring: "hyperref", phantomsection: "hyperref",
  cref: "cleveref", Cref: "cleveref", citep: "natbib", citet: "natbib",
  citeauthor: "natbib", citeyear: "natbib", textcite: "biblatex", parencite: "biblatex",
  autocite: "biblatex", printbibliography: "biblatex", addbibresource: "biblatex",
  // Text and layout
  textcolor: "xcolor", color: "xcolor", definecolor: "xcolor", colorbox: "xcolor",
  fcolorbox: "xcolor", pagecolor: "xcolor", geometry: "geometry", newgeometry: "geometry",
  restoregeometry: "geometry", fancyhf: "fancyhdr", fancyhead: "fancyhdr",
  fancyfoot: "fancyhdr", singlespacing: "setspace", onehalfspacing: "setspace",
  doublespacing: "setspace", setstretch: "setspace", justifying: "ragged2e",
  RaggedRight: "ragged2e", uline: "ulem", sout: "ulem", hl: "soul", st: "soul",
  enquote: "csquotes", xspace: "xspace", titleformat: "titlesec", titlespacing: "titlesec",
  setlist: "enumitem", newlist: "enumitem", lipsum: "lipsum", blindtext: "blindtext",
  todo: "todonotes", listoftodos: "todonotes", marginnote: "marginnote",
  ding: "pifont", euro: "eurosym", degree: "gensymb", celsius: "gensymb",
  foreignlanguage: "babel", selectlanguage: "babel",
  // Drawing and plots
  tikz: "tikz", usetikzlibrary: "tikz", draw: "tikz", node: "tikz", tikzset: "tikz",
  pgfplotsset: "pgfplots", addplot: "pgfplots",
  // Code and algorithms
  lstinline: "listings", lstset: "listings", lstinputlisting: "listings",
  lstdefinestyle: "listings", mintinline: "minted", inputminted: "minted",
  State: "algpseudocode", Require: "algpseudocode", Ensure: "algpseudocode",
  Procedure: "algpseudocode", EndProcedure: "algpseudocode",
  KwIn: "algorithm2e", KwOut: "algorithm2e", SetKwInOut: "algorithm2e",
  // Indexes, glossaries, boxes
  printindex: "makeidx",
  gls: "glossaries", makeglossaries: "glossaries", printglossaries: "glossaries",
  newacronym: "glossaries", ac: "acronym", acro: "acronym",
  nomenclature: "nomencl", printnomenclature: "nomencl",
  tcbset: "tcolorbox", newtcolorbox: "tcolorbox",
  ifthenelse: "ifthen", AtBeginEnvironment: "etoolbox", ifdefempty: "etoolbox",
  faIcon: "fontawesome5", faGithub: "fontawesome5", faLinkedin: "fontawesome5",
  faEnvelope: "fontawesome5", faPhone: "fontawesome5"
}));

/** Environments and their package, for "Environment x undefined". */
const ENVIRONMENT_PACKAGES = new Map(Object.entries({
  "align": "amsmath", "align*": "amsmath", "gather": "amsmath", "gather*": "amsmath",
  "multline": "amsmath", "multline*": "amsmath", "split": "amsmath", "aligned": "amsmath",
  "equation*": "amsmath", "cases": "amsmath", "pmatrix": "amsmath", "bmatrix": "amsmath",
  "vmatrix": "amsmath", "matrix": "amsmath", "proof": "amsthm",
  "tikzpicture": "tikz", "axis": "pgfplots", "circuitikz": "circuitikz",
  "algorithm": "algorithm", "algorithmic": "algpseudocode", "algorithm2e": "algorithm2e",
  "lstlisting": "listings", "minted": "minted",
  "subfigure": "subcaption", "subtable": "subcaption",
  "tabularx": "tabularx", "longtable": "longtable", "tabulary": "tabulary",
  "multicols": "multicol", "multicols*": "multicol", "landscape": "pdflscape",
  "sidewaysfigure": "rotating", "sidewaystable": "rotating", "wrapfigure": "wrapfig",
  "wraptable": "wrapfig", "comment": "comment", "tcolorbox": "tcolorbox",
  "mdframed": "mdframed", "framed": "framed", "spacing": "setspace",
  "enumerate*": "enumitem", "itemize*": "enumitem", "inparaenum": "paralist",
  "CJK": "CJKutf8", "adjustbox": "adjustbox"
}));

/**
 * Fonts a document asks for by name that TeX Live does not carry, and the
 * family TeX Live has in their place. Metric-compatible where one exists
 * (Carlito is Calibri's widths, Gelasio Georgia's, Arimo Arial's, Tinos
 * Times New Roman's), so a document laid out for the original keeps its
 * line breaks. A uis thesis template asking for Tahoma and Georgia failed on
 * every build for this.
 */
const FONT_ALTERNATIVES = new Map(Object.entries({
  "georgia": "Gelasio",
  "calibri": "Carlito",
  "cambria": "Caladea",
  "arial": "Arimo",
  "helvetica": "TeX Gyre Heros",
  "times new roman": "Tinos",
  "times": "TeX Gyre Termes",
  "courier new": "TeX Gyre Cursor",
  "courier": "TeX Gyre Cursor",
  "tahoma": "DejaVu Sans",
  "verdana": "DejaVu Sans",
  "segoe ui": "Noto Sans",
  "garamond": "EB Garamond",
  "palatino": "TeX Gyre Pagella",
  "palatino linotype": "TeX Gyre Pagella",
  "book antiqua": "TeX Gyre Pagella",
  "century gothic": "TeX Gyre Adventor",
  "consolas": "Inconsolata",
  "menlo": "DejaVu Sans Mono"
}));

/** pdfTeX's own primitives, which XeTeX and LuaTeX do not define. */
const PDFTEX_ONLY = /^\\pdf(?:info|output|pagewidth|pageheight|minorversion|compresslevel|objcompresslevel|suppresswarningpagegroup|glyphtounicode|gentounicode|strcmp|mdfivesum|filemoddate|filesize|catalog|trailerid|pagesattr|pageattr|adjustspacing|protrudechars)$/;

/** Which family a font name belongs to: `Tahoma Bold`, `Georgia-Italic`, `"[georgia.ttf]"`. */
function fontFamily(name) {
  const bare = String(name).replace(/^["[]+|["\]]+$/g, "").replace(/\.(?:ttf|otf|ttc)$/i, "")
    .replace(/[-_ ]?(?:Regular|Bold|Italic|Oblique|Light|Medium|Semibold|BoldItalic|It|Bd)$/i, "")
    .replace(/[-_ ](?:Regular|Bold|Italic|Oblique|Light|Medium|Semibold)$/i, "");
  return bare.trim().toLowerCase();
}

/**
 * The font family TeX Live has in place of one it does not.
 *
 * @param {string} name a family or file as the log names it
 * @returns {{font: string, replacement: string}|null}
 */
export function fontAlternative(name) {
  const family = fontFamily(name);
  const replacement = FONT_ALTERNATIVES.get(family);
  if (!replacement) return null;
  return { font: family.replace(/\b\w/g, (c) => c.toUpperCase()), replacement };
}

/** TeX Live families with the original's letter widths: a swap keeps the line breaks. */
const SAME_METRICS = new Set(["Gelasio", "Carlito", "Caladea", "Arimo", "Tinos"]);

const usepackage = (name) => `\\usepackage{${name}}`;

/** The source with comments and filecontents files blanked, every character still at its place. */
function codeOf(source) {
  const blank = (text) => text.replace(/[^\n]/g, " ");
  return String(source || "")
    .replace(/\\begin\s*\{(filecontents\*?)\}[\s\S]*?\\end\s*\{\1\}/g, blank)
    .replace(/((?:^|[^\\])(?:\\\\)*)(%[^\n]*)/gm, (_, before, comment) => before + blank(comment));
}

/** Past a command's arguments at `at`: [options]{names}[date], or null when one does not close. */
function argumentsEnd(code, at) {
  let end = at;
  for (const open of ["[", "{", "["]) {
    const next = end + /^[ \t]*\n?[ \t]*/.exec(code.slice(end))[0].length;
    if (code[next] !== open) { if (open === "{") return null; continue; }
    const close = open === "[" ? "]" : "}";
    let braces = 0;
    let i = next + 1;
    for (; i < code.length; i++) {
      if (code[i] === "\\") i++;
      else if (braces === 0 && code[i] === close) break;
      else if (code[i] === "{") braces++;
      else if (code[i] === "}") braces--;
    }
    if (i >= code.length) return null;
    end = i + 1;
  }
  return end;
}

/** Commands named \if... that take their branches as arguments, with no \fi (etoolbox, ifthen), and \iff. */
const NO_FI = /^\\if(?:f|thenelse|def(?!ined)[a-z]*|undef|blank|str[a-z]*|bool|toggle|cs(?!name)[a-z]+|num(?:comp|equal|greater|less|odd)|dim[a-z]+|patchable|in[a-z]*list[a-z]*|empty)\*?$/;

/** Packages that ask to be loaded after hyperref; any other goes before it, as hyperref asks. */
const AFTER_HYPERREF = new Set(["cleveref", "glossaries", "bookmark"]);

/**
 * Where a hint's \usepackage line (`add`) goes in a document: after its last
 * package, or before hyperref and cleveref, which must come late (amsmath
 * after cleveref is an error), or after \documentclass in a document that
 * loads none. Only a load that always runs is gone by: beside one inside
 * \ifxetex ... \fi, or in a macro's or a hook's argument, the new line
 * would be loaded by some engines only, or not when it is needed.
 * @param {string} source the document, with \n line endings
 * @param {string} add the line, `\usepackage{name}`
 * @returns {{at: number, insert: string, line: number, already?: undefined}|{already: true, line: number}|null}
 *   what to insert and the line it ends up on; `already` with the line that
 *   loads the package; null for a file with no \documentclass
 */
export function preambleLine(source, add) {
  const text = String(source || "");
  const code = codeOf(text);
  const body = code.search(/\\begin\s*\{document\}/);
  const head = body < 0 ? code : code.slice(0, body);
  const lineOf = (at) => text.slice(0, at).split("\n").length;
  const named = /\{([^}]*)\}/.exec(add);
  const wanted = named ? named[1].trim() : "";

  let classEnd = null;
  let braces = 0;
  let branches = 0;
  const loads = [];
  const token = /\\(?:[A-Za-z@]+|[^])|[{}]/g;
  for (let m; (m = token.exec(head));) {
    const word = m[0];
    if (word === "{") braces++;
    else if (word === "}") braces = Math.max(0, braces - 1);
    else if (word === "\\newif") token.exec(head);   // the switch it names is not one being tested
    else if (word === "\\fi") branches = Math.max(0, branches - 1);
    else if (/^\\if/.test(word) && !NO_FI.test(word)) branches++;
    else if (word === "\\documentclass" || word === "\\usepackage" || word === "\\RequirePackage") {
      const end = argumentsEnd(head, token.lastIndex);
      if (end === null) continue;
      if (word === "\\documentclass") classEnd ??= end;
      else {
        const names = /\{([^{}]*)\}(?:\s*\[[^\]]*\])?$/.exec(head.slice(m.index, end));
        loads.push({ at: m.index, end, names: names ? names[1].split(",").map((name) => name.trim()) : [],
                     always: classEnd !== null && !braces && !branches });
      }
      token.lastIndex = end;
    }
  }
  if (classEnd === null) return null;
  const has = loads.find((load) => load.names.includes(wanted));
  if (has) return { already: true, line: lineOf(has.at) };

  const always = loads.filter((load) => load.always);
  const late = !AFTER_HYPERREF.has(wanted) && always.find((load) => load.names.some((name) => name === "hyperref" || name === "cleveref"));
  if (late) {
    const start = head.lastIndexOf("\n", late.at) + 1;
    const at = head.slice(start, late.at).trim() ? late.at : start;
    return { at, insert: `${add}\n`, line: lineOf(at) };
  }
  const end = always.length ? always[always.length - 1].end : classEnd;
  // After the rest of its line when that is blank or a comment; else the
  // line is split there, and what followed goes on below.
  const newline = head.indexOf("\n", end);
  const rest = head.slice(end, newline < 0 ? head.length : newline);
  if (!rest.trim() && (newline >= 0 || body < 0)) {
    const at = newline < 0 ? text.length : newline;
    return { at, insert: `\n${add}`, line: lineOf(at) + 1 };
  }
  return { at: end, insert: `\n${add}\n`, line: lineOf(end) + 1 };
}

/** The font an error names: fontspec's "The font "X" cannot be found", or `! Font TU/X(0)/... =X at ...`. */
function fontOf(error) {
  if (error.font) return error.font;
  const text = `${error.message} ${error.more || ""}`;
  const fontspec = text.match(/The font "([^"]+)" cannot be found/);
  if (fontspec) return fontspec[1];
  const font = error.message.match(/^Font \S+?=(.+?) at [\d.]+pt not loadable/);
  return font ? font[1].replace(/^"|"$/g, "").replace(/[:/].*$/, "") : null;
}

/**
 * TeX's message for an argument still open when its file ended. TeX can only
 * say where the file ended, so the error sits on the document's last line
 * and the brace that was never closed is anywhere above it: a compile
 * benchmark's `\foreach ... {%` left open eighteen lines before the end
 * read as an error at `\end{document}`. The page reads the file and asks
 * unclosedBrace() which brace it was.
 */
export const RUNAWAY = /^File ended while scanning use of/;

/** Environments whose body is not TeX: braces in them are text. */
const VERBATIM = new Set(["verbatim", "verbatim*", "Verbatim", "Verbatim*", "BVerbatim", "lstlisting",
  "minted", "comment", "filecontents", "filecontents*"]);

/**
 * The first `{` in a source that no `}` closes: its line (from 1) and that
 * line's text, or null when every brace is closed. A comment, an escaped
 * brace (`\{`), a `\verb` and a verbatim environment's body are not TeX's
 * braces and are passed over. The outermost unclosed brace is the one TeX
 * was reading an argument for when the file ended: what follows it, braces
 * and all, was that argument.
 *
 * @param {string} source
 * @returns {{line: number, text: string, open: number}|null} `open`: how many are unclosed
 */
export function unclosedBrace(source) {
  const text = String(source ?? "");
  const open = [];
  let line = 1;
  let lineStart = 0;
  const lineOf = (from) => {
    for (; lineStart < from;) {
      const nl = text.indexOf("\n", lineStart);
      if (nl < 0 || nl >= from) break;
      line++;
      lineStart = nl + 1;
    }
    return line;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "%") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
    } else if (ch === "\\") {
      const word = /^[A-Za-z@]+\*?/.exec(text.slice(i + 1, i + 40));
      if (!word) { i++; continue; }
      const name = word[0];
      if (name === "verb" || name === "verb*") {
        const delimiter = text[i + 1 + name.length];
        const end = delimiter && delimiter !== "\n" ? text.indexOf(delimiter, i + 2 + name.length) : -1;
        const nl = text.indexOf("\n", i);
        i = end >= 0 && (nl < 0 || end < nl) ? end : i + name.length;
        continue;
      }
      if (name === "begin") {
        const env = /^\s*\{([^{}\n]+)\}/.exec(text.slice(i + 6, i + 80));
        if (env && VERBATIM.has(env[1])) {
          const close = text.indexOf(`\\end{${env[1]}}`, i + 6 + env[0].length);
          if (close < 0) break;
          i = close + `\\end{${env[1]}}`.length - 1;
          continue;
        }
      }
      i += name.length;
    } else if (ch === "{") {
      open.push(i);
    } else if (ch === "}") {
      open.pop();
    }
  }
  if (!open.length) return null;
  const at = open[0];
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const to = text.indexOf("\n", at);
  return { line: lineOf(at + 1), text: text.slice(from, to < 0 ? text.length : to).replace(/\r$/, "").trim(), open: open.length };
}

/** A line of source as a hint quotes it: at most 72 characters. */
function quoted(line) {
  return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

/**
 * A hint for one parsed error.
 *
 * @param {{message: string, more?: string, command?: string, file?: string|null}} error from log.js parse()
 * @param {{engine?: string}} [log] the parsed log, for the engine that ran
 * @param {{source?: string|null}} [context] the text of the file the error is in, when the page has it
 * @returns {{text: string, add?: string, line?: number}|null} `add` is a line the preamble can take (preambleLine());
 *   `line`, where the error's cause is when that is not where TeX stopped
 */
export function hintFor(error, log = {}, { source = null } = {}) {
  const message = String(error.message || "");
  const text = `${message} ${error.more || ""}`;
  const engine = String(log.engine || "").toLowerCase();
  const unicodeEngine = /xetex|luatex|luahbtex/.test(engine);

  if (RUNAWAY.test(message) && source != null) {
    const brace = unclosedBrace(source);
    if (brace) {
      return {
        text: `The { on line ${brace.line} is never closed, so everything after it was read as one argument until the file ended: ` +
              `"${quoted(brace.text)}". Add the } that ends it.`,
        line: brace.line
      };
    }
  }

  if (/^Undefined control sequence/.test(message)) {
    const command = error.command;
    if (command && unicodeEngine && PDFTEX_ONLY.test(command)) {
      return { text: `${command} is a pdfTeX command, and this compile ran ${engine.includes("xe") ? "XeLaTeX" : "LuaLaTeX"}. Compile with pdfLaTeX, or remove it (hyperref's \\hypersetup sets the PDF's details on every engine).` };
    }
    const pkg = command && COMMAND_PACKAGES.get(command.slice(1));
    if (pkg) return { text: `${command} comes from the ${pkg} package, which is not loaded. Add it to the preamble.`, add: usepackage(pkg) };
    return { text: command
      ? `${command} is not defined here: a typo, or a command from a package the document does not load.`
      : "A command on this line is not defined: a typo, or a command from a package the document does not load." };
  }

  const environment = message.match(/^LaTeX Error: Environment (\S+) undefined/);
  if (environment) {
    const pkg = ENVIRONMENT_PACKAGES.get(environment[1]);
    if (pkg) return { text: `The ${environment[1]} environment comes from the ${pkg} package, which is not loaded.`, add: usepackage(pkg) };
    return { text: `No package loaded defines the ${environment[1]} environment: check its spelling, or load the package that provides it.` };
  }

  const font = fontOf(error);
  if (font) {
    const alt = fontAlternative(font);
    if (alt) {
      return {
        text: `${alt.font} is a commercial font that TeX Live does not include. Replace "${alt.font}" with "${alt.replacement}" where the document names it (\\setmainfont, \\newfontfamily, ...)` +
              (SAME_METRICS.has(alt.replacement) ? `: it has the same letter widths, so the layout stays.` : `, which TeX Live has.`)
      };
    }
    return { text: `The font "${font}" is not installed where this compile ran. Use a font TeX Live carries, or add its font files to the project and name the file.` };
  }

  const missing = message.match(/^(?:LaTeX Error: )?File `([^']+)' not found/);
  if (missing) {
    const name = missing[1];
    if (/\.(?:sty|cls)$/.test(name)) return { text: `${name} is not available: the package name may be misspelt, or the package is not in TeX Live.` };
    return { text: `${name} was not found. Paths are relative to the main document and case-sensitive: check the folder, the spelling and the extension.` };
  }

  const rules = [
    [/^Missing \$ inserted/, "A math-only symbol (_, ^, \\alpha, ...) is outside math mode, or a $ was left open. Wrap the math in $...$, or write \\_ for an underscore in text."],
    [/^Misplaced alignment tab character &/, "An & outside a table or an align. In text, write \\& for an ampersand."],
    [/^Extra alignment tab has been changed to \\cr/, "This table row has more & than the table has columns: add a column to the tabular's specification, or remove an &."],
    [/^LaTeX Error: Missing \\begin\{document\}/, "Something is typeset before \\begin{document}: stray text in the preamble, or an error just before this line."],
    [/^LaTeX Error: Can be used only in preamble/, "This command belongs before \\begin{document}; \\usepackage in particular."],
    [/^LaTeX Error: \\begin\{(\S+)\} on input line \d+ ended by \\end\{(\S+)\}/, "An \\end does not match the \\begin it closes: an environment is closed twice, closed in the wrong order, or misspelt."],
    [/^LaTeX Error: Lonely \\item|^LaTeX Error: Something's wrong--perhaps a missing \\item/, "An \\item outside a list, or a list (itemize, enumerate) with no \\item in it."],
    [/^LaTeX Error: There's no line here to end/, "A \\\\ (or \\newline) where no line has started: at the start of a paragraph or after a blank line. Remove it, or use \\vspace for space."],
    [/^Double (?:superscript|subscript)/, "Two ^ or _ on one symbol: group them, as x^{a^b} or {x^a}^b."],
    [/^Missing number, treated as zero/, "A number or length was expected here. A [ right after \\\\ is read as a length: write \\\\ \\relax [ or {[}."],
    [/^Illegal unit of measure/, "A length needs a unit: 2cm, 10pt, 0.5\\textwidth."],
    [/^LaTeX Error: Option clash for package (\S+)/, "This package is loaded twice with different options, perhaps once by the class. Load it once, or pass the options with \\PassOptionsToPackage before \\documentclass."],
    [/^LaTeX Error: Command \S+ already defined/, "This name is taken, often by a package. Choose another name, or use \\renewcommand to redefine it on purpose."],
    [/^LaTeX Error: Unknown graphics extension/, "This image format cannot be used by this compiler: pdfLaTeX takes .pdf, .png and .jpg (convert .eps or .svg first)."],
    [/^LaTeX Error: Too many unprocessed floats/, "Too many figures and tables waiting for a place. Add \\clearpage between them, or text."],
    [/^LaTeX Error: Not in outer par mode/, "A figure or table inside a box, a minipage or another float. Use \\captionof inside a minipage instead."],
    [/^LaTeX Error: Unicode character .* not set up for use with LaTeX/, "pdfLaTeX cannot typeset this character. Compile with XeLaTeX or LuaLaTeX, or write it as a LaTeX command."],
    [/^Package inputenc Error: Invalid UTF-8 byte sequence/, "The file is not saved as UTF-8. Save it as UTF-8, or use \\usepackage[latin1]{inputenc} if it is Latin-1."],
    [/^Paragraph ended before \S+ was complete/, "A blank line inside a command's argument, or a missing }."],
    [/^File ended while scanning use of/, "A { or a \\begin that is never closed before the file ends."],
    [/^Too many \}'s|^Extra \}, or forgotten/, "A } with no { to close: an extra brace, or a $ or \\begin missing before it."],
    [/^Missing \} inserted/, "A { is never closed, or math is ended inside a group."],
    [/^Argument of \S+ has an extra \}/, "A fragile command in a moving argument (a \\caption or \\section title), or unbalanced braces. Put \\protect before the command."],
    [/^Dimension too large/, "A length or coordinate is beyond TeX's limit (about 5.7 m). pgfplots data far from the axis's range does this."],
    [/^TeX capacity exceeded/, "TeX ran out of room: usually a command that calls itself without end."],
    [/^LaTeX Error: \\verb illegal in argument|^LaTeX Error: \\verb ended by end of line/, "\\verb cannot go inside another command's argument (a \\caption, a \\section). Use \\texttt with escaped characters."],
    [/^Package natbib Error: Bibliography not compatible with author-year/, "The bibliography style gives numbers, natbib expects author and year. Load natbib with [numbers], or use an author-year style."],
    [/^Package xcolor Error: Undefined color/, "This colour name is not defined: define it with \\definecolor, or load xcolor with [dvipsnames] or [svgnames] for the named colours."],
    [/^Emergency stop/, "TeX stopped at the first error it could not continue from; the messages above say why."],
    [/==> Fatal error occurred, no output PDF file produced/, "pdfLaTeX and LuaLaTeX write no PDF at all when TeX stops like this, even for the pages before the stop; XeLaTeX keeps those pages. Fix the error above and the whole document compiles."],
    [/^\\pdfendlink ended up in different nesting level|^pdfTeX error \(\\pdfendlink\)/, "A link (a \\href or \\cite) is split over a page break. Rewording the line, or [hidelinks] to draw no boxes, avoids it."]
  ];
  for (const [pattern, hint] of rules) {
    if (pattern.test(text)) return { text: hint };
  }
  return null;
}
