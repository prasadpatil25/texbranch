// Tests for the hints under the compile's errors (src/tex/hints.js).
//
// A hint is only worth showing when it is right: a package named for a
// command must be the one that defines it, a pdfTeX primitive is a fault
// only under another engine, and a font replacement must be a family TeX
// Live has. The end-to-end cases are excerpts of logs GitHub's runner wrote
// for the AAAI template under XeLaTeX and a thesis template asking for
// Tahoma and Georgia, read through log.js as the page reads them.
//
// Run with: node src/test-tex-hints.mjs

import { parse } from "./tex/log.js";
import { hintFor, fontAlternative, unclosedBrace, preambleLine } from "./tex/hints.js";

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

const pdftex = { engine: "pdfTeX" };
const xetex = { engine: "XeTeX" };
const undefinedCs = (command) => ({ message: "Undefined control sequence.", command });

console.log("a command from a package the document does not load");
{
  const toprule = hintFor(undefinedCs("\\toprule"), pdftex);
  eq("\\toprule is booktabs, with the line to add", toprule.add, "\\usepackage{booktabs}");
  check("and says so", /\\toprule comes from the booktabs package/.test(toprule.text), toprule.text);
  eq("\\includegraphics is graphicx", hintFor(undefinedCs("\\includegraphics"), pdftex).add, "\\usepackage{graphicx}");
  eq("\\cref is cleveref", hintFor(undefinedCs("\\cref"), pdftex).add, "\\usepackage{cleveref}");
  eq("\\SI is siunitx", hintFor(undefinedCs("\\SI"), pdftex).add, "\\usepackage{siunitx}");
  eq("an unknown command gets no package", hintFor(undefinedCs("\\mytypo"), pdftex).add, undefined);
  check("but is named", /\\mytypo is not defined here/.test(hintFor(undefinedCs("\\mytypo"), pdftex).text));
  check("an error with no command still gets a hint", /A command on this line is not defined/.test(hintFor(undefinedCs(undefined), pdftex).text));
}

console.log("a pdfTeX command under XeLaTeX");
{
  const xe = hintFor(undefinedCs("\\pdfinfo"), xetex);
  check("\\pdfinfo under XeTeX says to compile with pdfLaTeX", /pdfTeX command, and this compile ran XeLaTeX/.test(xe.text), xe.text);
  check("and adds nothing", xe.add === undefined);
  const lua = hintFor(undefinedCs("\\pdfoutput"), { engine: "LuaHBTeX" });
  check("LuaLaTeX by its name", /ran LuaLaTeX/.test(lua.text), lua.text);
  check("under pdfTeX itself it is an ordinary undefined command",
        !/pdfTeX command/.test(hintFor(undefinedCs("\\pdfinfo"), pdftex).text));
}

console.log("an environment from a package the document does not load");
{
  const env = (name) => hintFor({ message: `LaTeX Error: Environment ${name} undefined.` }, pdftex);
  eq("align is amsmath", env("align").add, "\\usepackage{amsmath}");
  eq("align* too", env("align*").add, "\\usepackage{amsmath}");
  eq("tikzpicture is tikz", env("tikzpicture").add, "\\usepackage{tikz}");
  eq("subfigure is subcaption", env("subfigure").add, "\\usepackage{subcaption}");
  check("an unknown one says to check its spelling", /check its spelling/.test(env("mything").text));
}

