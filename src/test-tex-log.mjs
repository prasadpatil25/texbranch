// Tests for reading a pdflatex transcript.
//
// The fixtures are logs pdflatex actually wrote (MiKTeX 25.4), so the parser
// is held to real output rather than a description of it. The wrapped cases
// cover what MiKTeX does not do -- TeX Live hard-wraps at about 79 columns,
// and a citation warning split across two lines is the reason build.sh
// flattens the log before grepping.
//
// Run with: node src/test-tex-log.mjs

import { readFileSync } from "node:fs";
import { parse, shellEscapeNotes, machineReason, engineMismatch, collapseRepeats } from "./tex/log.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}
function fixture(name) {
  return readFileSync(new URL(`./testdata/tex/${name}`, import.meta.url), "utf8");
}

// ------------------------------------------------------- the error fixture

console.log("\na log with a real error");
{
  const log = parse(fixture("err.log"));
  eq("banner survives", log.banner.startsWith("This is pdfTeX"), true);
  eq("engine name", log.engine, "pdfTeX");
  eq("one error found", log.errors.length, 1);
  eq("error message", log.errors[0].message, "Undefined control sequence.");
  eq("error line number", log.errors[0].line, 4);
  eq("error file", log.errors[0].file, "err.tex");
  // The source line under l.<n> is what the editor highlights.
  eq("error context", log.errors[0].context, "\\badmacro");
  eq("pages still reported despite the error", log.pages, 1);
  eq("output bytes reported", log.outputBytes, 12418);
  eq("not fatal", log.fatal, false);
  eq("no citations", log.citations.length, 0);
}

// ------------------------------------------------------ the warning fixture

console.log("\na log whose only fault is warnings");
{
  const log = parse(fixture("warn.log"));
  eq("no errors", log.errors.length, 0);
  eq("one citation warning", log.citations.length, 1);
  eq("citation name", log.citations[0].name, "knuth1984");
  eq("citation page", log.citations[0].page, 1);
  eq("citation line", log.citations[0].line, 4);
  eq("one undefined reference", log.references.length, 1);
  eq("reference name", log.references[0].name, "sec:missing");
  eq("reference line", log.references[0].line, 4);
  eq("overfull box found", log.warnings.filter((w) => w.kind === "overfull").length, 1);
  const overfull = log.warnings.find((w) => w.kind === "overfull");
  eq("overfull line (detected at line)", overfull.line, 7);
  eq("overfull points at the source file", overfull.file, "warn.tex");
  eq("rerun warning classified", log.warnings.some((w) => w.kind === "rerun"), true);
  // The summary is its own kind: it is printed while any reference is
  // undefined, a \ref to a label that exists nowhere included, and as a
  // rerun request it held every such compile to the pass ceiling.
  eq("the rerun request is the label warning, not the summary",
     log.warnings.filter((w) => w.kind === "rerun").map((w) => w.message),
     ["LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right."]);
  eq("the summary is classified apart",
     log.warnings.filter((w) => w.kind === "undefined").map((w) => w.message),
     ["LaTeX Warning: There were undefined references."]);
  eq("pages", log.pages, 1);
  eq("exit-code story: no errors but the PDF is wrong", log.errors.length === 0 && log.citations.length > 0, true);
}

// ------------------------------------------------------------- wrapped logs

console.log("\na TeX Live log that wraps warnings at 79 columns");
{
  // The shape build.sh flattens before grepping: the warning's tail lands on
  // the next line with no indent, so a line-by-line search misses it.
  const wrapped =
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)  16 OCT 2026 02:36\n" +
    "(./main.tex\n" +
    "LaTeX Warning: Citation `knuth1984' on page 3 undefined on input line 12.\n" +
    "\n" +
    "LaTeX Warning: Reference `fig:overview' on page 5 undefined\n" +
    "on input line 40.\n" +
    "\n" +
    "Overfull \\hbox (12.0pt too wide) in paragraph at lines 88--90\n" +
    "\\OT1/cmr/m/n/10 A line that is far too long for the measure\n" +
    "\n" +
    "Output written on main.pdf (12 pages, 270123 bytes).\n";
  const log = parse(wrapped);
  eq("citation parsed from its own line", log.citations.length, 1);
  eq("citation name", log.citations[0].name, "knuth1984");
  eq("citation page", log.citations[0].page, 3);
  eq("citation line", log.citations[0].line, 12);
  eq("citation file is the file being read", log.citations[0].file, "main.tex");
  eq("citation parsed from a wrapped line", log.references.length, 1);
  eq("wrapped reference name", log.references[0].name, "fig:overview");
  eq("wrapped reference line", log.references[0].line, 40);
  const overfull = log.warnings.find((w) => w.kind === "overfull");
  eq("TeX Live overfull range", overfull.line, 88);
  eq("TeX Live overfull end line", overfull.endLine, 90);
  eq("pages", log.pages, 12);
  eq("bytes", log.outputBytes, 270123);
}
{
  // XeTeX hands its pages to xdvipdfmx and never learns the PDF's size, so
  // its line has no bytes. Required, they left every machine XeLaTeX compile
  // (the Inria poster's among them) without a page count.
  const xetex = parse("This is XeTeX, Version 3.141592653-2.6-0.999997 (TeX Live 2026)\n" +
    "(./inria-poster.tex)\nOutput written on inria-poster.pdf (1 page).\n");
  eq("XeTeX's output line gives the page count", xetex.pages, 1);
  eq("and no size, rather than a wrong one", xetex.outputBytes, null);
  eq("in the plural too", parse("Output written on main.pdf (3 pages).\n").pages, 3);
  eq("its .xdv line, with -no-pdf, still has both",
     [parse("Output written on main.xdv (3 pages, 9312 bytes).\n").pages,
      parse("Output written on main.xdv (3 pages, 9312 bytes).\n").outputBytes], [3, 9312]);
}

