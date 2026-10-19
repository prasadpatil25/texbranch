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
import { parse } from "./tex/log.js";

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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
