// Tests for the cross-document xref lane: the xref-*.tex files that carry
// labels from one document's .aux to another document's \Sref and \Mref.
//
// The regression under test is a real report: texs/rrd compiles with every
// pointer into the supplement printing ??, because nothing ever wrote
// xref-supplement.tex. The real pair's own sources and a real .aux excerpt
// are the fixtures, so the suite fails when the parser drifts from the
// documents it exists for, not from a paraphrase of them.
//
// Run with: node src/test-tex-xref.mjs

import { readFileSync, existsSync } from "node:fs";
import { labelsFromAux, xrefFile, references, targets, dependencies, plan } from "./tex/xref.js";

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
// The texs/rrd pair is the paper's main text and supplement: local files,
// not in the repository (texs/ is ignored). Without them, the checks that
// read them are skipped and say so; the rest run on sources written here.
const SAMPLES = ["repo-as-root-disk", "supplement"].every((name) =>
  existsSync(new URL(`../texs/rrd/${name}.tex`, import.meta.url)));
if (!SAMPLES) console.log("  SKIP  the checks on texs/rrd: its .tex files are not here (texs/ is not in the repository)");
const source = (name) => ({
  name,
  text: readFileSync(new URL(`../texs/rrd/${name}.tex`, import.meta.url), "utf8")
});

// ------------------------------------------------------------- the label file

console.log("\na real .aux excerpt yields the labels and their printed numbers");
{
  const labels = labelsFromAux(readFileSync(new URL("./testdata/tex/xref.aux", import.meta.url), "utf8"));

  eq("four readable labels plus the truncated one", labels.size, 5);
  eq("a plain hyperref entry takes the first group", labels.get("sup:capabilities"), "S-XIV");
  eq("a title's macro and escaped percent do not leak into the number",
     labels.get("tab:latency"), "S3");
  eq("an empty number is a label too", labels.get("LastPage"), "");
  eq("a repeated name keeps its last value", labels.get("sup:params"), "S-XV");
  eq("a block cut off mid-value does not throw", labels.get("truncated"), "S7");
}

console.log("\nthe xref file is one definition per label, in the reader's namespace");
{
  const text = xrefFile(new Map([["sup:capabilities", "S-XIV"], ["tab:latency", "S3"]]),
                        "S", "Generated from supplement.aux by the compile chain");
  check("the provenance line comes first",
        text.startsWith("% Generated from supplement.aux by the compile chain. Do not edit by hand.\n"));
  check("definitions use the results.mjs idiom",
        text.includes("\\expandafter\\def\\csname xr@S@sup:capabilities\\endcsname{S-XIV}"));
  check("and the prefix of the reader, not one of their own",
        text.includes("xr@S@tab:latency") && !text.includes("xr@M@"));

  const escaped = xrefFile(new Map([["k", "50#% done"]]), "M", "note");
  check("a # or % in a value cannot break the def",
        escaped.includes("xr@M@k\\endcsname{50##\\% done}"), escaped);

  let threw = null;
  try { xrefFile(new Map([["k", "1"]]), "S;" , "note"); } catch (err) { threw = err; }
  check("a prefix that is not a name is refused", threw instanceof Error);

  const empty = xrefFile(new Map(), "S", "note");
  eq("no labels, no definitions", empty, "% note. Do not edit by hand.\n");
}

// ------------------------------------------------------------- the readers

console.log("\nthe real pair names its probes and namespaces");
if (SAMPLES) {
  const main = source("repo-as-root-disk");
  const supplement = source("supplement");

  eq("the main text reads the supplement's namespace",
     references(main.text), [{ probe: "supplement", prefix: "S" }]);
  eq("the supplement reads the main text's namespace",
     references(supplement.text), [{ probe: "main", prefix: "M" }]);
}

console.log("\na namespace belongs to the macro nearest before the probe");
{
  const refs = references(
    "\\@ifundefined{xr@A@#1}{}{} \\InputIfFileExists{xref-first.tex}{}{}\n" +
    "\\@ifundefined{xr@B@#1}{}{} \\InputIfFileExists{xref-second.tex}{}{}\n"
  );
  eq("each probe pairs with its own", refs,
     [{ probe: "first", prefix: "A" }, { probe: "second", prefix: "B" }]);
  eq("a document with no probes reads nothing",
     references("\\documentclass{article}\n\\begin{document}hi\\end{document}\n"), []);
  eq("a probe without a preceding namespace has none to claim",
     references("\\InputIfFileExists{xref-loose.tex}{}{}"),
     [{ probe: "loose", prefix: null }]);
}