// -------------------------------------------------------------- file stack

console.log("\nwhich file a message belongs to");
{
  const insideStyle =
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "(./main.tex\n" +
    "(./chapters/intro.tex\n" +
    "(./sty/mystyle.sty\n" +
    "! Undefined control sequence.\n" +
    "l.9 \\oops\n" +
    ")\n" +
    "! Undefined control sequence.\n" +
    "l.20 \\oopsAgain\n";
  const log = parse(insideStyle);
  eq("two errors", log.errors.length, 2);
  eq("inner error is in the style file", log.errors[0].file, "sty/mystyle.sty");
  eq("after the style closes, back in the chapter", log.errors[1].file, "chapters/intro.tex");
}

console.log("\nparentheses in prose do not desync the stack");
{
  const prose =
    "(./main.tex\n" +
    "(see the transcript file for additional information)\n" +
    "! Undefined control sequence.\n" +
    "l.3 \\oops\n";
  const log = parse(prose);
  eq("file still tracked after prose parens", log.errors[0].file, "main.tex");
}

// ------------------------------------------------------------- empty output

console.log("\nlogs with nothing to show");
{
  const noPages = parse(
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "(./empty.tex\n" +
    "No pages of output.\n"
  );
  eq("noPages set", noPages.noPages, true);
  eq("pages null", noPages.pages, null);

  const fatal = parse(
    "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2024)\n" +
    "! Emergency stop.\n" +
    "! ==> Fatal error occurred, no output PDF file produced!\n"
  );
  eq("fatal detected", fatal.fatal, true);

  const missing = parse(
    "(./main.tex\n" +
    "! LaTeX Error: File `mybib.bib' not found.\n"
  );
  eq("missing file recorded", missing.missingFiles, ["mybib.bib"]);
  eq("missing file is also an error", missing.errors.length, 1);
  eq("missing-file error has the message", missing.errors[0].message,
     "LaTeX Error: File `mybib.bib' not found.");

  // The babel shape, verbatim from a real run against the image: the file
  // name is wrapped onto the error's continuation lines.
  const babel = parse(
    "(./main.tex\n" +
    "! Package babel Error: Unknown option 'ngerman'. Either you misspelled it\n" +
    "(babel)                or the language definition file ngerman.ldf\n" +
    "(babel)                was not found.\n" +
    "(babel)                There is a locale ini file for this language.\n"
  );
  eq("babel's missing language definition is recorded too",
     babel.missingFiles, ["ngerman.ldf"]);
  eq("and its error stands on its own", babel.errors.length, 1);
  const babelPlain = parse(
    "! Package babel Error: Unknown option 'german2'. Either you misspelled it\n"
  );
  eq("a babel error with no missing file installs nothing",
     babelPlain.missingFiles, []);

  // babel 26 (TeX Live 2026's errbabel.def) names no file. The ETSII thesis
  // template's \usepackage[spanish,es-tabla]{babel} stopped here under
  // BusyTeX with nothing recorded, so babel-spanish was never fetched.
  const babel26 = parse(
    "(/texlive/texmf-dist/tex/generic/babel/babel.sty\n" +
    "! Package babel Error: Unknown option 'spanish'.\n" +
    "(babel)                Suggested actions:\n" +
    "(babel)                * Make sure you haven’t misspelled it\n" +
    "(babel)                * Check in the babel manual that it's supported\n" +
    "(babel)                * If supported and it's a language, you may\n" +
    "(babel)                  need in some distributions a separate\n" +
    "(babel)                  installation\n" +
    "(babel)                * If installed, check there isn’t an old\n"
  );
  eq("babel 26's unknown option is its language's .ldf", babel26.missingFiles, ["spanish.ldf"]);
  eq("still one error", babel26.errors.length, 1);
  const babel26Key = parse(
    "! Package babel Error: Unknown option 'main=spanish'.\n" +
    "(babel)                Suggested actions:\n" +
    "(babel)                * If supported and it's a language, you may\n"
  );
  eq("an option that cannot be a file name records nothing", babel26Key.missingFiles, []);
}

// ------------------------------------------------------------- missing fonts