console.log("a font TeX Live does not carry");
{
  eq("Georgia is Gelasio", fontAlternative("Georgia"), { font: "Georgia", replacement: "Gelasio" });
  eq("a face of it too", fontAlternative("Georgia-Italic").replacement, "Gelasio");
  eq("Tahoma Bold is Tahoma's", fontAlternative("Tahoma Bold").replacement, "DejaVu Sans");
  eq("a file name", fontAlternative("[calibri.ttf]").replacement, "Carlito");
  eq("Times New Roman", fontAlternative("Times New Roman").replacement, "Tinos");
  eq("a font with no alternative", fontAlternative("Inria Sans"), null);
  const georgia = hintFor({ message: "Package fontspec Error:", more: "The font \"Georgia\" cannot be found; this may be but", font: "Georgia" }, xetex);
  check("the hint says what to replace, and that the layout stays",
        /Replace "Georgia" with "Gelasio"/.test(georgia.text) && /same letter widths/.test(georgia.text), georgia.text);
  const tahoma = hintFor({ message: "Font TU/Tahoma(0)/m/n/10.95=Tahoma at 9.85492pt not loadable: Metric (TFM) file or installed font not found." }, xetex);
  check("a Font line read by its own words, with no layout promise for a font of other widths",
        /Replace "Tahoma" with "DejaVu Sans"/.test(tahoma.text) && !/same letter widths/.test(tahoma.text), tahoma.text);
  check("a font with no alternative says what to do",
        /not installed where this compile ran/.test(hintFor({ message: "Package fontspec Error:", font: "Inria Sans" }, xetex).text));
}

console.log("a missing file");
{
  const file = (name) => hintFor({ message: `LaTeX Error: File \`${name}' not found.` }, pdftex).text;
  check("a package: misspelt or not in TeX Live", /booktabz\.sty is not available/.test(file("booktabz.sty")));
  check("anything else: the path, the case, the extension", /case-sensitive/.test(file("figures/Plot.png")));
}

console.log("errors in TeX's own words");
{
  const said = (message) => hintFor({ message }, pdftex)?.text || "";
  check("Missing $", /math-only symbol/.test(said("Missing $ inserted.")));
  check("a stray &", /\\&/.test(said("Misplaced alignment tab character &.")));
  check("too many columns", /more & than the table has columns/.test(said("Extra alignment tab has been changed to \\cr.")));
  check("Missing \\begin{document}", /before \\begin\{document\}/.test(said("LaTeX Error: Missing \\begin{document}.")));
  check("an \\end that does not match", /does not match/.test(said("LaTeX Error: \\begin{itemize} on input line 4 ended by \\end{enumerate}.")));
  check("an option clash", /loaded twice/.test(said("LaTeX Error: Option clash for package xcolor.")));
  check("a Unicode character under pdfLaTeX", /XeLaTeX or LuaLaTeX/.test(said("LaTeX Error: Unicode character ✓ (U+2713) not set up for use with LaTeX.")));
  eq("an error no rule knows has no hint", hintFor({ message: "Something nobody has seen." }, pdftex), null);
}

console.log("end to end: the logs GitHub's runner wrote");
{
  const aaai = parse([
    "This is XeTeX, Version 3.141592653-2.6-0.999998 (TeX Live 2026) (preloaded format=xelatex 2026.11.22)  29 NOV 2026 06:42",
    "./formatting-instructions-latex.tex:10: Undefined control sequence.",
    "l.10 \\pdfinfo",
    "             {",
    "",
    "./formatting-instructions-latex.tex:11: LaTeX Error: Missing \\begin{document}.",
    "",
    "l.11 /",
    "      Title (Insert Your Title Here)"
  ].join("\n"));
  const hints = aaai.errors.map((e) => hintFor(e, aaai)?.text || "");
  check("the AAAI template's first error is a pdfTeX command under XeLaTeX", /\\pdfinfo is a pdfTeX command/.test(hints[0]), hints[0]);
  check("its second, text before \\begin{document}", /before \\begin\{document\}/.test(hints[1]), hints[1]);
  const thesis = parse([
    "This is XeTeX, Version 3.141592653-2.6-0.999998 (TeX Live 2026) (preloaded format=xelatex 2026.11.22)  29 NOV 2026 05:51",
    "./thesis.tex:52: Font TU/TahomaBold(0)/m/n/10.95=\"Tahoma Bold\" at 10.95pt not l",
    "oadable: Metric (TFM) file or installed font not found.",
    "l.52 \\maketitle"
  ].join("\n"));
  check("the thesis's wrapped Tahoma Bold gets Tahoma's replacement",
        /Replace "Tahoma" with "DejaVu Sans"/.test(hintFor(thesis.errors[0], thesis)?.text || ""), JSON.stringify(thesis.errors[0]));
}