// -------------------------------------------------------- what to write when

console.log("\ncompiling a document writes the xref files its readers name");
if (SAMPLES) {
  const sources = [source("repo-as-root-disk"), source("supplement")];

  eq("compiling the supplement serves the main text",
     targets(sources, "supplement"),
     [{ file: "xref-supplement.tex", prefix: "S", reader: "repo-as-root-disk" }]);
  eq("compiling the main text serves the supplement, under its alias",
     targets(sources, "repo-as-root-disk"),
     [{ file: "xref-main.tex", prefix: "M", reader: "supplement" }]);
  eq("a project with no probes writes nothing",
     targets([{ name: "notes", text: "\\documentclass{article}" }], "notes"), []);
}

console.log("\ncompiling a document reads the other one's numbers first");
if (SAMPLES) {
  const sources = [source("repo-as-root-disk"), source("supplement")];

  eq("the supplement is the main text's dependency",
     dependencies(sources, "repo-as-root-disk"),
     [{ job: "supplement", file: "xref-supplement.tex" }]);
  eq("the main text is the supplement's, resolved through the alias",
     dependencies(sources, "supplement"),
     [{ job: "repo-as-root-disk", file: "xref-main.tex" }]);
  eq("a probe with no document and no partner resolves to nothing",
     dependencies([{ name: "loose", text: "\\InputIfFileExists{xref-elsewhere.tex}{}{}" }], "loose"),
     []);
}

console.log("\nthe pair beside a starter main.tex");
if (SAMPLES) {
  // A new project begins with a starter main.tex; the pair uploaded beside it
  // left the supplement's "main" naming the starter, and every \Mref printed ??.
  const starter = { name: "main", text: "\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n" };
  const sources = [starter, source("repo-as-root-disk"), source("supplement")];
  eq("the supplement still waits for the main text, not the starter",
     dependencies(sources, "supplement"), [{ job: "repo-as-root-disk", file: "xref-main.tex" }]);
  eq("and the main text's compile writes the supplement's file",
     targets(sources, "repo-as-root-disk"), [{ file: "xref-main.tex", prefix: "M", reader: "supplement" }]);
  eq("the starter's compile writes nothing for it", targets(sources, "main"), []);
  eq("the other direction is as it was",
     dependencies(sources, "repo-as-root-disk"), [{ job: "supplement", file: "xref-supplement.tex" }]);
  // A starter that grew labels is still not the main text when its labels
  // are not the ones the supplement asks for.
  const grown = { name: "main", text: "\\documentclass{article}\n\\begin{document}\n\\section{A}\\label{sec:a}\n\\end{document}\n" };
  eq("a main.tex whose labels are not the ones asked for does not take the probe",
     dependencies([grown, source("repo-as-root-disk"), source("supplement")], "supplement"),
     [{ job: "repo-as-root-disk", file: "xref-main.tex" }]);
  // With no label to go by -- its labels live in the chapters it reads in --
  // the document the probe names is still the one.
  const chapters = { name: "main", text: "\\documentclass{book}\n\\begin{document}\n\\input{ch1}\n\\end{document}\n" };
  const other = { name: "other", text: "\\@ifundefined{xr@O@#1}{}{}\\InputIfFileExists{xref-reader.tex}{}{}" };
  const reader = { name: "reader", text: "\\newcommand{\\Mref}[1]{xr@M@#1}\\InputIfFileExists{xref-main.tex}{}{}\\Mref{ch:one}" };
  eq("with no label to go by, a main.tex that reads its labels in is the one",
     dependencies([chapters, other, reader], "reader"), [{ job: "main", file: "xref-main.tex" }]);
  const commented = { name: "main", text: "\\documentclass{article}\n% \\label{old}\n\\begin{document}x\\end{document}\n" };
  eq("a commented-out \\label is not one",
     dependencies([commented, source("repo-as-root-disk"), source("supplement")], "supplement"),
     [{ job: "repo-as-root-disk", file: "xref-main.tex" }]);
}