console.log("\nfont misses, which name a font and not a file");
{
  // Verbatim from a xelatex run against the built image: a document that set
  // Lato through lato.sty on a machine that did not carry it. mktextfm tries
  // to build the name as a METAFONT font, fails, and the miss reaches the log
  // twice -- once as the file the fallback could not find, once as the font
  // that is not loadable.
  const xetex = parse(
    "kpathsea: Running mktextfm Lato\n" +
    "! I can't find file `Lato'.\n" +
    "! Font TU/Lato(0)/m/n/14.4=Lato at 14.4pt not loadable: Metric (TFM) file or in\n" +
    "stalled font not found.\n"
  );
  eq("the family is recorded both times it is named",
     xetex.missingFiles, ["Lato", "Lato"]);

  // fontspec names the font itself when the document sets it through it.
  const fontspec = parse(
    "! Package fontspec Error: The font \"Inter\" cannot be found.\n"
  );
  eq("a fontspec miss is recorded by name", fontspec.missingFiles, ["Inter"]);

  // fontenc names the encoding file itself, not through the generic
  // `File ... not found` shape: raleway's type1 branch asks for [OT1,LY1,T1]
  // and the image carried raleway but not ly1.
  const fontenc = parse(
    "! Package fontenc Error: Encoding file `ly1enc.def' not found.\n"
  );
  eq("fontenc's missing encoding is recorded", fontenc.missingFiles, ["ly1enc.def"]);
  eq("and it is still an error", fontenc.errors.length, 1);
  eq("with the package's words", fontenc.errors[0].message,
     "Package fontenc Error: Encoding file `ly1enc.def' not found.");

  // A real XeTeX miss of a font set by file name wraps at 79 columns. The
  // spec's OpenType features put `at ... not loadable:` past the wrap, and
  // the file sits in `[...]`: capturing the whole spec left `[Name.otf]/OT`
  // in missingFiles, which no owner map resolves.
  const wrapped = parse(
    "! Font \n" +
    "TU/GilliusADFNo2(0)/m/n/10=[GilliusADFNo2-Regular.otf]/OT at 10.0pt not \n" +
    "loadable: Metric (TFM) file or installed font not found.\n" +
    "! Font TU/KpRoman(0)/m/sc/10=[KpRoman-Regular.otf]/OT at 10.0pt not loadable: M\n" +
    "etric (TFM) file or installed font not found.\n"
  );
  eq("a wrapped font spec is read as its file, without its features",
     wrapped.missingFiles, ["GilliusADFNo2-Regular.otf", "KpRoman-Regular.otf"]);

  // fontspec's own miss wraps its message over `(fontspec)` lines, the name
  // on the second one. The first line alone says only that fontspec failed.
  const wrappedFontspec = parse(
    "! Package fontspec Error: \n" +
    "(fontspec)                The font \"KpSans-Regular\" \n" +
    "(fontspec)                cannot be found; this\n" +
    "(fontspec)                may be but usually is not a\n" +
    "(fontspec)                fontspec bug. Either\n" +
    "(fontspec)                there is a typo in the font \n" +
    "(fontspec)                name/file, the font is\n" +
    "(fontspec)                not installed (correctly), \n" +
    "(fontspec)                or there is a bug in\n" +
    "(fontspec)                the underlying font loading\n" +
    "(fontspec)                engine\n" +
    "(fontspec)                (XeTeX/luaotfload).\n\n" +
    "l.66 \\end{RpgStat*}\n"
  );
  eq("a wrapped fontspec miss is still recorded by name",
     wrappedFontspec.missingFiles, ["KpSans-Regular"]);
}

// ------------------------------------------------------- names with spaces

console.log("\nfile names with spaces, from the image's own pdflatex");
{
  // testdata/tex/spaced.log: TeX Live 2024 (the TeX image, run in a chroot)
  // compiling "Resume v0.2.tex", which \input s "ch dir/my chapter.tex"
  // with an undefined command on its line 2. TeX Live writes the opened
  // names bare -- `(./ch dir/my chapter.tex` -- and the output line quoted.
  const log = parse(readFileSync(new URL("./testdata/tex/spaced.log", import.meta.url), "utf8"));
  eq("the error is charged to the chapter, spaces and all",
     log.errors.map((e) => [e.file, e.line, e.message]),
     [["ch dir/my chapter.tex", 2, "Undefined control sequence."]]);
  eq("the quoted output line still gives the page count", log.pages, 1);
  eq("and the size", log.outputBytes, 14803);
}
{
  const quoted = parse('("C:\\Users\\me\\My Paper\\main file.tex"\n! Undefined control sequence.\nl.4 \\oops\n');
  eq("a quoted name (MiKTeX) is taken whole", quoted.errors[0] && quoted.errors[0].file,
     "C:\\Users\\me\\My Paper\\main file.tex");
  const prose = parse("(./main.tex\nOverfull \\hbox (see the appendix) in paragraph\n! Undefined control sequence.\nl.9 \\x\n");
  eq("a parenthesis in prose with no extension opens no file", prose.errors[0].file, "main.tex");
  const two = parse("(./main.tex (./chapters/a b.tex\n! Undefined control sequence.\nl.3 \\y\n");
  eq("two opens on one line: the inner file is the one being read",
     two.errors[0].file, "chapters/a b.tex");
  const closed = parse("(./main.tex (./a.tex) (./b.sty)\n! Undefined control sequence.\nl.5 \\z\n");
  eq("and files closed on the same line come off again", closed.errors[0].file, "main.tex");
}

