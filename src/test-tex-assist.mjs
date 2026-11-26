// Tests for the editor's LaTeX readings (src/tex/assist.js): completion,
// the outline, the word count, and what a spellchecker must leave alone.
//
// Each reading is a regex-sized model of a TeX construct, so the cases here
// are the ones a real document throws at it: a \cite with options and a
// key list, a \\ line break that is not a command, a heading with \emph in
// it, a commented-out section, a dollar sign that is not math, a preamble
// that is not the paper. The samples in texs/ are read too, so the outline
// and the count meet the documents the image ships with.
//
// Run with: node src/test-tex-assist.mjs

import { readFileSync, existsSync } from "node:fs";
import {
  completionContext, stripComments, labelsIn, bibEntries, definitionsIn, outline, outlineTree, sectionAt,
  includesOf, countWords, nonProse, foldEnd, toggleWrap, COMMANDS, ENVIRONMENTS
} from "./tex/assist.js";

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

// --------------------------------------------------------------- completion

console.log("\nwhat the cursor is asking to complete");
{
  eq("inside \\ref{", completionContext("see Fig.~\\ref{fig:ar"), { kind: "ref", prefix: "fig:ar", from: 14 });
  eq("an empty \\eqref{", completionContext("(\\eqref{"), { kind: "ref", prefix: "", from: 8 });
  eq("\\cref* counts", completionContext("\\cref*{sec").kind, "ref");
  eq("a cite key", completionContext("as in \\cite{knu"), { kind: "cite", prefix: "knu", from: 12 });
  eq("the key after the last comma of a list",
     completionContext("\\citep{knuth84, lamp"), { kind: "cite", prefix: "lamp", from: 16 });
  eq("with a space after the comma, from where the key starts",
     completionContext("\\cite{a, b").from, 9);
  eq("options before the keys", completionContext("\\parencite[see][p.~3]{doe").kind, "cite");
  eq("an environment name", completionContext("\\begin{ali"), { kind: "env", prefix: "ali", from: 7 });
  eq("and its \\end", completionContext("\\end{").kind, "env");
  eq("a command", completionContext("text \\sec"), { kind: "command", prefix: "sec", from: 5 });
  eq("a bare backslash starts one", completionContext("\\"), { kind: "command", prefix: "", from: 0 });
  eq("\\\\ is a line break, not a command", completionContext("end of line \\\\"), null);
  eq("and text after it is not one either", completionContext("a \\\\next"), null);
  eq("but \\\\\\foo is a break then a command", completionContext("\\\\\\foo").kind, "command");
  eq("a closed \\ref is done", completionContext("\\ref{a} and"), null);
  eq("plain text asks nothing", completionContext("hello world"), null);
}

console.log("\nwhere the keys come from");
{
  const tex = "\\section{A}\\label{sec:a}\n% \\label{sec:commented}\nx \\label{ eq:1 }\n";
  eq("labels in order, comments skipped, spaces trimmed", labelsIn(tex), ["sec:a", "eq:1"]);
  eq("an escaped percent is not a comment", stripComments("50\\% done % note"), "50\\% done ");

  const bib = [
    "@string{ieee = {IEEE}}",
    "@article{knuth84,",
    "  author = {Donald E. Knuth},",
    "  title  = {Literate {P}rogramming},",
    "  year   = 1984,",
    "}",
    "@InProceedings{ lamport:94 , title = \"LaTeX: A Document\", year={1994}}",
    "@comment{ignored, x}"
  ].join("\n");
  const entries = bibEntries(bib);
  eq("entries, not @string or @comment", entries.map((e) => e.key), ["knuth84", "lamport:94"]);
  eq("fields with nested braces, quotes and bare numbers",
     entries.map((e) => [e.type, e.title, e.author, e.year]),
     [["article", "Literate Programming", "Donald E. Knuth", "1984"],
      ["inproceedings", "LaTeX: A Document", "", "1994"]]);

  const defs = definitionsIn(
    "\\newcommand{\\R}{\\mathbb{R}}\n\\renewcommand*\\vec[1]{#1}\n\\DeclareMathOperator{\\argmax}{arg\\,max}\n" +
    "\\def\\foo{x}\n\\newenvironment{proofsketch}{}{}\n\\newtheorem{conjecture}{Conjecture}\n% \\newcommand{\\gone}{}\n");
  eq("defined commands", defs.commands.sort(), ["R", "argmax", "foo", "vec"]);
  eq("defined environments", defs.environments.sort(), ["conjecture", "proofsketch"]);
  check("built-in lists are there", COMMANDS.includes("section") && ENVIRONMENTS.includes("align*"));
}