console.log("\nthe pair beside a main.tex of the user's own");
if (SAMPLES) {
  // A real document with labels of its own, none of which the supplement asks
  // for: the names said main.tex, and every \Mref printed ?? all the same.
  const theirs = { name: "main", text:
    "\\documentclass{article}\n\\begin{document}\n\\section{Intro}\\label{sec:intro}\n\\input{chapter}\n\\end{document}\n" };
  const sources = [theirs, source("repo-as-root-disk"), source("supplement")];
  eq("the supplement waits for the document that defines what it asks for",
     dependencies(sources, "supplement"), [{ job: "repo-as-root-disk", file: "xref-main.tex" }]);
  eq("which writes its file", targets(sources, "repo-as-root-disk"), [{ file: "xref-main.tex", prefix: "M", reader: "supplement" }]);
  eq("and main.tex writes it nothing", targets(sources, "main"), []);
  // The other way round: a main.tex that does define the labels asked for is
  // the main text, whoever else points back.
  const real = { name: "main", text: "\\documentclass{article}\n\\begin{document}\n\\section{L}\\label{sec:loop}\\label{sec:tier}\n\\end{document}\n" };
  const decoy = { name: "draft", text: "\\@ifundefined{xr@Q@#1}{}{}\\InputIfFileExists{xref-supplement.tex}{}{}\n\\label{sec:other}" };
  const readerSource = { name: "supplement", text: "\\newcommand{\\Mref}[1]{\\@ifundefined{xr@M@#1}{??}{\\@nameuse{xr@M@#1}}}\n" +
    "\\InputIfFileExists{xref-main.tex}{}{}\n\\begin{document}\\Mref{sec:loop} \\Mref{sec:tier}\\end{document}" };
  eq("a main.tex that defines the keys is the one",
     dependencies([real, decoy, readerSource], "supplement"), [{ job: "main", file: "xref-main.tex" }]);
  eq("keys a comment mentions are not asked for",
     dependencies([{ name: "main", text: "\\label{sec:x}" }, { name: "paper", text: "\\InputIfFileExists{xref-notes.tex}{}{}\\label{sec:y}" },
       { name: "notes", text: "% \\Mref{sec:x}\n\\newcommand{\\Mref}[1]{xr@M@#1}\\InputIfFileExists{xref-main.tex}{}{}\\Mref{sec:y}" }], "notes"),
     [{ job: "paper", file: "xref-main.tex" }]);
}

console.log("\na one-way reference is the named document's, whoever else points back");
{
  // notes reads appendix's numbers; draft reads notes'. appendix does not
  // point back, and still is what notes' probe names.
  const sources = [
    { name: "appendix", text: "\\documentclass{article}\\begin{document}\\section{X}\\label{sec:x}\\end{document}" },
    { name: "notes", text: "\\@ifundefined{xr@A@#1}{}{}\\InputIfFileExists{xref-appendix.tex}{}{}" },
    { name: "draft", text: "\\@ifundefined{xr@N@#1}{}{}\\InputIfFileExists{xref-notes.tex}{}{}" }
  ];
  eq("notes waits for appendix", dependencies(sources, "notes"), [{ job: "appendix", file: "xref-appendix.tex" }]);
  eq("appendix's compile writes notes' file", targets(sources, "appendix"),
     [{ file: "xref-appendix.tex", prefix: "A", reader: "notes" }]);
  eq("and notes' compile writes draft's", targets(sources, "notes"),
     [{ file: "xref-notes.tex", prefix: "N", reader: "draft" }]);
}

{
  // plan(): what GitHub's runner and BusyTeX compile first, with the
  // namespace each xref file defines -- the reader's own.
  if (SAMPLES) {
    const rrd = [source("repo-as-root-disk"), source("supplement")];
    eq("the main text compiles the supplement first, for xref-supplement.tex under S", plan(rrd, "repo-as-root-disk"),
       [{ job: "supplement", file: "xref-supplement.tex", prefix: "S" }]);
    eq("the supplement compiles the main text first, for xref-main.tex under M", plan(rrd, "supplement"),
       [{ job: "repo-as-root-disk", file: "xref-main.tex", prefix: "M" }]);
  }
  const sources = [
    { name: "appendix", text: "\\documentclass{article}\\begin{document}\\section{X}\\label{sec:x}\\end{document}" },
    { name: "notes", text: "\\@ifundefined{xr@A@#1}{}{}\\InputIfFileExists{xref-appendix.tex}{}{}" },
    { name: "draft", text: "\\@ifundefined{xr@N@#1}{}{}\\InputIfFileExists{xref-notes.tex}{}{}" }
  ];
  eq("one level deep: draft compiles notes, not appendix", plan(sources, "draft"),
     [{ job: "notes", file: "xref-notes.tex", prefix: "N" }]);
  eq("a document that points nowhere needs nothing first", plan(sources, "appendix"), []);
  eq("nor does one the project lacks", plan(sources, "missing"), []);
  eq("a probe with no namespace before it makes no file",
     plan([{ name: "a", text: "\\InputIfFileExists{xref-b.tex}{}{}" }, { name: "b", text: "\\label{x}" }], "a"), []);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