console.log("\nprograms run through shell escape");
{
  // TeX's record of each, wrapped at 79 columns like any line and ended by an
  // empty one. The program's own failure is not in the log: `executed` only
  // says the shell ran the line.
  const record = (command, status) =>
    `runsystem(${command})...${status}.`.match(/.{1,79}/g).join("\n") + "\n\n";
  const long = "latexminted batch --timestamp 20261024101500 _minted-inria-poster/_C0FFEE.data.minted";
  const log = parse(
    "This is XeTeX, Version 3.141592653-2.6-0.999997 (TeX Live 2026)\n" +
    "(./inria-poster.tex\n" +
    record(long, "executed safely (allowed)") +
    record("inkscape --export-filename=fig.pdf fig.svg", "disabled (restricted)") +
    record("TEXINPUTS=.: \"gnuplot\" plot.gnuplot", "executed") +
    record("epstopdf a.eps", "disabled") +
    "! Undefined control sequence.\nl.4 \\x\n" +
    ")\n! Emergency stop.\n");
  eq("each record is read, a wrapped one whole",
     log.shell.map((s) => [s.program, s.status]),
     [["latexminted", "allowed"], ["inkscape", "restricted"], ["gnuplot", "executed"], ["epstopdf", "disabled"]]);
  eq("with its command as TeX logged it", log.shell[0].command, long);
  eq("the lines a wrapped record took keep the file stack right", log.errors[0].file, "inria-poster.tex");
  eq("and the file still closes after it", log.errors[1].file, null);
  const cut = parse("runsystem(latexminted batch --timestamp 20261024101500 _minted-inria-poster/_C0F\n");
  eq("a record the log was cut short in keeps its program, with no status",
     cut.shell.map((s) => [s.program, s.status]), [["latexminted", null]]);
  eq("a log with none has none", parse("Output written on x.pdf (1 page, 2 bytes).\n").shell, []);
}
{
  // The notes: what the log says ran, read against what the machine has.
  const log = parse([
    "runsystem(latexminted batch x)...executed safely (allowed).", "",
    "runsystem(latexminted cleanfile x)...executed safely (allowed).", "",
    "runsystem(gnuplot plot.gnuplot)...executed.", "",
    "runsystem(pygmentize -V)...executed.", "",
    "runsystem(kpsewhich x.sty)...executed.", "",
    "runsystem(inkscape fig.svg)...disabled (restricted).", "",
    "runsystem(epstopdf a.eps)...disabled.", "",
    "runsystem(unasked x)...executed.", ""
  ].join("\n"));
  const notes = shellEscapeNotes(log, [
    { program: "latexminted", path: null, script: "/usr/share/texmf-dist/scripts/minted/latexminted.py",
      interpreter: "python3", interpreterFound: false },
    { program: "gnuplot", path: null, script: null, interpreter: null, interpreterFound: null },
    { program: "pygmentize", path: "/usr/bin/pygmentize", script: null, interpreter: "python3", interpreterFound: false },
    { program: "kpsewhich", path: "/usr/bin/kpsewhich", script: null, interpreter: null, interpreterFound: null }
  ]);
  eq("one note a program that did not run, in the log's order", notes.length, 5);
  check("a missing command whose TeX Live script is on the disk names the script and its missing interpreter",
        /runs latexminted through shell escape, and the machine has no latexminted command: TeX Live's \/usr\/share\/texmf-dist\/scripts\/minted\/latexminted\.py is on the disk but not installed as one, and it runs under python3, which the machine does not have/.test(notes[0]),
        notes[0]);
  check("a program with no command and no script is named as missing",
        /runs gnuplot through shell escape, and the machine has no gnuplot$/.test(notes[1]), notes[1]);
  check("a command whose interpreter is missing names both",
        /\/usr\/bin\/pygmentize is a python3 script, but the machine has no python3/.test(notes[2]), notes[2]);
  check("restricted shell escape is named as the refusal",
        /runs inkscape through shell escape, and restricted shell escape refused it/.test(notes[3]), notes[3]);
  check("and shell escape that is off, as off",
        /runs epstopdf through shell escape, and shell escape is off in this engine/.test(notes[4]), notes[4]);
  check("a program that is there, interpreter and all, gets no note", !notes.some((n) => /kpsewhich/.test(n)), notes.join(" | "));
  check("nor one the machine was not asked about", !notes.some((n) => /unasked/.test(n)), notes.join(" | "));
  const script = shellEscapeNotes(parse("runsystem(foo x)...executed.\n\n"),
    [{ program: "foo", path: null, script: "/t/scripts/foo/foo.lua", interpreter: "texlua", interpreterFound: true }]);
  check("a script whose interpreter is there is still not a command",
        script.length === 1 && /no foo command: TeX Live's \/t\/scripts\/foo\/foo\.lua is on the disk but not installed as one$/.test(script[0]),
        script.join(" | "));
  eq("no records, no notes", shellEscapeNotes(parse("! Undefined control sequence.\nl.4 \\x\n"), []), []);
  // The same reasons, for a between-passes tool the shell could not find.
  eq("a tool's reason, the same words", machineReason("makeglossaries",
     { program: "makeglossaries", path: null, script: "/t/scripts/glossaries/makeglossaries", interpreter: "perl", interpreterFound: true }),
     "the machine has no makeglossaries command: TeX Live's /t/scripts/glossaries/makeglossaries is on the disk but not installed as one");
  eq("nothing to say of a program that is there", machineReason("makeindex",
     { program: "makeindex", path: "/usr/bin/makeindex", script: null, interpreter: null, interpreterFound: null }), null);
  eq("nor of one the machine was not asked about", machineReason("biber", null), null);
}

