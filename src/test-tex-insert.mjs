// Tests for src/tex/insert.js, the editor page's Insert menu.
//
// An insertion replaces the selection and selects what the writer types
// next. Two things go wrong quietly: a selection that lands one character
// off (the writer types over a brace), and a block environment started in
// the middle of a sentence. Each kind is checked for the text it writes and
// the part of it left selected, with and without a selection.
//
// Run with: node src/test-tex-insert.mjs

import { insertion, INSERTIONS, HEADINGS, STYLES } from "./tex/insert.js";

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
/** What ends up selected. */
const picked = (out) => out.text.slice(out.from, out.to);

console.log("inline pieces");
{
  let out = insertion("inlineMath", "");
  eq("inline math, empty: the cursor between the dollars", [out.text, out.from, out.to], ["$$", 1, 1]);
  out = insertion("inlineMath", "x^2");
  eq("inline math keeps the selection selected", [out.text, picked(out)], ["$x^2$", "x^2"]);
  out = insertion("ref", "");
  eq("\\ref, empty: inside the braces", [out.text, out.from], ["\\ref{}", 5]);
  out = insertion("cite", "knuth84");
  eq("\\cite around a key", [out.text, picked(out)], ["\\cite{knuth84}", "knuth84"]);
  out = insertion("footnote", "a note");
  eq("footnote", [out.text, picked(out)], ["\\footnote{a note}", "a note"]);
  out = insertion("href", "");
  eq("a link selects its URL", [out.text, picked(out)], ["\\href{https://}{text}", "https://"]);
  out = insertion("href", "the site");
  eq("a link around the selection", out.text, "\\href{https://}{the site}");
}

console.log("blocks");
{
  let out = insertion("figure", "");
  check("a figure is a figure environment", /^\\begin\{figure\}\[h\][\s\S]*\\end\{figure\}\n$/.test(out.text));
  eq("with the file name selected", picked(out), "image");
  out = insertion("figure", "plots/a.pdf");
  check("a selected name becomes the graphic", out.text.includes("{plots/a.pdf}"));
  eq("and the caption is selected", picked(out), "Caption");
  out = insertion("table", "");
  eq("a table selects its caption", picked(out), "Caption");
  check("its rows end in \\\\", out.text.includes("A & B & C \\\\\n"));
  out = insertion("itemize", "one\n\n  two  \n");
  eq("a list: one item a line, blank lines left out",
     out.text, "\\begin{itemize}\n  \\item one\n  \\item two\n\\end{itemize}\n");
  eq("the cursor after the last item", out.text.slice(0, out.from).endsWith("\\item two"), true);
  out = insertion("enumerate", "");
  eq("an empty list has one empty item, the cursor in it",
     [out.text, out.text.slice(0, out.from)], ["\\begin{enumerate}\n  \\item \n\\end{enumerate}\n", "\\begin{enumerate}\n  \\item "]);
  out = insertion("displayMath", "E=mc^2");
  eq("display math", [out.text, out.text.slice(0, out.from)], ["\\[\n  E=mc^2\n\\]\n", "\\[\n  E=mc^2"]);
  out = insertion("equation", "");
  eq("an empty equation puts the cursor on its body line", out.text.slice(0, out.from), "\\begin{equation}\n  ");
  out = insertion("equation", "a=b");
  eq("an equation with a body selects its label", picked(out), "eq:label");
}

console.log("mid-line");
{
  let out = insertion("figure", "", { lineStart: false });
  check("a block mid-line starts on a line of its own", out.text.startsWith("\n\\begin{figure}"));
  eq("its placeholder still selected", picked(out), "image");
  out = insertion("itemize", "", { lineStart: false });
  eq("an empty list mid-line: the cursor still in the item", out.text.slice(0, out.from), "\n\\begin{itemize}\n  \\item ");
  out = insertion("inlineMath", "", { lineStart: false });
  eq("inline pieces take no line break", out.text, "$$");
}

console.log("menus");
{
  for (const kind of Object.keys(INSERTIONS)) {
    const out = insertion(kind, "x");
    check(`${kind}: the selection is inside the text`, out.from >= 0 && out.to <= out.text.length && out.from <= out.to);
  }
  let threw = false;
  try { insertion("nope"); } catch { threw = true; }
  check("an unknown kind is an error", threw);
  eq("headings", Object.keys(HEADINGS), ["section", "subsection", "subsubsection", "paragraph"]);
  check("Bold and Italic are tex.js's own commands", STYLES.textbf === "Bold" && STYLES.textit === "Italic");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