// --------------------------------------------------------------- outline

console.log("\nthe outline of a file");
{
  const tex = [
    "\\documentclass{article}",          // 1
    "\\begin{document}",                 // 2
    "\\section{Introduction}",           // 3
    "Text.",                             // 4
    "\\subsection*{The \\emph{real} goal}", // 5
    "% \\section{Commented out}",        // 6
    "\\section[Short]{A Much Longer \\\\ Title}", // 7
    "\\paragraph{Aside}",                // 8
    "\\section{Unclosed"                 // 9
  ].join("\n");
  const entries = outline(tex);
  eq("titles and lines, commented and unclosed sections skipped",
     entries.map((e) => [e.level, e.title, e.line]),
     [[2, "Introduction", 3], [3, "The real goal", 5], [2, "A Much Longer Title", 7], [5, "Aside", 8]]);
  eq("starred is recorded", entries[1].starred, true);
  eq("the current section is the last one above the cursor", sectionAt(entries, 6), 1);
  eq("above every section there is none", sectionAt(entries, 1), -1);

  const tree = outlineTree(entries);
  eq("the outline's parents: a skipped level still nests, a section closes all",
     tree.parent, [-1, 0, -1, 2]);
  eq("its children are the direct ones, in document order",
     tree.children, [[1], [], [3], []]);
  const nested = outlineTree(outline([
    "\\section{A}", "\\subsection{A.1}", "\\subsubsection{A.1.a}",
    "\\subsection{A.2}", "\\section{B}"
  ].join("\n")));
  eq("a shallower heading closes the entries below it", nested.parent, [-1, 0, 1, 0, -1]);
  eq("siblings stay children of the same parent", nested.children, [[1, 3], [2], [], [], []]);

  const sample = "texs/qdoa/paper_qdoa.tex";
  if (existsSync(sample)) {
    const real = outline(readFileSync(sample, "utf8"));
    check("a real paper has an outline", real.length > 5, String(real.length));
    check("with no empty titles", real.every((e) => e.title.length > 0),
          JSON.stringify(real.filter((e) => !e.title)));
    check("and lines in order", real.every((e, i) => i === 0 || e.line >= real[i - 1].line));
  }
}

console.log("\nwhat a document pulls in");
{
  eq("\\input and \\include, .tex added, ./ removed, comments skipped",
     includesOf("\\input{chapters/intro}\n\\include{./appendix}\n% \\input{gone}\n\\input{table.tikz}\n\\subfile{part2.tex}"),
     ["chapters/intro.tex", "appendix.tex", "table.tikz", "part2.tex"]);
}

// --------------------------------------------------------------- word count

console.log("\ncounting words the way texcount does");
{
  const tex = [
    "\\documentclass{article}",
    "\\usepackage{amsmath}",
    "\\title{Not Counted Here}",
    "\\begin{document}",
    "\\section{Two Words}",
    "One two three, four-five; it's \\emph{six} seven.",
    "Inline $x^2 + y$ math and \\(a\\) more. Cost is 50\\% or \\$5.",
    "\\begin{equation} E = mc^2 \\label{eq:e} \\end{equation}",
    "See \\ref{eq:e} and \\cite{knuth84}. % a comment with words",
    "\\begin{figure}\\includegraphics{plot.png}\\caption{A \\textbf{bold} caption}\\end{figure}",
    "\\[ \\int f \\]",
    "\\end{document}",
    "after the end"
  ].join("\n");
  const count = countWords(tex);
  eq("headers", count.headers, 2);
  eq("captions", count.captions, 3);
  eq("inline formulas", count.inlineMath, 2);
  eq("display formulas", count.displayMath, 2);
  // One two three four-five it's six seven (7) + Inline math and more Cost
  // is 50 or 5 (9) + See and (2) = 18.
  eq("running text: preamble, math, keys, labels, comments and commands excluded", count.words, 18);
  eq("a fragment with no \\begin{document} is counted whole", countWords("Just three words.").words, 3);
  eq("an escaped dollar does not open math",
     countWords("Pay \\$5 now, then $x$ and \\$6 later.").words, 7);
  eq("unicode words count", countWords("Ünïcode wörds ćount").words, 3);
}

// --------------------------------------------------------------- spellcheck