console.log("\npackages that need another engine");
{
  // Each package words it its own way, and the engines can be on the line the
  // error goes on in: what is matched is a package error naming XeTeX or
  // LuaTeX, under pdfTeX.
  const pdftex = "This is pdfTeX, Version 3.141592653-2.6-1.55.0 (TeX Live 2026)\n";
  const log = parse(pdftex +
    "! Fatal Package fontspec Error: The fontspec package requires either XeTeX or\n" +
    "(fontspec)                      LuaTeX.\n\nl.10 \\setmainfont\n" +
    "! Package unicode-math Error: Cannot be run with pdfLaTeX!\n" +
    "(unicode-math)                Use XeLaTeX or LuaLaTeX instead.\n\nl.11 x\n" +
    "! Package fontspec Error: something else entirely\n\nl.12 x\n" +
    "! Package other Error: Wrong option.\n\nl.13 x\n");
  eq("both packages, each named once, by their own errors", engineMismatch(log), ["fontspec", "unicode-math"]);
  eq("the lines an error goes on in are kept beside it", log.errors[1].more, "Use XeLaTeX or LuaLaTeX instead.");
  eq("and its first line is still the message", log.errors[1].message, "Package unicode-math Error: Cannot be run with pdfLaTeX!");
  eq("under XeTeX there is nothing to say",
     engineMismatch(parse("This is XeTeX, Version 3.141592653-2.6-0.999997 (TeX Live 2026)\n! Package x Error: needs XeTeX\n\nl.1 x\n")), []);
  eq("nor with no log at all", engineMismatch(null), []);
}

console.log("\nbiblatex's missing style, as the files it is");
{
  const log = parse("! Package biblatex Error: Style 'apa' not found.\n\nl.46 x\n" +
    "! Package biblatex Error: Bibliography style 'ieee' not found.\n\nl.47 x\n" +
    "! Package biblatex Error: Citation style 'chicago' not found.\n\nl.48 x\n");
  eq("each style is the files biblatex looked for", log.missingFiles, ["apa.bbx", "apa.cbx", "ieee.bbx", "chicago.cbx"]);
}

console.log("\nTikZ's missing library, as the file it is");
{
  // The upstream Inria poster and branch 56's IEEE paper both load quantikz;
  // its .sty asks for quantikz2. The page fetched the package but not this
  // code file, and the run stopped with no PDF.
  const log = parse("! Package tikz Error: I did not find the tikz library 'quantikz2'.\n\n" +
    "! ==> Fatal error occurred, no output PDF file produced!\n");
  eq("the library's code file is recorded", log.missingFiles, ["tikzlibraryquantikz2.code.tex"]);
  eq("and the run is fatal", log.fatal, true);
}

console.log("\na cascade is one row");
{
  // One family that never loaded, under a \url: an error a character.
  const at = (line, ch) => ({ severity: "error", file: "inria-poster.tex", line, message: `\\textfont 0 is undefined (character ${ch}).` });
  const items = [
    { severity: "error", file: "inria-poster.tex", line: null, message: "Package fontspec Error:" },
    { severity: "error", file: "inria-poster.tex", line: null, message: "Package fontspec Error:" },
    ...[..."https"].map((ch) => at(146, ch)),
    ...[..."ab"].map((ch) => at(147, ch)),
    at(146, "x"),
    { severity: "warning", file: "inria-poster.tex", line: 146, message: "\\textfont 0 is undefined (character y)." }
  ];
  const rows = collapseRepeats(items);
  eq("neighbours that differ only in their closing detail are one row, counted",
     rows.map((r) => [r.line, r.message, r.count]),
     [[null, "Package fontspec Error:", 2], [146, "\\textfont 0 is undefined (…)", 5], [147, "\\textfont 0 is undefined (…)", 2],
      [146, "\\textfont 0 is undefined (character x).", 1], [146, "\\textfont 0 is undefined (character y).", 1]]);
  eq("so order and every distinct place stay, and a warning is not an error", rows.length, 5);
  eq("nothing to merge is nothing merged", collapseRepeats([at(1, "a")]).map((r) => r.count), [1]);
  eq("nor with no log at all", shellEscapeNotes(null), []);
}

