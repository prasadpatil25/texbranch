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

/** TeX Live's max_print_line: a log line this long was cut there, not ended. */
const MAX_PRINT_LINE = 79;

/** The `l.<n>` line that follows an error carries the source line number. */
const LINE_REF = /^l\.(\d+)\s?(.*)$/;

/**
 * The most lines of the log an entry's excerpt carries (`excerpt` on each
 * error and warning): what the log view shows when a card is opened, the
 * lines TeX wrote for that entry, as Overleaf's does.
 */
const EXCERPT_LINES = 20;

/** A line that begins another entry, where an excerpt stops. */
const ENTRY_START = /^(?:! |LaTeX (?:\w+ )?(?:Warning|Error|Info)|Package \S+ (?:Warning|Error|Info)|Class \S+ (?:Warning|Error)|Overfull |Underfull |pdfTeX (?:warning|error)|Output written|\(\.?\/|\[\d)/;

/**
 * The last line of the error starting at line i: its message, the `l.<n>`
 * line and the source line's rest below it, then TeX's help text up to the
 * blank line that ends it. LaTeX's own errors put blank lines before the
 * `l.<n>` line (`See the LaTeX manual ...`), so the blank line that ends an
 * error is the first after its `l.<n>`; an error with none (a fatal one, a
 * log cut short) ends at its first blank line.
 */
function errorEnd(lines, i) {
  let ref = -1;
  for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
    if (LINE_REF.test(lines[j])) { ref = j; break; }
    if (lines[j].startsWith("! ")) break;
  }
  let end = ref >= 0 ? ref : i;
  if (ref >= 0 && ref + 1 < lines.length && /^ {4,}\S/.test(lines[ref + 1])) end = ref + 1;
  while (end + 1 < lines.length && end - i < EXCERPT_LINES && lines[end + 1].trim() !== "" &&
         !ENTRY_START.test(lines[end + 1])) end++;
  return end;
}

/**
 * An error in `-file-line-error` form, which GitHub's runner compiles with:
 * `./main.tex:12: Undefined control sequence.` where the default is
 * `! Undefined control sequence.` Read only in the `!` form, no error of any
 * GitHub build was ever parsed -- the panel said "No problems reported." under
 * every failed build, and no missing file was named. The file is a path with
 * an extension (spaces allowed, no parentheses or colons past a drive letter).
 */
const FILE_LINE_ERROR = /^((?:\.{1,2}\/|\/|[A-Za-z]:[\\/])?[^\s:()][^:()]*?\.[A-Za-z][A-Za-z0-9]*):(\d+): (.+)$/;

/**
 * LuaTeX's error in Lua code a document runs, which has no `!` line:
 *   [\directlua]:1: module 'x' not found:
 *   	no field package.preload['x']
 *   	[kpse lua searcher] file not found: 'x'
 *   l.4 ...e.\directlua{require('x')}
 *   !  ==> Fatal error occurred, no output PDF file produced!
 * (LuaHBTeX 1.22, BusyTeX). Unread, the panel showed the fatal line alone.
 * It is read as `! LuaTeX error ...`; the error a `.lua` file raises is
 * already the file:line form above.
 */
const LUA_ERROR = /^(?:\[\\\w+\]|\[string "[^"]*"\]):\d+: .+$/;

/** The module a Lua `require` could not find: a file the tree or the mirror may have. */
const LUA_MODULE_MISSING = /^(?:\[\\\w+\]|\[string "[^"]*"\]):\d+: module '([^']+)' not found:/;

/** `Output written on main.pdf (12 pages, 276357 bytes).` and its empty cousin. */
// The name is quoted when it has a space -- `Output written on "Resume
// v0.2.pdf" (1 page, ...)` -- and a bare \S+ missed the page count for it.
// XeTeX writing a PDF hands its pages to xdvipdfmx and never learns the
// size: `Output written on main.pdf (1 page).` Required, the bytes left every
// machine XeLaTeX compile without a page count.
const OUTPUT_WRITTEN = /^Output written on (?:"[^"]+"|\S+) \((\d+) pages?(?:, (\d+) bytes?)?\)\./;
const NO_PAGES = /^No pages of output\./;

/**
 * A program run through shell escape -- \write18, \ShellEscape, expl3's
 * \sys_shell_now:n -- as TeX records it: `runsystem(<command>)...<status>.`,
 * the status one of web2c's. `executed` is all TeX knows: the shell ran the
 * line, and a program it could not find answers only on the console
 * (`sh: latexminted: not found`), never in the log.
 */
const RUNSYSTEM = /^runsystem\((.*)\)\.\.\.(executed safely \(allowed\)|executed|disabled \(restricted\)|disabled|clobbered|quotation error in system command)\.$/;
const SHELL_STATUS = {
  "executed": "executed", "executed safely (allowed)": "allowed",
  "disabled (restricted)": "restricted", "disabled": "disabled",
  "clobbered": "clobbered", "quotation error in system command": "quotation"
};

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
 *   errors: Array<{message: string, file: string|null, line: number|null, context: string,
 *                  more?: string, command?: string, font?: string, excerpt: string}>,
 *   warnings: Array<{kind: string, message: string, file: string|null, line: number|null}>,
 *   citations: Array<{name: string, page: number|null, line: number|null}>,
 *   references: Array<{name: string, page: number|null, line: number|null}>,
 *   missingFiles: string[],
 *   shell: Array<{command: string, program: string|null, status: string|null}>
 * }}
 */
export function parse(text) {
  // An error in file:line: form is read as the `!` form it stands for, with
  // its own file and line kept: everything below knows the `!` form.
  const at = new Map();
  // The log's own lines, for each entry's excerpt: what TeX wrote, file:line
  // form and all.
  const raw = (text || "").split(/\r?\n/);
  const lines = raw.map((line, i) => {
    if (LUA_ERROR.test(line)) return `! LuaTeX error ${line}`;
    const fle = line.match(FILE_LINE_ERROR);
    if (!fle) return line;
    at.set(i, { file: fle[1].replace(/^\.\//, ""), line: Number(fle[2]) });
    return `! ${fle[3]}`;
  });
  const excerpt = (from, to) => raw.slice(from, Math.min(to, from + EXCERPT_LINES - 1) + 1)
    .map((line) => line.replace(/\s+$/, "")).join("\n").replace(/\n+$/, "");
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
    missingFiles: [],
    shell: []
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
      result.outputBytes = output[2] === undefined ? null : Number(output[2]);
    }
    if (NO_PAGES.test(line)) result.noPages = true;
    if (/^! ==> Fatal error occurred/.test(line) || /^! Emergency stop\./.test(line)) {
      result.fatal = true;
    }

    // A file-not-found is both an error and a name the panel lists; record it
    // in both rather than making a UI re-derive one from the other.
    const missing = line.match(/^! (?:LaTeX Error: )?File `([^']+)' not found\./);
    if (missing) result.missingFiles.push(missing[1]);

    // A Lua module is its file: require('luaxml-mod-xml') looks for
    // luaxml-mod-xml.lua through kpathsea, and the owner map names that.
    const module = raw[i].match(LUA_MODULE_MISSING);
    if (module) result.missingFiles.push(/\.lua$/.test(module[1]) ? module[1] : `${module[1]}.lua`);

    // fontenc's own wording names the encoding file, not `File ... not
    // found`: raleway's type1 branch asks for [OT1,LY1,T1]{fontenc}, and the
    // image carried raleway but not ly1, so the pass failed on a file the
    // owner map could install.
    const encoding = line.match(/^! Package fontenc Error: Encoding file `([^']+)' not found\./);
    if (encoding) result.missingFiles.push(encoding[1]);

    // babel reports a missing language definition inside its own error, with
    // the file name wrapped onto continuation lines:
    //   ! Package babel Error: Unknown option 'ngerman'. Either you misspelled it
    //   (babel)                or the language definition file ngerman.ldf
    //   (babel)                was not found.
    // The file is as missing as one LaTeX names directly, so it lands in the
    // same list.
    //
    // babel 26 (TeX Live 2026, errbabel.def) no longer names the file:
    //   ! Package babel Error: Unknown option 'spanish'.
    //   (babel)                Suggested actions:
    //   (babel)                * Make sure you haven't misspelled it
    //   (babel)                * Check in the babel manual that it's supported
    //   (babel)                * If supported and it's a language, you may
    //   (babel)                  need in some distributions a separate
    //   (babel)                  installation
    // An option babel does not know is a language whose .ldf it did not find,
    // or a misspelling; the option's .ldf is what that separate installation
    // provides (spanish.ldf is babel-spanish), and a misspelling's name
    // resolves to no package, which the planner reports and installs nothing
    // for. Read for the old wording only, the Spanish thesis template stopped
    // on its first pass in both lanes with nothing named to fetch.
    const babel = line.match(/^! Package babel Error: Unknown option '([^']+)'/);
    if (babel) {
      const following = lines.slice(i + 1, i + 8).map((l) => l.replace(/^\(\w+\)\s*/, ""));
      const joined = [line, ...following.slice(0, 3)].join(" ");
      const language = joined.match(/language definition file (\S+\.ldf) was not found/);
      if (language) result.missingFiles.push(language[1]);
      else if (following.join(" ").includes("If supported and it's a language") &&
               /^[A-Za-z][A-Za-z0-9-]*$/.test(babel[1])) {
        result.missingFiles.push(`${babel[1]}.ldf`);
      }
    }

    // biblatex names a missing style, not its files: `Style 'apa' not found`
    // is apa.bbx and apa.cbx, a bibliography or citation style one of them.
    const style = line.match(/^! Package biblatex Error: (Style|Bibliography style|Citation style) '([^']+)' not found/);
    if (style) {
      const exts = style[1] === "Style" ? [".bbx", ".cbx"] : style[1] === "Bibliography style" ? [".bbx"] : [".cbx"];
      for (const ext of exts) result.missingFiles.push(`${style[2]}${ext}`);
    }

    // TikZ names the library, not its file: quantikz.sty's own
    // \usetikzlibrary{quantikz2} failed because the page had fetched the
    // package's .sty but not tikzlibraryquantikz2.code.tex. The file is what
    // the tree can supply, and naming it lets the compile retry with it.
    const tikz = line.match(/^! Package tikz Error: I did not find the tikz library '([^']+)'/);
    if (tikz) result.missingFiles.push(`tikzlibrary${tikz[1]}.code.tex`);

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
    //
    // A real log wraps these at 79 columns, often inside the font spec rather
    // than after it. The wrapped file name then sat in `[...]/OT` and the
    // owner map could not resolve it, and a wrapped Font line matched nothing
    // at all: the book sample's KpRoman, KpSans, Gillius and EB Garamond were
    // all on the disk uninstalled while a pass failed on them. Both shapes
    // are joined first, and missingName() keeps only the file or family.
    const font = wrappedFont(lines, i);
    if (font) result.missingFiles.push(missingName(font));
    const fontFallback = line.match(/^! I can't find file `([^']+)'\.$/);
    if (fontFallback) result.missingFiles.push(fontFallback[1]);
    const fontspec = fontspecFont(lines, i);
    if (fontspec) result.missingFiles.push(missingName(fontspec));

    // A long command wraps at 79 columns like any other line, its status
    // lines below; the lines it took still count towards the file stack's
    // depth, or a wrapped `runsystem(` would leave it one level deep.
    if (line.startsWith("runsystem(")) {
      const { entry, consumed } = runsystem(lines, i);
      for (const taken of lines.slice(i + 1, i + 1 + consumed)) {
        for (const ch of taken) {
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
        }
      }
      while (stack.length && stack[stack.length - 1].depth > depth) stack.pop();
      i += consumed;
      result.shell.push(entry);
      continue;
    }

    if (line.startsWith("! ")) {
      const error = parseError(lines, i, stack);
      // TeX's own file and line, where the stack can only guess (an error
      // met in a .toc is the .toc's).
      const where = at.get(i);
      if (where) Object.assign(error, where);
      // The font a font error names, joined across the wrap that cuts the
      // message's first line short (`...="Tahoma Bold" at 1` then `6.42pt not
      // loadable`), for the hint that names a replacement.
      if (font || fontspec) error.font = missingName(font || fontspec);
      error.excerpt = excerpt(i, errorEnd(lines, i));
      result.errors.push(error);
      continue;
    }

    const warning = matchWarning(line);
    if (warning) {
      const { message, consumed, prefixed } = joinContinuations(lines, i, warning.raw, warning.source);
      // A package's own continuation lines were read as lines of their own
      // before they joined the warning, and their parentheses moved the
      // file stack's depth; they still do.
      for (const taken of prefixed) {
        for (const ch of taken) {
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
        }
      }
      while (stack.length && stack[stack.length - 1].depth > depth) stack.pop();
      const start = i;
      i += consumed;
      const entry = classifyWarning(message, currentFile(stack));
      // A box's warning goes on with the box itself (`[]\TU/lmr/m/n/10 x`)
      // up to the blank line: part of what TeX said about it, not read here.
      // Any warning goes on in lines shaped as continuations, `(name)` and a
      // run of spaces, that the message did not join -- LaTeX's font
      // warnings' `(Font)  using ... instead`.
      let end = i;
      while (end + 1 < lines.length && end - start < EXCERPT_LINES && /^\([^()\s]+\)\s{2,}\S/.test(lines[end + 1])) end++;
      if (entry.kind === "overfull" || entry.kind === "underfull") {
        while (end + 1 < lines.length && end - start < EXCERPT_LINES && lines[end + 1].trim() !== "" &&
               !ENTRY_START.test(lines[end + 1])) end++;
      }
      entry.excerpt = excerpt(start, end);
      result.warnings.push(entry);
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

/**
 * One runsystem record, from line i: the command, the program it names and
 * the status, joined across the lines a long command wrapped onto. TeX ends
 * the record with an empty line, so the join stops there; a record whose
 * status never arrives (a log cut short) keeps its program and a null status
 * and takes no lines.
 */
function runsystem(lines, i) {
  let text = lines[i];
  for (let consumed = 0; consumed <= 40; consumed++) {
    const match = text.match(RUNSYSTEM);
    if (match) {
      return { entry: { command: match[1], program: programOf(match[1]), status: SHELL_STATUS[match[2]] }, consumed };
    }
    const next = lines[i + consumed + 1];
    if (!next || next.startsWith("runsystem(") || next.startsWith("! ")) break;
    text += next;
  }
  const command = lines[i].slice("runsystem(".length);
  return { entry: { command, program: programOf(command), status: null }, consumed: 0 };
}

/** The program a shell command line runs: its first word past any VAR=value, unquoted. */
function programOf(command) {
  const words = command.trim().split(/\s+/);
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  return (words[0] || "").replace(/^["']+|["';]+$/g, "") || null;
}

/**
 * Why the programs a compile ran through shell escape did not run, one note
 * each, from the log's runsystem records and what the machine has of them
 * (`programs`, from shellPrograms() in files.js: the command each name finds,
 * a TeX Live script by that name when it finds none, and the interpreter the
 * script's #! line names). A program that is there, with its interpreter,
 * gets no note: it ran, and the log's own errors say what went wrong. The
 * console shows only the shell's "not found", and before this the page knew
 * one package's wording of it.
 *
 * @param {{shell?: Array<{program: string|null, status: string|null}>}|null} log from parse()
 * @param {Array<{program: string, path: string|null, script: string|null,
 *   interpreter: string|null, interpreterFound: boolean|null}>} [programs]
 * @returns {string[]}
 */
export function shellEscapeNotes(log, programs = []) {
  if (!log || !log.shell || !log.shell.length) return [];
  const machine = new Map((programs || []).map((entry) => [entry.program, entry]));
  const statuses = new Map();
  for (const { program, status } of log.shell) {
    if (!program) continue;
    if (!statuses.has(program)) statuses.set(program, new Set());
    statuses.get(program).add(status);
  }
  const notes = [];
  for (const [program, seen] of statuses) {
    const runs = `the document runs ${program} through shell escape`;
    if (seen.has("executed") || seen.has("allowed")) {
      const reason = machineReason(program, machine.get(program));
      if (reason) notes.push(`${runs}, and ${reason}`);
    } else if (seen.has("restricted")) {
      notes.push(`${runs}, and restricted shell escape refused it: TeX runs only the programs ` +
        `texmf.cnf's shell_escape_commands names`);
    } else if (seen.has("disabled")) {
      notes.push(`${runs}, and shell escape is off in this engine, so it did not run`);
    } else if (seen.has("clobbered") || seen.has("quotation")) {
      notes.push(`${runs}, and TeX could not hand the command to the shell as written`);
    }
  }
  return notes;
}

/**
 * Why a program cannot run, from what the machine has of it (shellPrograms()
 * in files.js): no command of its name, TeX Live's script for it on the disk
 * but never linked as one, or a script whose interpreter the machine lacks.
 * null when it is there, interpreter and all, and when the machine was not
 * asked. The shell-escape notes above say it of a document's programs, and
 * the page of a between-passes tool that exited 127 (biber, makeglossaries).
 */
export function machineReason(program, found) {
  if (!found) return null;
  const lacking = found.interpreter && found.interpreterFound === false ? found.interpreter : null;
  if (found.path) return lacking ? `${found.path} is a ${lacking} script, but the machine has no ${lacking}` : null;
  if (found.script) {
    return `the machine has no ${program} command: TeX Live's ${found.script} is on the disk but not installed as one` +
      (lacking ? `, and it runs under ${lacking}, which the machine does not have` : "");
  }
  return `the machine has no ${program}`;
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
  // A package error goes on in lines of its own prefixed `(name)`:
  //   ! Package unicode-math Error: Cannot be run with pdfLaTeX!
  //   (unicode-math)                Use XeLaTeX or LuaLaTeX instead.
  // kept as `more`, beside the first line the panel shows.
  const pkg = message.match(/^(?:Fatal )?Package (\S+) Error:/);
  const more = [];
  for (let j = i + 1; pkg && j < lines.length && j <= i + 6; j++) {
    const go = lines[j].match(/^\((\S+)\)\s+(.*)$/);
    if (!go || go[1] !== pkg[1]) break;
    more.push(go[2].trim());
  }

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

  const error = { message, file: currentFile(stack), line, context };
  if (more.length) error.more = more.join(" ");
  // The command TeX did not know: "the control sequence at the end of the top
  // line of your error message", the top line being the first after the
  // message -- `l.10 \pdfinfo`, or a macro's expansion (`\foo ->\bar`) when
  // the unknown one came out of another.
  if (/^Undefined control sequence\.?$/.test(message) && i + 1 < lines.length) {
    const top = lines[i + 1].replace(/^l\.\d+\s?/, "").trimEnd();
    const command = top.match(/(\\(?:[A-Za-z@]+|[^A-Za-z@\s]))$/);
    if (command) error.command = command[1];
  }
  return error;
}

/**
 * A wrapped `! Font ... not loadable:` line, joined, with the font spec it
 * names. TeX wraps at 79 columns, and the spec can be longer than that: the
 * first line may hold only `! Font `, the next the spec, and a third the
 * file's OpenType features before `at 9.0pt not loadable:`.
 *
 * @returns {string|null} the raw spec, for missingName()
 */
function wrappedFont(lines, i) {
  if (!lines[i].startsWith("! Font")) return null;
  let text = lines[i];
  for (let j = i; j < lines.length && j <= i + 4; j++) {
    if (j > i) {
      const next = lines[j];
      if (!next || /^(?:! |l\.\d|<|\(|LaTeX |Package |Class |Output written|Transcript written)/.test(next)) break;
      text += next;
    }
    const match = text.match(/^! Font \S+?=(.+?) at [\d.]+pt not loadable:/);
    if (match) return match[1];
  }
  return null;
}

/**
 * The font a wrapped fontspec miss names. fontspec writes the first line with
 * nothing after the colon and the message in `(fontspec)` lines below:
 *   ! Package fontspec Error:
 *   (fontspec)                The font "KpSans-Regular"
 *   (fontspec)                cannot be found; ...
 * A one-line `! Package fontspec Error: The font "Inter" cannot be found.`
 * arrives the same way, just without the continuation lines.
 *
 * @returns {string|null} the font name, as fontspec spells it
 */
function fontspecFont(lines, i) {
  if (!/^! Package fontspec Error:/.test(lines[i])) return null;
  let text = lines[i];
  for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
    const go = lines[j].match(/^\(fontspec\)\s*(.*)$/);
    if (!go) break;
    text += " " + go[1];
  }
  const joined = text.replace(/\s+/g, " ");
  const match = joined.match(/The font "([^"]+)" (?:cannot be found|was not found|not found)/);
  return match ? match[1] : null;
}

/**
 * The name a log's missing-file entry leaves: a XeTeX font spec is quoted
 * (`"[Foo-Regular.otf]/OT"` is the file, `"Lato/B:mapping=tex-text"` the
 * family) or bracketed (`[Foo-Regular.otf]/OT:script=latn;...`), and anything
 * else is a file or a family as it stands. Both WASM lanes read their retries'
 * names through it.
 */
export function missingName(raw) {
  const text = String(raw);
  const quoted = /^".*"$/.test(text);
  if (!quoted && !text.startsWith("[")) return text;
  const bare = quoted ? text.slice(1, -1) : text;
  const file = bare.match(/^\[([^\]]+)\]/);
  return file ? file[1] : bare.replace(/[/:].*$/, "");
}

/**
 * Diagnostics as the panel lists them: a run of entries at one place -- same
 * severity, file and line -- whose messages differ at most in a closing
 * parenthetical is one entry with a count. TeX reports a cascade a token at
 * a time: one family that never loaded (Fira Code, under a \url) made the
 * Inria poster's log some three hundred `\textfont 0 is undefined (character
 * h)` errors, each its own row. Only neighbours merge, so the order and
 * every distinct problem stay.
 *
 * @param {Array<{severity: string, line: number|null, file: string|null, message: string}>} items
 * @returns {Array<{severity: string, line: number|null, file: string|null, message: string, count: number}>}
 */
export function collapseRepeats(items) {
  const detail = /\s*\([^()]*\)\.?$/;
  const key = (item) => [item.severity, item.file, item.line, String(item.message).replace(detail, "")].join("\n");
  const out = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last && key(last.first) === key(item)) {
      last.count++;
      if (item.message !== last.first.message) last.varies = true;
      continue;
    }
    out.push({ first: item, count: 1, varies: false });
  }
  return out.map(({ first, count, varies }) => ({
    ...first,
    message: varies ? `${String(first.message).replace(detail, "")} (…)` : first.message,
    count
  }));
}

/**
 * The packages that stopped a pdfTeX run because they need XeTeX or LuaTeX:
 * any package error under pdfTeX that names one of those engines, its first
 * line or the lines it goes on in. fontspec says "requires either XeTeX or
 * LuaTeX", unicode-math "Cannot be run with pdfLaTeX! Use XeLaTeX or LuaLaTeX
 * instead"; the page used to know fontspec's wording alone, and to recommend
 * mathptmx by name. No install helps such a package, so the page says what
 * does: another engine.
 *
 * @returns {string[]} package names, in the log's order
 */
export function engineMismatch(log) {
  if (!log || !/pdftex/i.test(log.engine || "")) return [];
  const names = [];
  for (const error of log.errors || []) {
    const pkg = error.message.match(/^(?:Fatal )?Package (\S+) Error:/);
    if (pkg && /\b(?:Xe|Lua)(?:La)?TeX\b/.test(`${error.message} ${error.more || ""}`) && !names.includes(pkg[1])) names.push(pkg[1]);
  }
  return names;
}

/**
 * A line that begins a warning. Returns its raw text (which may already be
 * wrapped) and, for a package's or a class's, the name its own continuation
 * lines are prefixed with; or null.
 */
function matchWarning(line) {
  const own = line.match(/^((?:Package|Class) (\S+) Warning: .*)$/);
  if (own) return { raw: own[1], source: own[2] };
  const m =
    line.match(/^(LaTeX (?:Font )?Warning: .*)$/) ||
    line.match(/^(Overfull \\hbox .*)$/) ||
    line.match(/^(Underfull \\hbox .*)$/);
  return m ? { raw: m[1], source: null } : null;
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
 *
 * A package or class goes on in lines of its own, prefixed with its name:
 *   Package rerunfilecheck Warning: File `main.out' has changed.
 *   (rerunfilecheck)                Rerun to get outlines right
 *   (rerunfilecheck)                or use package `bookmark'.
 * A line starting `(` is a block start (a file opening), so those stopped the
 * join, and the warning read as its first line alone: rerunfilecheck's,
 * natbib's and biblatex's requests for another pass were never seen.
 * They are joined the way parseError() joins an error's, and do not count
 * towards the four wrapped lines.
 */
function joinContinuations(lines, start, raw, source = null) {
  let message = raw;
  let consumed = 0;
  let wrapped = 0;
  const prefixed = [];
  const prefix = source ? `(${source})` : null;
  for (let j = start + 1; j < lines.length && consumed < 16; j++) {
    const next = lines[j];
    if (prefix && next.startsWith(prefix) && /^\s/.test(next.slice(prefix.length))) {
      message += " " + next.slice(prefix.length).trim();
      prefixed.push(next);
      consumed++;
      continue;
    }
    if (wrapped >= 4 || !next.trim() || BLOCK_START.test(next)) break;
    // A line of exactly 79 columns is TeX's hard wrap, which can fall inside
    // a word -- a citation key, a file name -- so it joins with nothing
    // between, keeping a space the wrap pushed to the next line's start.
    // A space there split the key in the panel (`...optimizatio n').
    message += lines[j - 1].length === MAX_PRINT_LINE ? next.trimEnd() : " " + next.trim();
    consumed++;
    wrapped++;
  }
  return { message, consumed, prefixed };
}

/**
 * A warning that asks for another LaTeX pass, in the words packages use:
 * LaTeX's "Label(s) may have changed. Rerun to get cross-references right",
 * rerunfilecheck's "Rerun to get outlines right", natbib's "Rerun to get
 * citations correct", hyperref's "Rerun to get /PageLabels entry",
 * longtable's "Table widths have changed. Rerun LaTeX", biblatex's "Please
 * rerun LaTeX". LaTeX's own wording was the only one read, so a longtable,
 * a bookmark outline or a biblatex label stayed a pass behind.
 */
const RERUN = /\bRerun\b|\brun LaTeX again\b|Label\(s\) may have changed/i;

/**
 * Not a request for a LaTeX pass but for a tool before one -- biblatex's
 * "Please (re)run Biber on the file: main and rerun LaTeX afterwards". The
 * chain runs the tool when the pass wrote its input (a .bcf), and owes the
 * pass when the tool's output moved; read as a rerun request, a machine
 * without biber printed it on every pass and ran to the ceiling.
 */
const TOOL_REQUEST = /\(re\)run (?:Biber|BibTeX)\b|\brun (?:Biber|BibTeX)\b/i;

/**
 * A label or key as the user wrote it. pdfTeX without a translation file
 * prints a byte over 127 as ^^xx, so sünkel's key reads s^^c3^^bcnkel in
 * the log; the bytes are decoded as UTF-8 for the panel, and a run that is
 * not UTF-8 is left as the log spelled it.
 */
function texName(name) {
  if (!/\^\^[0-9a-f]{2}/.test(name)) return name;
  const bytes = [];
  for (let i = 0; i < name.length; i++) {
    const escape = /^\^\^([0-9a-f]{2})/.exec(name.slice(i, i + 4));
    if (escape) {
      bytes.push(parseInt(escape[1], 16));
      i += 3;
    } else {
      const code = name.charCodeAt(i);
      if (code > 127) return name;
      bytes.push(code);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return name;
  }
}

/** What kind of warning this is, and where it points. */
function classifyWarning(message, file) {
  // The kernel quotes the name `so' and biblatex 'so' (its own
  // \blx@warning, also without a page outside the document body). Read with
  // the backtick alone, every undefined citation of a biblatex document was
  // invisible: the compile reported none, the chain stopped as if all were
  // resolved, and the smoke test's "no undefined citation" proved nothing.
  const citation = message.match(
    /Citation [`']([^']+)' (?:on page (\d+) )?undefined(?: on input line (\d+))?/
  );
  if (citation) {
    return {
      kind: "citation", message, file, name: texName(citation[1]),
      page: citation[2] ? Number(citation[2]) : null,
      line: citation[3] ? Number(citation[3]) : null
    };
  }

  const reference = message.match(
    /Reference [`']([^']+)' on page (\d+) undefined on input line (\d+)/
  );
  if (reference) {
    return {
      kind: "reference", message, file, name: texName(reference[1]),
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

  if (RERUN.test(message) && !TOOL_REQUEST.test(message)) {
    return { kind: "rerun", message, file, line: null };
  }
  // The end-of-run summary of the per-reference warnings above it. It is not
  // a request for another pass -- LaTeX prints it while any reference is
  // undefined, a \ref to a label that does not exist included -- and read as
  // one, every pass asked for the next, up to the compile's ceiling.
  if (/There were undefined (references|citations)/.test(message)) {
    return { kind: "undefined", message, file, line: null };
  }

  return { kind: "other", message, file, line: null };
}
