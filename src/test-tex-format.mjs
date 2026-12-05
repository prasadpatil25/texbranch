// Tests for the LaTeX formatter (src/tex/format.js): the editor's Format
// document (Shift+Alt+F) and, with a selection, the selected lines.
//
// A formatter that changed what TeX reads would be worse than none, so the
// cases here are the ones that could: a brace in a comment or in \verb, an
// escaped brace or percent, a verbatim block whose spaces are its content,
// an environment opened and closed on one line. The rest is the shape of
// the result: levels by structure, closers at the level they close to, the
// same lines in the same order, a second pass changing nothing. Every
// .tex file under texs/ (local only; skipped without them) is formatted
// and checked to change whitespace only, keep its line count and settle.
//
// Run with: node src/test-tex-format.mjs

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { formatLatex, formatEdits, codeOf, levelsOf } from "./tex/format.js";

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
const fmt = (lines, options) => formatLatex(lines.join("\n"), options).split("\n");

console.log("levels by structure");
{
  eq("environments nest, document adds no level", fmt([
    "\\begin{document}",
    "\\begin{itemize}",
    "\\item one",
    "\\begin{enumerate}",
    "\\item nested",
    "\\end{enumerate}",
    "\\end{itemize}",
    "\\end{document}"
  ]), [
    "\\begin{document}",
    "\\begin{itemize}",
    "  \\item one",
    "  \\begin{enumerate}",
    "    \\item nested",
    "  \\end{enumerate}",
    "\\end{itemize}",
    "\\end{document}"
  ]);
  eq("a brace group over lines is a level, its closer back at the opening's", fmt([
    "\\newcommand{\\vect}[1]{%",
    "\\mathbf{#1}%",
    "}"
  ]), ["\\newcommand{\\vect}[1]{%", "  \\mathbf{#1}%", "}"]);
  eq("display math is a level", fmt(["\\[", "x = y", "\\]"]), ["\\[", "  x = y", "\\]"]);
  eq("an environment opened and closed on one line is no level", fmt([
    "\\begin{tabular}{ll} a & b \\end{tabular}",
    "after"
  ]), ["\\begin{tabular}{ll} a & b \\end{tabular}", "after"]);
  eq("one opened on a line and closed on the next: the next is inside", fmt([
    "\\begin{figure}[h]\\centering",
    "\\includegraphics{a}\\end{figure}",
    "after"
  ]), ["\\begin{figure}[h]\\centering", "  \\includegraphics{a}\\end{figure}", "after"]);
  eq("a line that closes then opens stands at the outer level", fmt([
    "\\begin{a}", "x", "\\end{a}\\begin{b}", "y", "\\end{b}"
  ]), ["\\begin{a}", "  x", "\\end{a}\\begin{b}", "  y", "\\end{b}"]);
  eq("two closers at the start step back twice", fmt([
    "\\begin{a}", "\\begin{b}", "x", "\\end{b}\\end{a}"
  ]), ["\\begin{a}", "  \\begin{b}", "    x", "\\end{b}\\end{a}"]);
  eq("more closers than openers stop at the margin", fmt(["}", "}", "text"]), ["}", "}", "text"]);
  eq("the indent unit is the editor's", fmt(["\\begin{a}", "x", "\\end{a}"], { indent: "\t" }), ["\\begin{a}", "\tx", "\\end{a}"]);
}

console.log("what is not structure");
{
  eq("a brace in a comment counts for nothing; the comment line is indented like code", fmt([
    "\\begin{a}", "% {", "x % }}", "\\end{a}", "after"
  ]), ["\\begin{a}", "  % {", "  x % }}", "\\end{a}", "after"]);
  eq("escaped braces and percent are text", fmt([
    "\\begin{a}", "\\{ set \\} at 50\\% {", "x", "}", "\\end{a}"
  ]), ["\\begin{a}", "  \\{ set \\} at 50\\% {", "    x", "  }", "\\end{a}"]);
  eq("\\verb's argument is not structure", fmt([
    "\\begin{a}", "use \\verb|{| and \\verb+}+", "\\end{a}"
  ]), ["\\begin{a}", "  use \\verb|{| and \\verb+}+", "\\end{a}"]);
  eq("a line break \\\\ and \\left\\{ are text", fmt([
    "\\[", "a \\\\ \\left\\{ b \\right.", "\\]"
  ]), ["\\[", "  a \\\\ \\left\\{ b \\right.", "\\]"]);
  eq("codeOf drops the comment and blanks \\verb", codeOf("a \\verb|%{| b % c {"), "a   b ");
  eq("levelsOf: a closer, then text, then an opener", levelsOf("} text {"), { lead: 1, delta: 0, verbatim: null });
}