console.log("\npackages that ask for another pass, in their own words");
{
  // TeX Live's shapes: a package goes on in lines prefixed with its name,
  // which start with "(" -- the parser's sign of a file opening -- so each
  // warning used to end at its first line, and only LaTeX's own "Rerun to get
  // cross-references right" counted as a request for a pass.
  const kinds = (text) => parse(text).warnings.map((w) => w.kind);
  const outline = parse(
    "(./main.tex\n" +
    "Package rerunfilecheck Warning: File `main.out' has changed.\n" +
    "(rerunfilecheck)                Rerun to get outlines right\n" +
    "(rerunfilecheck)                or use package `bookmark'.\n" +
    "\n" +
    "! Undefined control sequence.\n" +
    "l.9 \\foo\n" +
    "        \n");
  eq("rerunfilecheck's outline request is a rerun", outline.warnings.map((w) => w.kind), ["rerun"]);
  eq("its lines are one message",
     outline.warnings[0].message,
     "Package rerunfilecheck Warning: File `main.out' has changed. Rerun to get outlines right or use package `bookmark'.");
  eq("and the error after it is still the file's", [outline.errors[0].file, outline.errors[0].line], ["main.tex", 9]);
  eq("longtable's column widths", kinds("Package longtable Warning: Table widths have changed. Rerun LaTeX.\n"), ["rerun"]);
  eq("biblatex's own pass",
     kinds("Package biblatex Warning: Please rerun LaTeX.\n(biblatex)                Page breaks have changed.\n"), ["rerun"]);
  eq("natbib's citations",
     kinds("Package natbib Warning: Citation(s) may have changed.\n(natbib)                Rerun to get citations correct.\n"), ["rerun"]);
  eq("hyperref's page labels", kinds("Package hyperref Warning: Rerun to get /PageLabels entry.\n"), ["rerun"]);
  // A tool, not a pass: the chain runs biber when the pass wrote a .bcf, and
  // without one it would ask on every pass, up to the ceiling.
  const biber = parse(
    "Package biblatex Warning: Please (re)run Biber on the file:\n" +
    "(biblatex)                main\n" +
    "(biblatex)                and rerun LaTeX afterwards.\n");
  eq("biblatex asking for biber is not a rerun", biber.warnings.map((w) => w.kind), ["other"]);
  check("though its message is whole", /main and rerun LaTeX afterwards\.$/.test(biber.warnings[0].message), biber.warnings[0].message);
  eq("nor is bibtex's", kinds("Package biblatex Warning: Please (re)run BibTeX on the file(s):\n(biblatex)                main-blx\n"), ["other"]);
  eq("and a name merely containing rerun is not one",
     kinds("Package rerunfilecheck Warning: Checksum of `main.out' unavailable.\n"), ["other"]);
  // Another package's lines are not this warning's.
  const two = parse(
    "Package natbib Warning: Citation `a' on page 1 undefined on input line 3.\n" +
    "(biblatex)                not natbib's line\n");
  eq("a line prefixed by another package is not joined", two.warnings[0].message.includes("not natbib"), false);
}

console.log("\nbiblatex's undefined citation, quoted 'so', with a key TeX wrapped and escaped");
{
  // From a user's BusyTeX pdfLaTeX log (TeX Live 2026, biblatex 3.21): the
  // key was sünkel's, which pdfTeX prints as ^^c3^^bc, and the line breaks
  // at column 79 inside the key. Read with a backtick alone, the warning
  // counted as no citation at all, and the compile reported none undefined.
  const user =
    "(./IEEE_TIM_DOA.bbl\n" +
    "\n" +
    "Package biblatex Warning: The following entry could not be found\n" +
    "(biblatex)                in the database:\n" +
    "(biblatex)                su^^c3^^8c^^c2^^88nkel2025quantumcircuitconstructiono\n" +
    "ptimization\n" +
    "(biblatex)                Please verify the spelling and rerun\n" +
    "(biblatex)                LaTeX afterwards.\n" +
    "\n" +
    ")\n" +
    "LaTeX Warning: Citation 's^^c3^^bcnkel2025quantumcircuitconstructionoptimizatio\n" +
    "n' on page 2 undefined on input line 176.\n" +
    "\n" +
    "Package biblatex Warning: Citation 'later' undefined on input line 9.\n" +
    "\n" +
    "LaTeX Warning: Reference 'fig:x' on page 1 undefined on input line 3.\n" +
    "\n";
  eq("the 79th column is TeX's cut, not a line's end",
    "LaTeX Warning: Citation 's^^c3^^bcnkel2025quantumcircuitconstructionoptimizatio".length, 79);
  const log = parse(user);
  eq("both of biblatex's citation warnings count", log.citations.map((c) => c.name),
    ["sünkel2025quantumcircuitconstructionoptimization", "later"]);
  eq("the key is joined across the wrap with nothing between, and its bytes decoded",
    log.citations[0].name, "sünkel2025quantumcircuitconstructionoptimization");
  eq("with its page and line", [log.citations[0].page, log.citations[0].line], [2, 176]);
  eq("a citation biblatex names without a page has none", [log.citations[1].page, log.citations[1].line], [null, 9]);
  eq("a reference quoted 'so' counts too", log.references.map((r) => r.name), ["fig:x"]);
  const missing = log.warnings.find((w) => /could not be found/.test(w.message));
  check("a wrap inside a package's prefixed line joins with nothing between",
    missing && missing.message.includes("constructionoptimization Please verify"), missing && missing.message);

  // A space TeX's cut pushed to the next line is kept, and a shorter line
  // still joins with one.
  const cut = "LaTeX Warning: Reference `fig:overview' on page 5 undefined on input line 40000";
  eq("the reference's line is cut at the 79th column too", cut.length, 79);
  const words = parse(
    cut + "\n" +
    " and more.\n" +
    "\n" +
    "LaTeX Warning: Citation `knuth' on page 1\n" +
    "undefined on input line 2.\n");
  check("a space at the start of the line after a cut survives the join",
    words.warnings[0].message.endsWith("input line 40000 and more."), words.warnings[0].message);
  eq("a line short of the cut still joins with a space", words.citations.map((c) => [c.name, c.line]), [["knuth", 2]]);
  eq("a key with a byte that is not UTF-8 keeps the log's spelling",
    parse("LaTeX Warning: Citation `a^^ffb' on page 1 undefined on input line 2.\n").citations[0].name, "a^^ffb");
}

