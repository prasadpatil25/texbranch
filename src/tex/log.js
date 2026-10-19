// What pdflatex said, turned into something a page can act on.
//
// The log is the compiler's only channel for failure. pdflatex exits 1 for a
// missing backslash and 0 for a missing citation, and both still write a PDF,
// so an exit code alone cannot tell a user whether their document built. This
// turns the transcript into errors with file-and-line, warnings worth showing,
// and the page count the gate asked for.
//
// Grounded in real output rather than a description of it: the fixtures in the
// tests are logs pdflatex actually wrote, on MiKTeX and on shapes TeX Live
// produces (which hard-wraps at about 79 columns where MiKTeX does not wrap at
// all). Two habits fall out of that: a warning's continuation lines are joined
// before it is classified, and the file a message belongs to is recovered from
// the `(path` opens in the stream, because a message about a .sty file appears
// while that file is being read, not on a line of its own.

/** Block starts: lines that can begin a construct, so nothing before them is a continuation. */
const BLOCK_START =
  /^(!\s|!$|\(.*\.(?:tex|sty|cls|bib|fd|cfg|def|clo|bst)\b|LaTeX(?:\s\w+)?\s(?:Warning|Error|Info)|Package\s+\S+\s(?:Warning|Error|Info)|Class\s+\S+\s(?:Warning|Error)|pdfTeX\s+(?:Warning|Error)|Font(?:\sshape)?\sWarning|Overfull\s|Underfull\s|No\s(?:file|pages)|Output\s+written|Transcript\s+written|\*\*\*|Here\s+is\s+how\s+much|\{.*\}|<|\[|\()/;

/** The `l.<n>` line that follows an error carries the source line number. */
const LINE_REF = /^l\.(\d+)\s?(.*)$/;

/** `Output written on main.pdf (12 pages, 276357 bytes).` and its empty cousin. */
// The name is quoted when it has a space -- `Output written on "Resume
// v0.2.pdf" (1 page, ...)` -- and a bare \S+ missed the page count for it.
const OUTPUT_WRITTEN = /^Output written on (?:"[^"]+"|\S+) \((\d+) pages?, (\d+) bytes?\)\./;
const NO_PAGES = /^No pages of output\./;

/** A file being opened. TeX Live writes ./rel/path; MiKTeX writes C:\abs\path. */
// A name can hold spaces, and TeX Live 2024 writes it bare: the image's own
// pdflatex logged `(./ch dir/my chapter.tex` (testdata/tex/spaced.log). A
// match that stopped at whitespace never pushed that file, and its errors
// were charged to whichever file had opened before it. So the name runs to
// the first known extension that ends a word; a quoted name (MiKTeX's habit
// for spaces) is taken whole.
const EXT = "(?:tex|sty|cls|bib|fd|cfg|def|clo|bst)";
const FILE_OPEN = new RegExp(`\\((?:"([^"]+\\.${EXT})"|([^()"\\n]*?\\.${EXT})(?=[\\s)]|$))`);
const FILE_OPEN_ALL = new RegExp(FILE_OPEN.source, "g");

/**
 * Parse a pdflatex (or bibtex) transcript.
 *
 * @param {string} text the whole log
 * @returns {{
 *   banner: string, engine: string, pages: number|null, outputBytes: number|null,
 *   noPages: boolean, fatal: boolean,
 *   errors: Array<{message: string, file: string|null, line: number|null, context: string}>,
 *   warnings: Array<{kind: string, message: string, file: string|null, line: number|null}>,
 *   citations: Array<{name: string, page: number|null, line: number|null}>,
 *   references: Array<{name: string, page: number|null, line: number|null}>,
 *   missingFiles: string[]
 * }}
 */
export function parse(text) {
  const lines = (text || "").split(/\r?\n/);
  const result = {
    banner: lines[0] || "",
    engine: engineName(lines[0] || ""),
    pages: null,
    outputBytes: null,
    noPages: false,
    fatal: false,
    errors: [],
    warnings: [],
    citations: [],
    references: [],
    missingFiles: []
  };

  // The open-file stack. A `(` that names a file pushes with the nesting depth
  // it opened at; every later `(` raises that depth and every `)` lowers it.
  // The file pops when its own group closes. But a group that opened with a
  // named file can close bare -- `) ` with no path -- so a `)` at the depth the
  // file opened at pops it regardless of what the line looks like. Counting
  // depth is what keeps prose like "(see the transcript file)" from desyncing
  // the stack: such a parenthesis raises the depth it opened at and lowers it
  // again, landing back where it started without touching the file.
  const stack = [];
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const before = depth;

    let opens = 0, closes = 0;
    for (const ch of line) {
      if (ch === "(") opens++;
      else if (ch === ")") closes++;
    }
    depth += opens - closes;

    // Every file a line opens, each at the depth its own parenthesis opened
    // at: `(./main.tex (./chapters/a.tex` is two files, the second inside the
    // first. Pushing only the first charged the inner file's errors to the
    // outer one. TeX Live writes ./rel/path and MiKTeX bare or absolute; the
    // ./ is cwd bookkeeping, not identity, so it goes.
    for (const open of line.matchAll(FILE_OPEN_ALL)) {
      const head = line.slice(0, open.index);
      let level = before;
      for (const ch of head) {
        if (ch === "(") level++;
        else if (ch === ")") level--;
      }
      stack.push({ file: (open[1] ?? open[2]).replace(/^\.\//, ""), depth: level + 1 });
    }

    // Pop in reverse order of depth, deepest first, so two files closed on one
    // line both come off.
    while (stack.length && stack[stack.length - 1].depth > depth) stack.pop();

    const output = line.match(OUTPUT_WRITTEN);
    if (output) {
      result.pages = Number(output[1]);
      result.outputBytes = Number(output[2]);
    }
    if (NO_PAGES.test(line)) result.noPages = true;
    if (/^! ==> Fatal error occurred/.test(line) || /^! Emergency stop\./.test(line)) {
      result.fatal = true;
    }

    // A file-not-found is both an error and a name the panel lists; record it
    // in both rather than making a UI re-derive one from the other.
    const missing = line.match(/^! (?:LaTeX Error: )?File `([^']+)' not found\./);
    if (missing) result.missingFiles.push(missing[1]);

    // babel reports a missing language definition inside its own error, with
    // the file name wrapped onto continuation lines:
    //   ! Package babel Error: Unknown option 'ngerman'. Either you misspelled it
    //   (babel)                or the language definition file ngerman.ldf
    //   (babel)                was not found.
    // The file is as missing as one LaTeX names directly, so it lands in the
    // same list.
    if (/^! Package babel Error: Unknown option '/.test(line)) {
      const joined = [line,
        ...lines.slice(i + 1, i + 4).map((l) => l.replace(/^\(\w+\)\s*/, ""))].join(" ");
      const language = joined.match(/language definition file (\S+\.ldf) was not found/);
      if (language) result.missingFiles.push(language[1]);
    }

    // XeTeX and LuaLaTeX name a font, not a file, when the machine does not
    // have it. The run beneath a document that named one:
    //   ! Font TU/Lato(0)/m/n/14.4=Lato at 14.4pt not loadable: Metric (TFM)
    //   file or installed font not found.
    // followed by the METAFONT fallback trying to build the name as a font:
    //   ! I can't find file `Lato'.
    // and, when the document set the family through fontspec directly:
    //   ! Package fontspec Error: The font "Lato" cannot be found.
    // All three name something an owner map can resolve to a package, so all
    // three land in missingFiles. The same name can arrive twice -- the
    // fallback repeats what the Font line already said -- and two entries
    // resolve to one install, so repetition costs nothing.
    const font = line.match(/^! Font [^=\s]+=(\S+) at [\d.]+pt not loadable:/);
    if (font) result.missingFiles.push(font[1]);
    const fontFallback = line.match(/^! I can't find file `([^']+)'\.$/);
    if (fontFallback) result.missingFiles.push(fontFallback[1]);
    const fontspec = line.match(/^! Package fontspec Error: The font "([^"]+)" cannot be found/);
    if (fontspec) result.missingFiles.push(fontspec[1]);

    if (line.startsWith("! ")) {
      result.errors.push(parseError(lines, i, stack));
      continue;
    }

    const warning = matchWarning(line);
    if (warning) {
      const { message, consumed } = joinContinuations(lines, i, warning.raw);
      i += consumed;
      result.warnings.push(classifyWarning(message, currentFile(stack)));
      continue;
    }
  }

  // Citations and references are warnings the compile panel counts separately:
  // they are what makes a paper wrong rather than merely untidy, and the gate
  // in the spike checked them by name.
  for (const warning of result.warnings) {
    if (warning.kind === "citation") {
      result.citations.push({
        name: warning.name, page: warning.page, line: warning.line, file: warning.file
      });
    } else if (warning.kind === "reference") {
      result.references.push({
        name: warning.name, page: warning.page, line: warning.line, file: warning.file
      });
    }
  }

  // A file-not-found is both an error block and a missing-file entry; keep the
  // error list as the single place a UI reads failures from.
  return result;
}

/** The engine and distribution, from the banner's first line. */
function engineName(banner) {
  const engine = banner.match(/^(?:This is )?([\w.+-]+)/);
  return engine ? engine[1] : "";
}

/** Innermost file the log was reading. */
function currentFile(stack) {
  return stack.length ? stack[stack.length - 1].file : null;
}

/**
 * One `! ` block: the message, the `l.<n>` line number, and the source line
 * itself, which TeX prints beneath the number with a caret's worth of spaces.
 */
function parseError(lines, i, stack) {
  let message = lines[i].slice(2).trim();
  let line = null;
  let context = "";
  let consumed = 0;

  for (let j = i + 1; j < lines.length && j <= i + 6; j++) {
    const next = lines[j];
    const lineRef = next.match(LINE_REF);
    if (lineRef) {
      line = Number(lineRef[1]);
      context = lineRef[2].trim();
      // The line after l.<n> is the remainder of the source line, padded with
      // the spaces a caret would occupy. It belongs to the error, not to
      // whatever follows.
      if (j + 1 < lines.length && /^ {4,}\S/.test(lines[j + 1])) {
        context = (context + lines[j + 1].trim()).trim();
        consumed = j + 1 - i;
      } else {
        consumed = j - i;
      }
      break;
    }
    if (next.startsWith("! ") || /^LaTeX Warning:/.test(next)) break;
  }

  return { message, file: currentFile(stack), line, context };
}

/**
 * A line that begins a warning. Returns its raw text (which may already be
 * wrapped) or null.
 */
function matchWarning(line) {
  const m =
    line.match(/^(LaTeX (?:Font )?Warning: .*)$/) ||
    line.match(/^(Package (\S+) Warning: .*)$/) ||
    line.match(/^(Class (\S+) Warning: .*)$/) ||
    line.match(/^(Overfull \\hbox .*)$/) ||
    line.match(/^(Underfull \\hbox .*)$/);
  return m ? { raw: m[1] } : null;
}

/**
 * Join a warning's wrapped lines.
 *
 * TeX Live hard-wraps at about 79 columns with no indent, so a citation
 * warning can end its name on one line and `undefined on input line 12.` on
 * the next, and a line-by-line search sees neither. Continuation stops at a
 * blank line, at the next block, or after four lines -- enough for the longest
 * warning seen in the fixtures, short enough that an unwrapped warning never
 * eats the paragraph after it.
 */
function joinContinuations(lines, start, raw) {
  let message = raw;
  let consumed = 0;
  for (let j = start + 1; j < lines.length && consumed < 4; j++) {
    const next = lines[j];
    if (!next.trim() || BLOCK_START.test(next)) break;
    message += " " + next.trim();
    consumed++;
  }
  return { message, consumed };
}

/** What kind of warning this is, and where it points. */
function classifyWarning(message, file) {
  const citation = message.match(
    /Citation `([^']+)' on page (\d+) undefined on input line (\d+)/
  );
  if (citation) {
    return {
      kind: "citation", message, file, name: citation[1],
      page: Number(citation[2]), line: Number(citation[3])
    };
  }

  const reference = message.match(
    /Reference `([^']+)' on page (\d+) undefined on input line (\d+)/
  );
  if (reference) {
    return {
      kind: "reference", message, file, name: reference[1],
      page: Number(reference[2]), line: Number(reference[3])
    };
  }

  // Boxes: "in paragraph at lines 5--6" (TeX Live, a range) or "detected at
  // line 7" (MiKTeX, a single line), with the offending material on the lines
  // after. Both give a line to mark in the editor. The two shapes are matched
  // separately: an optional group on the end of a non-greedy match succeeds
  // without ever reaching the number.
  const range = message.match(/^(Overfull|Underfull) \\hbox.*?at lines (\d+)--(\d+)/);
  const single = message.match(/^(Overfull|Underfull) \\hbox.*?at line (\d+)/);
  if (range || single) {
    const kind = (range || single)[1] === "Overfull" ? "overfull" : "underfull";
    return {
      kind, message, file,
      line: range ? Number(range[2]) : Number(single[2]),
      endLine: range ? Number(range[3]) : null
    };
  }
  if (/^(Overfull|Underfull) \\hbox/.test(message)) {
    return {
      kind: message.startsWith("Overfull") ? "overfull" : "underfull",
      message, file, line: null, endLine: null
    };
  }

  if (/Rerun to get cross-references right|There were undefined references/.test(message)) {
    return { kind: "rerun", message, file, line: null };
  }

  return { kind: "other", message, file, line: null };
}
