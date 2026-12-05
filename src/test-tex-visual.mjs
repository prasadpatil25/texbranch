// Tests for the visual editor's reading of a source (src/tex/visual.js).
//
// Visual never changes the text: it draws spans of it differently, and hides
// markup while the cursor is elsewhere. So what matters is that the spans are
// exactly the markup -- a heading's hidden `\section{` and `}` and nothing of
// its title -- and that what is not markup is never taken for it: a comment,
// a verbatim block, math, an escaped brace or percent, an unclosed brace
// (which must not swallow the rest of the file). The figure's file is found
// as LaTeX finds it.
//
// Run with: node src/test-tex-visual.mjs

import { visualSpans, group, graphicsPaths, resolveGraphic, isVisualFile, MAX_ARG } from "./tex/visual.js";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}   ${detail}`); }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  check(name, a === e, `[got ${a}, want ${e}]`);
}
/** The spans of `text` as [kind, the text they cover]. */
const covered = (text) => visualSpans(text).map((s) => [s.kind, text.slice(s.from, s.to)]);

console.log("headings and styles: the markup, and nothing of the text");
{
  const text = "\\section{Intro}\n\\subsection*{A \\textbf{bold} start}\n";
  const spans = visualSpans(text);
  const h = spans[0];
  eq("a section is a heading of level 2", [h.kind, h.level], ["heading", 2]);
  eq("its markup is the command and the braces", [text.slice(...h.open), text.slice(...h.close)], ["\\section{", "}"]);
  const sub = spans[1];
  eq("a starred subsection's markup takes the star", [sub.level, text.slice(...sub.open)], [3, "\\subsection*{"]);
  const bold = spans[2];
  eq("a style inside a heading is read too", [bold.kind, bold.style, text.slice(bold.open[1], bold.close[0])], ["style", "bold", "bold"]);
  const short = "\\section[Short]{The long title}";
  const s = visualSpans(short)[0];
  eq("an optional short title is markup", short.slice(...s.open), "\\section[Short]{");
  eq("emph is italic, texttt mono", visualSpans("\\emph{a} \\texttt{b}").map((x) => x.style), ["italic", "mono"]);
  eq("a nested brace stays in the argument", covered("\\textit{a {b} c}"), [["style", "\\textit{a {b} c}"]]);
  eq("an escaped brace does not close it", covered("\\textbf{a \\} b}"), [["style", "\\textbf{a \\} b}"]]);
  eq("a space before the brace is allowed", covered("\\section {Spaced}").map((x) => x[0]), ["heading"]);
}

console.log("\nwhat is not markup");
{
  eq("a comment is one span, and its commands are not read", covered("a % \\section{x}\nb"), [["comment", "% \\section{x}"]]);
  eq("an escaped percent is text", covered("50\\% \\emph{off}").map((x) => x[0]), ["style"]);
  eq("inline math is one span", covered("so $a \\textbf{b}$ c"), [["math", "$a \\textbf{b}$"]]);
  eq("display math too, each form", covered("\\[x\\] $$y$$ \\(z\\)").map((x) => x[1]), ["\\[x\\]", "$$y$$", "\\(z\\)"]);
  eq("an escaped dollar is not math", covered("costs \\$5 and \\$6"), []);
  const env = "\\begin{equation}\n\\label{eq:a} x \\textbf{y}\n\\end{equation}";
  eq("a math environment is one span, labels and all", covered(env), [["math", env]]);
  eq("a verbatim block is nothing at all", covered("\\begin{verbatim}\n\\section{no}\n\\end{verbatim}\n\\emph{yes}").map((x) => x[1]), ["\\emph{yes}"]);
  eq("an unclosed brace is plain text, not a span to the end", covered("\\textbf{never closed\n\nnext \\emph{para}"), [["style", "\\emph{para}"]]);
  check("nor past MAX_ARG", covered(`\\textbf{${"x".repeat(MAX_ARG + 10)}}`).length === 0);
  eq("a dollar left open ends with its paragraph", covered("a $ b\n\n\\emph{c}").map((x) => x[0]), ["style"]);
  eq("a line break command is not markup", covered("a\\\\ b"), []);
  eq("an unknown command is left alone", covered("\\foo{bar} \\usepackage{x}"), []);
}

console.log("\nlists");
{
  const text = [
    "\\begin{itemize}", "  \\item one", "  \\item[--] dash", "\\end{itemize}",
    "\\begin{enumerate}", "  \\item first", "  \\begin{enumerate}", "    \\item inner", "  \\end{enumerate}", "  \\item second", "\\end{enumerate}",
    "\\begin{description}", "  \\item[Term] what it is", "\\end{description}"
  ].join("\n");
  const items = visualSpans(text).filter((s) => s.kind === "item");
  eq("bullets, numbers per list, and the labels given", items.map((s) => s.marker), ["\u2022", "--", "1.", "1.", "2.", "Term"]);
  eq("an item's markup is \\item and its [label]", items.map((s) => text.slice(s.from, s.to)), ["\\item", "\\item[--]", "\\item", "\\item", "\\item", "\\item[Term]"]);
  eq("the lists' \\begin and \\end are structure", visualSpans(text).filter((s) => s.kind === "env").length, 8);
  eq("an item outside any list is still a bullet", visualSpans("\\item x")[0].marker, "\u2022");
}

console.log("\ncitations, references, labels and figures");
{
  const cite = visualSpans("see \\cite[p.~4]{knuth84, lamport94}")[0];
  eq("a citation's keys, past its note", [cite.kind, cite.keys], ["cite", ["knuth84", "lamport94"]]);
  eq("its relatives too", visualSpans("\\parencite{a} \\citet*{b}").map((s) => [s.kind, s.command]), [["cite", "parencite"], ["cite", "citet*"]]);
  eq("references and labels", visualSpans("\\cref{sec:a,sec:b} \\eqref{eq:x} \\label{fig:y}").map((s) => [s.kind, s.keys]),
     [["ref", ["sec:a", "sec:b"]], ["ref", ["eq:x"]], ["label", ["fig:y"]]]);
  const fig = visualSpans("\\includegraphics[width=.5\\linewidth]{figures/plot}")[0];
  eq("a figure's file and options", [fig.kind, fig.name, fig.options], ["figure", "figures/plot", "width=.5\\linewidth"]);
  eq("an option holding braces", visualSpans("\\includegraphics[trim={1 2 3 4},clip]{a.png}")[0].name, "a.png");
}

console.log("\nwhere a figure's file is");
{
  const files = ["main.tex", "plot.pdf", "figures/scan.PNG", "figures/diagram.svg", "img/photo.jpg", "chapters/intro.tex", "chapters/local.png", "logo.png", "logo.pdf"];
  eq("named with its extension", resolveGraphic("logo.png", files), "logo.png");
  eq("named without: LaTeX's order, the PDF first", resolveGraphic("logo", files), "logo.pdf");
  eq("an upper-case extension", resolveGraphic("figures/scan", files), "figures/scan.PNG");
  const dirs = graphicsPaths("\\graphicspath{{figures/}{./img}}");
  eq("\\graphicspath's folders", dirs, ["figures/", "./img/"]);
  eq("found under them", [resolveGraphic("diagram", files, { dirs }), resolveGraphic("photo.jpg", files, { dirs })], ["figures/diagram.svg", "img/photo.jpg"]);
  eq("beside the file that names it", resolveGraphic("local", files, { from: "chapters/intro.tex" }), "chapters/local.png");
  eq("a ./ and a ../ are followed", resolveGraphic("./chapters/../plot", files), "plot.pdf");
  eq("none: null", resolveGraphic("missing", files), null);
  eq("nor out of the project", resolveGraphic("../logo.png", files), null);
}

console.log("\nwhich files");
{
  eq("a .tex is drawn, a class or a .bib not", ["a.tex", "b.LTX", "c.cls", "d.sty", "e.bib", ""].map(isVisualFile), [true, true, false, false, false, false]);
}

console.log("\ngroup()");
{
  eq("a brace group's content and end", group("{ab}c", 0), [1, 3, 4]);
  eq("a bracket group may hold a brace group with a ]", group("[a={]}]x", 0), [1, 6, 7]);
  eq("a comment's brace is not counted", group("{a % }\n}", 0), [1, 7, 8]);
}

// Every sample document: the spans are ordered, inside the text, and a
// heading's or a style's markup is exactly a command, its braces, and none
// of its argument.
const here = fileURLToPath(new URL(".", import.meta.url));
const texs = join(here, "..", "texs");
if (existsSync(texs)) {
  console.log("\nthe texs/ samples");
  const sources = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.tex$/i.test(name)) sources.push(path);
    }
  };
  walk(texs);
  let spans = 0, bad = [];
  for (const path of sources) {
    const text = readFileSync(path, "utf8");
    let last = -1;
    for (const s of visualSpans(text)) {
      spans++;
      const ok = s.from >= last && s.to <= text.length && s.from < s.to &&
        (!s.open || (/^\\[A-Za-z]+\*?\s*(\[[^]*\])?\s*\{$/.test(text.slice(...s.open)) && text.slice(...s.close) === "}"));
      if (!ok) { bad.push(`${path}:${s.from} ${s.kind} ${JSON.stringify(text.slice(s.from, Math.min(s.to, s.from + 60)))}`); if (bad.length > 5) break; }
      last = s.from;
    }
  }
  check(`${sources.length} sources, ${spans} spans: ordered, and every heading's and style's markup a command and its braces`, bad.length === 0, bad.join("\n    "));
} else {
  console.log("\n(texs/ is not here: its samples are skipped)");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failures:\n  " + failures.join("\n  "));
  process.exitCode = 1;
}