console.log("verbatim is left as it is");
{
  const src = [
    "\\begin{itemize}",
    "\\item code:",
    "\\begin{verbatim}",
    "   keep   {  this   ",
    "\t\ttabs too  ",
    "  \\end{verbatim}",
    "\\item after",
    "\\end{itemize}"
  ];
  eq("its lines and its \\end line keep every space, trailing ones too; the levels go on after it", fmt(src), [
    "\\begin{itemize}",
    "  \\item code:",
    "  \\begin{verbatim}",
    "   keep   {  this   ",
    "\t\ttabs too  ",
    "  \\end{verbatim}",
    "  \\item after",
    "\\end{itemize}"
  ]);
  eq("lstlisting with options, minted with its language", fmt([
    "\\begin{lstlisting}[language=C]", "int x = { 1 };", "\\end{lstlisting}",
    "\\begin{minted}{python}", "    def f():  ", "\\end{minted}", "after"
  ]), ["\\begin{lstlisting}[language=C]", "int x = { 1 };", "\\end{lstlisting}",
       "\\begin{minted}{python}", "    def f():  ", "\\end{minted}", "after"]);
  eq("one opened and closed on a line leaves nothing open", fmt([
    "\\begin{verbatim} {x \\end{verbatim}", "  after"
  ]), ["\\begin{verbatim} {x \\end{verbatim}", "after"]);
}

console.log("whitespace, lines and line breaks");
{
  eq("trailing spaces go, blank lines are empty", fmt(["a   ", "  \t ", "b\t"]), ["a", "", "b"]);
  const crlf = "\\begin{a}\r\nx  \r\n\\end{a}\r\n";
  eq("CRLF stays CRLF", formatLatex(crlf), "\\begin{a}\r\n  x\r\n\\end{a}\r\n");
  eq("a final newline stays, and none is added", [formatLatex("a\n"), formatLatex("a")], ["a\n", "a"]);
}

console.log("formatting the selected lines");
{
  const text = ["\\begin{a}", "x", "\\begin{b}", "y", "\\end{b}", "\\end{a}"].join("\n");
  const edits = formatEdits(text, { fromLine: 3, toLine: 4 });
  eq("only the selected lines change, at the levels of the whole document",
     edits.map((e) => e.insert), ["  \\begin{b}", "    y"]);
  let applied = text;
  for (const e of [...edits].reverse()) applied = applied.slice(0, e.from) + e.insert + applied.slice(e.to);
  eq("the edits' offsets are the source's", applied.split("\n"), ["\\begin{a}", "x", "  \\begin{b}", "    y", "\\end{b}", "\\end{a}"]);
  eq("a formatted document needs no edit", formatEdits(formatLatex(text)), []);
  const mixed = "\\begin{a}\r\nx\ny\r\n\\end{a}";
  let fixed = mixed;
  for (const e of [...formatEdits(mixed)].reverse()) fixed = fixed.slice(0, e.from) + e.insert + fixed.slice(e.to);
  eq("mixed line breaks: every offset still lands on its line", fixed, "\\begin{a}\r\n  x\n  y\r\n\\end{a}");
}

// The property that matters on real documents: only whitespace at the ends
// of lines changes, the line count stays, and a second pass is a no-op.
console.log("the texs/ documents");
{
  const root = fileURLToPath(new URL("../texs/", import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tex$/i.test(name)) files.push(p);
    }
  };
  if (!existsSync(root)) {
    console.log("  SKIP  no texs/ here (local only)");
  } else {
    walk(root);
    const squeeze = (t) => t.split(/\r\n|\n|\r/).map((l) => l.trim());
    const bad = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const out = formatLatex(text);
      const a = squeeze(text), b = squeeze(out);
      if (a.length !== b.length || a.some((l, i) => l !== b[i]) || formatLatex(out) !== out) bad.push(f.slice(root.length));
    }
    check(`all ${files.length} texs/ sources: whitespace alone changes, the lines stay, a second pass settles`,
      files.length > 0 && bad.length === 0, bad.slice(0, 5).join(", "));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