console.log("what every hint says");
{
  const samples = [
    hintFor(undefinedCs("\\toprule"), pdftex), hintFor(undefinedCs("\\pdfinfo"), xetex),
    hintFor({ message: "Package fontspec Error:", font: "Georgia" }, xetex),
    hintFor({ message: "LaTeX Error: Environment align undefined." }, pdftex),
    hintFor({ message: "Missing $ inserted." }, pdftex)
  ];
  check("no em dash in a hint", samples.every((h) => !/\u2014/.test(h.text)), samples.map((h) => h.text).join(" | "));
  check("every hint ends as a sentence", samples.every((h) => /[.)]$/.test(h.text)), samples.map((h) => h.text).join(" | "));
}

console.log("an argument never closed, and a PDF pdfTeX does not write");
{
const runawayLog = [
  "This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (preloaded format=pdflatex 2026.1.1)",
  "(./main.tex",
  "Runaway argument?",
  "\\pgfmathtruncatemacro {\\az }{35+10*\\k }\\begin {figure}[H] \\centering \\ETC.",
  "! File ended while scanning use of \\pgffor@collectargument.",
  "<inserted text> ",
  "                \\par ",
  "<*> main.tex",
  "            ",
  "I suspect you have forgotten a `}', causing me",
  "to read past where you wanted me to stop.",
  "",
  "! Emergency stop.",
  "<*> main.tex",
  "            ",
  "*** (job aborted, no legal \\end found)",
  "",
  "!  ==> Fatal error occurred, no output PDF file produced!",
  ""
].join("\n");
// The compile benchmark's shape: a \foreach whose body is never closed.
const runawaySource = "\\documentclass{article}\n\\begin{document}\nText {with} \\{braces\\} % and a { in a comment\n" +
  "\\verb|{| and \\verb*+}+\n\\begin{verbatim}\n{ open in verbatim\n\\end{verbatim}\n" +
  "\\foreach \\k in {1,...,3}{%\n  \\begin{figure}\\caption{\\k}\\end{figure}\n\\fi\n\\end{document}\n";
  eq("the brace no } closes, past comments, escapes, \\verb and verbatim",
     unclosedBrace(runawaySource), { line: 8, text: "\\foreach \\k in {1,...,3}{%", open: 1 });
  eq("closed, there is none", unclosedBrace(runawaySource.replace("\\end{figure}\n", "\\end{figure}}\n")), null);
  eq("with CRLF lines, the same line and no carriage return",
     unclosedBrace(runawaySource.replace(/\n/g, "\r\n")), { line: 8, text: "\\foreach \\k in {1,...,3}{%", open: 1 });
  eq("the outermost of two, and how many", unclosedBrace("a\n\\textbf{b \\emph{c\n"), { line: 2, text: "\\textbf{b \\emph{c", open: 2 });
  eq("an extra } is not this error's", unclosedBrace("a}\nb{c}\n"), null);
  const log = parse(runawayLog);
  const [runaway, , fatal] = log.errors;
  const placed = hintFor(runaway, log, { source: runawaySource });
  check("with the file's text, the hint names the line TeX could not", !!placed && placed.line === 8 &&
    /The \{ on line 8 is never closed/.test(placed.text) && placed.text.includes("\\foreach \\k in {1,...,3}{%"), JSON.stringify(placed));
  check("without it, the general hint", /never closed before the file ends/.test(hintFor(runaway, log).text) && !hintFor(runaway, log).line);
  check("a long line is cut", /…"/.test(hintFor(runaway, log, { source: `\\x{${"y".repeat(100)}\n` }).text));
  check("no PDF from pdfTeX says why XeLaTeX had pages", /XeLaTeX keeps those pages/.test((hintFor(fatal, log) || {}).text || ""), JSON.stringify(fatal));
}

console.log("where a package's line goes in the preamble");
{
  const add = "\\usepackage{booktabs}";
  /** The document with the line put in, checked to be on the line said. */
  const put = (source, line = add) => {
    const place = preambleLine(source, line);
    if (!place || place.already) return place;
    const out = source.slice(0, place.at) + place.insert + source.slice(place.at);
    return out.split("\n")[place.line - 1] === line ? out : `line ${place.line} of: ${out}`;
  };
  const doc = (...preamble) => ["\\documentclass[11pt]{article}", ...preamble, "\\begin{document}", "x", "\\end{document}", ""].join("\n");
  eq("after the last package", put(doc("\\usepackage{a}", "\\usepackage[x]{b} % b", "\\title{T}")),
     doc("\\usepackage{a}", "\\usepackage[x]{b} % b", add, "\\title{T}"));
  eq("after \\documentclass when there is none", put(doc("\\title{T}")), doc(add, "\\title{T}"));
  eq("after a load over several lines, its options' braces and all", put(doc("\\usepackage[", "  a={x]y},", "  b", "]{geometry}", "\\title{T}")),
     doc("\\usepackage[", "  a={x]y},", "  b", "]{geometry}", add, "\\title{T}"));
  eq("and after its date", put(doc("\\usepackage{a}[2020/01/01]")), doc("\\usepackage{a}[2020/01/01]", add));
  eq("not after one in a comment", put(doc("\\usepackage{a}", "\\title{T}", "% \\usepackage{b}")),
     doc("\\usepackage{a}", add, "\\title{T}", "% \\usepackage{b}"));
  eq("nor after one only some engines load", put(doc("\\usepackage{a}", "\\ifxetex", "\\usepackage{fontspec}", "\\else", "\\usepackage[T1]{fontenc}", "\\fi")),
     doc("\\usepackage{a}", add, "\\ifxetex", "\\usepackage{fontspec}", "\\else", "\\usepackage[T1]{fontenc}", "\\fi"));
  eq("a switch being made is no test of it", put(doc("\\newif\\ifdraft", "\\usepackage{a}")), doc("\\newif\\ifdraft", "\\usepackage{a}", add));
  eq("nor is a test that takes its branches as arguments", put(doc("\\ifthenelse{\\x}{y}{z}", "\\usepackage{a}")), doc("\\ifthenelse{\\x}{y}{z}", "\\usepackage{a}", add));
  eq("nor after one in a hook's argument", put(doc("\\usepackage{a}", "\\AtBeginDocument{\\usepackage{b}}")),
     doc("\\usepackage{a}", add, "\\AtBeginDocument{\\usepackage{b}}"));
  eq("nor after one of a file the document writes", put(doc("\\usepackage{a}", "\\begin{filecontents}{my.sty}", "\\RequirePackage{b}", "\\end{filecontents}")),
     doc("\\usepackage{a}", add, "\\begin{filecontents}{my.sty}", "\\RequirePackage{b}", "\\end{filecontents}"));
  eq("before hyperref, which asks to come last", put(doc("\\usepackage{a}", "\\usepackage[hidelinks]{hyperref}", "\\usepackage{cleveref}")),
     doc("\\usepackage{a}", add, "\\usepackage[hidelinks]{hyperref}", "\\usepackage{cleveref}"));
  eq("but cleveref after it", put(doc("\\usepackage{hyperref}"), "\\usepackage{cleveref}"), doc("\\usepackage{hyperref}", "\\usepackage{cleveref}"));
  eq("and hyperref before cleveref", put(doc("\\usepackage{cleveref}"), "\\usepackage{hyperref}"), doc("\\usepackage{hyperref}", "\\usepackage{cleveref}"));
  eq("a package loaded already is named by its line, and not added again", preambleLine(doc("\\usepackage{a,", " booktabs }"), add), { already: true, line: 2 });
  check("one in the body is not a load", typeof put(doc() + "\\usepackage{booktabs}\n") === "string");
  eq("a document on one line keeps its order", put("\\documentclass{article}\\usepackage{a}\\begin{document}x\\end{document}"),
     "\\documentclass{article}\\usepackage{a}\n" + add + "\n\\begin{document}x\\end{document}");
  eq("a file that ends in its preamble", put("\\documentclass{article}"), "\\documentclass{article}\n" + add);
  eq("a chapter has no preamble", preambleLine("\\section{One}\n", add), null);
  eq("nor does a class only a comment names", preambleLine("% \\documentclass{article}\n", add), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
