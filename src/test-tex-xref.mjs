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

import { readFileSync } from "node:fs";
import { labelsFromAux, xrefFile, references, targets, dependencies } from "./tex/xref.js";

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
{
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
{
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
{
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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