console.log("\nwhat the spellchecker must not mark");
{
  const text = "The \\textbf{quik} fox \\cite{knuthh} and $\\alpha x$ % commnt\n\\begin{itemize}";
  const ranges = nonProse(text);
  const cover = (word) => {
    const at = text.indexOf(word);
    return ranges.some(([from, to]) => from <= at && at + word.length <= to);
  };
  check("command names are not prose", cover("\\textbf") && cover("\\begin{itemize}"));
  check("but a command's text argument is", !cover("quik"));
  check("citation keys are not", cover("knuthh"));
  check("math is not", cover("\\alpha x"));
  check("comments are not", cover("commnt"));
  check("plain words are", !cover("The") && !cover("fox"));
  check("ranges come back merged and ordered",
        ranges.every(([f, t], i) => f < t && (i === 0 || f > ranges[i - 1][1])));
  const dollar = "costs \\$5 and words";
  check("text after an escaped dollar stays prose",
        !nonProse(dollar).some(([f, t]) => f <= dollar.indexOf("words") && dollar.indexOf("words") < t));
}

console.log("\nwhat the gutter folds");
{
  const doc = [
    "\\documentclass{article}",          // 1
    "\\begin{document}",                  // 2
    "\\section{Intro}",                   // 3
    "Text.",                              // 4
    "\\begin{figure}",                    // 5
    "  \\begin{figure}",                  // 6  (nested, same name)
    "  \\end{figure}",                    // 7
    "\\end{figure}",                      // 8
    "\\subsection{Detail}",               // 9
    "More.",                              // 10
    "",                                   // 11
    "\\section*{Next}",                   // 12
    "% \\begin{table}",                   // 13
    "\\begin{itemize} \\item a \\end{itemize}", // 14
    "\\begin{quote}",                     // 15
    "\\end{quote}",                       // 16
    "Last.",                              // 17
    "\\end{document}"                     // 18
  ];
  const at = (n) => foldEnd((i) => doc[i - 1], doc.length, n);
  eq("an environment folds to the line before its \\end", at(5), 7);
  eq("the inner one of the same name folds on its own", at(6), null);
  eq("a section folds to the line before the next of its level, past its subsections", at(3), 10);
  eq("a subsection to the next heading above it, blank lines left out", at(9), 10);
  eq("a starred section to \\end{document}", at(12), 17);
  eq("the document environment folds too", at(2), 17);
  eq("a commented \\begin opens nothing", at(13), null);
  eq("nor one closed on its own line", at(14), null);
  eq("nor one closed on the next", at(15), null);
  eq("an ordinary line opens nothing", at(4), null);
  eq("an \\end with no \\begin before it in reach is no fold",
     foldEnd((i) => ["\\begin{x}", "a", "b"][i - 1], 3, 1), null);
  eq("the scan stops at its limit", foldEnd((i) => (i === 1 ? "\\begin{x}" : "a"), 100000, 1, { limit: 50 }), null);
}

// ------------------------------------------------------------ bold and italic

console.log("\nCtrl+B and Ctrl+I wrap a selection, and take the wrapping off again");
{
  // Applies the answer the way the editor does: changes against the original
  // document, the later one first so the earlier offsets hold.
  const apply = (doc, from, to, command) => {
    const answer = toggleWrap((a, b) => doc.slice(a, b), doc.length, from, to, command);
    let out = doc;
    for (const c of [...answer.changes].sort((a, b) => b.from - a.from)) {
      out = out.slice(0, c.from) + c.insert + out.slice(c.to);
    }
    return { doc: out, sel: out.slice(answer.anchor, answer.head), anchor: answer.anchor, head: answer.head };
  };
  const wrapped = apply("a word here", 2, 6, "textbf");
  eq("a selection is wrapped", wrapped.doc, "a \\textbf{word} here");
  eq("and stays selected inside the braces", wrapped.sel, "word");
  const back = apply(wrapped.doc, wrapped.anchor, wrapped.head, "textbf");
  eq("the same keys unwrap it", back.doc, "a word here");
  eq("leaving the word selected", back.sel, "word");
  const whole = apply("a \\textit{word} here", 2, 15, "textit");
  eq("a selection of the whole command unwraps too", whole.doc, "a word here");
  eq("with the word selected", whole.sel, "word");
  const empty = apply("ab", 1, 1, "textit");
  eq("an empty selection gets an empty argument", empty.doc, "a\\textit{}b");
  eq("with the cursor inside it", [empty.anchor, empty.head], [9, 9]);
  const other = apply("a \\textit{word} here", 10, 14, "textbf");
  eq("another command's argument is wrapped, not unwrapped", other.doc, "a \\textit{\\textbf{word}} here");
  const unbalanced = apply("\\textbf{a}b}", 0, 12, "textbf");
  eq("a selection whose braces do not pair is wrapped, not cut", unbalanced.doc, "\\textbf{\\textbf{a}b}}");
  const start = apply("word", 0, 4, "textbf");
  eq("a selection at the very start", start.doc, "\\textbf{word}");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