console.log("\nerrors in -file-line-error form (GitHub's runner)");
{
  // Excerpts of two logs GitHub's runner wrote (TeX Live 2026, XeTeX), from
  // the AAAI template compiled with XeLaTeX and a thesis template asking for
  // Tahoma and Georgia. Read only in the `!` form, both parsed to no errors.
  const aaai = [
    "This is XeTeX, Version 3.141592653-2.6-0.999998 (TeX Live 2026) (preloaded format=xelatex 2026.11.22)  29 NOV 2026 06:42",
    "entering extended mode",
    "(./formatting-instructions-latex.tex",
    "(/usr/local/texlive/2026/texmf-dist/tex/latex/psnfss/courier.sty",
    "Package: courier 2020/03/25 PSNFSS-v9.3 (WaS) ",
    ")",
    "./formatting-instructions-latex.tex:10: Undefined control sequence.",
    "l.10 \\pdfinfo",
    "             {",
    "The control sequence at the end of the top line",
    "of your error message was never \\def'ed. If you have",
    "",
    "./formatting-instructions-latex.tex:11: LaTeX Error: Missing \\begin{document}.",
    "",
    "See the LaTeX manual or LaTeX Companion for explanation.",
    "Type  H <return>  for immediate help.",
    " ...                                              ",
    "                                                  ",
    "l.11 /",
    "      Title (Insert Your Title Here)",
    ")"
  ].join("\n");
  const a = parse(aaai);
  eq("each error is read, with TeX's own file and line",
     a.errors.map((e) => [e.message, e.file, e.line]),
     [["Undefined control sequence.", "formatting-instructions-latex.tex", 10],
      ["LaTeX Error: Missing \\begin{document}.", "formatting-instructions-latex.tex", 11]]);
  eq("and the command the undefined control sequence stopped at", a.errors[0].command, "\\pdfinfo");
  eq("the engine is still the banner's", a.engine, "XeTeX");

  const thesis = [
    "This is XeTeX, Version 3.141592653-2.6-0.999998 (TeX Live 2026) (preloaded format=xelatex 2026.11.22)  29 NOV 2026 05:51",
    "(./thesis.tex (./uis-thesis.sty",
    "./uis-thesis.sty:51: Package fontspec Error: ",
    "(fontspec)                The font \"Tahoma\" cannot be found; this may be but",
    "(fontspec)                usually is not a fontspec bug. Either there is a",
    "(fontspec)                typo in the font name/file, the font is not",
    "",
    "For immediate help type H <return>.",
    " ...                                              ",
    "                                                  ",
    "l.51   \\newfontfamily",
    "                     \\authorfont{Tahoma Bold}",
    ")",
    "(./thesis.toc",
    "./thesis.toc:2: Font TU/Georgia(0)/b/n/10.95=Georgia at 10.95pt not loadable: M",
    "etric (TFM) file or installed font not found.",
    "<to be read again> ",
    "                   relax ",
    "l.2 ...tsline {chapter}{Disclosure}{i}{chapter*.1}",
    "                                                  %",
    ")",
    "./thesis.tex:52: Font TU/TahomaBold(0)/m/n/10.95=\"Tahoma Bold\" at 10.95pt not l",
    "oadable: Metric (TFM) file or installed font not found.",
    ")"
  ].join("\n");
  const t = parse(thesis);
  eq("a package's error is charged to the package's file, a font's to the .toc that met it",
     t.errors.map((e) => [e.file, e.line]), [["uis-thesis.sty", 51], ["thesis.toc", 2], ["thesis.tex", 52]]);
  eq("the fonts are named as missing, wrapped or not", [...new Set(t.missingFiles)], ["Tahoma", "Georgia", "Tahoma Bold"]);
  eq("and each font error carries its font", t.errors.map((e) => e.font), ["Tahoma", "Georgia", "Tahoma Bold"]);
  eq("a missing file in this form is named too",
     parse("./main.tex:3: LaTeX Error: File `booktabz.sty' not found.\n").missingFiles, ["booktabz.sty"]);
  eq("a path with spaces", parse("./Resume v0.14.tex:7: Undefined control sequence.\nl.7 \\faGlobe\n").errors.map((e) => [e.file, e.line, e.command]),
     [["Resume v0.14.tex", 7, "\\faGlobe"]]);
  eq("lines that only look alike are not errors",
     parse("Package: infwarerr 2019/12/03 v1.5 Providing info/warning/error messages (HO)\n" +
           "File: t1cmr.fd 2024/01/01 v2.5 Standard LaTeX font definitions\n" +
           "Document Class: article 2024/06/29 v1.4n Standard LaTeX document class\n").errors, []);
  eq("an undefined command from inside a macro is the top line's, not l.N's",
     parse("! Undefined control sequence.\n\\mymacro ->\\toprule \n                \nl.5 \\mymacro\n").errors[0].command, "\\toprule");
}

console.log("\neach entry's lines of the log (the log view's opened card)");
{
  // The AAAI excerpt above, with TeX's help text after each error, as
  // GitHub's runner wrote it.
  const log = parse([
    "This is XeTeX, Version 3.141592653-2.6-0.999998 (TeX Live 2026) (preloaded format=xelatex 2026.11.22)  29 NOV 2026 06:42",
    "./formatting-instructions-latex.tex:10: Undefined control sequence.",
    "l.10 \\pdfinfo",
    "             {",
    "The control sequence at the end of the top line",
    "of your error message was never \\def'ed. If you have",
    "",
    "./formatting-instructions-latex.tex:11: LaTeX Error: Missing \\begin{document}.",
    "",
    "See the LaTeX manual or LaTeX Companion for explanation.",
    "Type  H <return>  for immediate help.",
    " ...                                              ",
    "                                                  ",
    "l.11 /",
    "      Title (Insert Your Title Here)",
    "You're in trouble here.  Try typing  <return>  to proceed.",
    "If that doesn't work, type  X <return>  to quit.",
    "",
    "LaTeX Font Warning: Font shape `TU/ptm/m/n' undefined",
    "(Font)              using `TU/lmr/m/n' instead on input line 14.",
    "",
    "Underfull \\hbox (badness 10000) in paragraph at lines 106--145",
    "\\TU/ptm/m/it/9 \\setlength{\\pdfpagewidth}{8.5in}",
    " []",
    "",
    "[1",
    "",
    "LaTeX Warning: Citation `knuth' on page 1 undefined on input line 20.",
    "",
    "! Emergency stop.",
    "<*> main.tex"
  ].join("\n"));
  eq("an error runs from its message through l.N and TeX's help, as written", log.errors[0].excerpt.split("\n"), [
    "./formatting-instructions-latex.tex:10: Undefined control sequence.",
    "l.10 \\pdfinfo",
    "             {",
    "The control sequence at the end of the top line",
    "of your error message was never \\def'ed. If you have"
  ]);
  const second = log.errors[1].excerpt.split("\n");
  eq("a LaTeX error's blank lines before l.N stay inside it, its help after",
     [second[0], second[1], second.at(-4), second.at(-1), second.length],
     ["./formatting-instructions-latex.tex:11: LaTeX Error: Missing \\begin{document}.", "", "l.11 /",
      "If that doesn't work, type  X <return>  to quit.", 10]);
  eq("a font warning carries its (Font) line", log.warnings.find((w) => w.kind === "other").excerpt,
     "LaTeX Font Warning: Font shape `TU/ptm/m/n' undefined\n(Font)              using `TU/lmr/m/n' instead on input line 14.");
  eq("a box carries the box, up to the blank line", log.warnings.find((w) => w.kind === "underfull").excerpt.split("\n"),
     ["Underfull \\hbox (badness 10000) in paragraph at lines 106--145", "\\TU/ptm/m/it/9 \\setlength{\\pdfpagewidth}{8.5in}", " []"]);
  eq("a one-line warning is its line", log.citations.length && log.warnings.find((w) => w.kind === "citation").excerpt,
     "LaTeX Warning: Citation `knuth' on page 1 undefined on input line 20.");
  eq("an error with no l.N, the log ending, keeps what there is", log.errors[2].excerpt, "! Emergency stop.\n<*> main.tex");
  const long = parse(["! Runaway argument?", ...Array.from({ length: 40 }, (_, k) => `line ${k}`)].join("\n"));
  eq("and an excerpt is at most 20 lines", long.errors[0].excerpt.split("\n").length, 20);
  check("every entry has one", [...log.errors, ...log.warnings].every((e) => typeof e.excerpt === "string" && e.excerpt.length > 0));
}

// LuaTeX's error in a document's Lua has no `!` line: the panel showed the
// fatal line alone, and a module a package requires was named nowhere. The
// log as LuaHBTeX 1.22 wrote it under BusyTeX.
{
  const lua = parse([
    "This is LuaHBTeX, Version 1.22.0 (TeX Live 2026)",
    "(./main.tex",
    "[\\directlua]:1: module 'luaxml-mod-xml' not found:",
    "\tno field package.preload['luaxml-mod-xml']",
    "\t[kpse lua searcher] file not found: 'luaxml-mod-xml'",
    "l.4 ...e.\\directlua{require('luaxml-mod-xml')}",
    "",
    "!  ==> Fatal error occurred, no output PDF file produced!"
  ].join("\n"));
  eq("a Lua error is an error, with the file and line TeX gives",
     { message: lua.errors[0].message, file: lua.errors[0].file, line: lua.errors[0].line },
     { message: "LuaTeX error [\\directlua]:1: module 'luaxml-mod-xml' not found:", file: "main.tex", line: 4 });
  eq("and the module a require could not find is its .lua file, for the fetch", lua.missingFiles, ["luaxml-mod-xml.lua"]);
  const other = parse("(./main.tex\n[\\directlua]:1: attempt to call a nil value (global 'nosuch')\nl.3 \\directlua{nosuch()}\n");
  eq("any Lua error is read, and names no file", [other.errors[0].message, other.missingFiles],
     ["LuaTeX error [\\directlua]:1: attempt to call a nil value (global 'nosuch')", []]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
