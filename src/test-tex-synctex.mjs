// Tests for reading synctex.
//
// The fixture is a .synctex.gz pdflatex actually wrote for the same document
// as testdata/tex/warn.log, so the format here is the one MiKTeX produces:
// the anchor's second field is the source line (checked against the document,
// whose section sits on line 3 and its paragraph on line 4), and the numbers
// are scaled points whose origin is the page's top left, with y increasing
// downward -- the DVI orientation, which is why the paragraph's y is larger.
//
// Run with: node src/test-tex-synctex.mjs

import { readFileSync } from "node:fs";
import { gunzip, parse, parseBytes, toPdfPoint, fromPdfPoint, toPoints, tagForFile, SP_PER_POINT } from "./tex/synctex.js";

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

const gzBytes = readFileSync(new URL("./testdata/tex/warn.synctex.gz", import.meta.url));
const doc = await parseBytes(new Uint8Array(gzBytes));

console.log("\ngunzip is the real thing");
{
  const raw = await gunzip(new Uint8Array(gzBytes));
  check("gunzip produces text", new TextDecoder().decode(raw).startsWith("SyncTeX"));
}

console.log("\nthe file table");
{
  eq("one input is the document itself", /warn\.tex$/.test(doc.files["1"]), true);
  eq("the class is listed too", /article\.cls$/.test(doc.files["2"]), true);
}

console.log("\nanchors are where the source lines landed");
{
  const section = doc.anchors.find((a) => a.page === 1 && a.line === 3);
  check("the section heading has an anchor on line 3", !!section);
  const paragraph = doc.anchors.find((a) => a.page === 1 && a.line === 4);
  check("the paragraph has an anchor on line 4", !!paragraph);
  // x and y are sp: 8799518/65536 is about 134pt, a plausible left margin,
  // and y counts down from the top, where a first heading's baseline sits
  // (about an inch plus a line).
  const points = toPoints(section);
  check("x is a plausible left margin (about 134pt)",
        points.x > 120 && points.x < 150, `got ${points.x}`);
  check("y is measured from the top (about 135pt)",
        points.y > 100 && points.y < 160, `got ${points.y}`);
  // The orientation, pinned by the document's own layout: the paragraph is
  // typeset below its heading, so it must sit at the larger y. A parser or
  // conversion that mirrors y fails here.
  check("y grows downward: the paragraph sits below its heading",
        paragraph.y > section.y);
}

console.log("\nmarks are denser than anchors");
{
  check("glyphs recorded", doc.marks.some((m) => m.kind === "g"));
  check("anchors also count as marks", doc.marks.some((m) => m.kind === "anchor"));
  check("every mark names a page and line",
        doc.marks.every((m) => m.page >= 1 && m.line >= 1));
}

console.log("\neditor to PDF");
{
  const at3 = toPdfPoint(doc, 3);
  eq("line 3 finds its own anchor", { page: at3.page, line: at3.line }, { page: 1, line: 3 });
  const at4 = toPdfPoint(doc, 4);
  eq("line 4 finds its own anchor", { page: at4.page, line: at4.line }, { page: 1, line: 4 });
  const at5 = toPdfPoint(doc, 5);
  eq("a blank line falls back to the line above", at5.line, 4);
  eq("material before the first typeset line has nowhere to go", toPdfPoint(doc, 1), null);
}

console.log("\nPDF to editor");
{
  // The exact glyph position recorded for "Intro" on line 3.
  const exact = fromPdfPoint(doc, 1, 8799518, 8865054);
  eq("a recorded glyph point lands on its line", exact.line, 3);
  // Far to the right on the same height: still the same line, because text
  // runs along a line and width matters less than height.
  const farRight = fromPdfPoint(doc, 1, 40000000, 8865054);
  eq("width cannot pull a click off its line", farRight.line, 3);
  eq("an empty page has nothing to jump to", fromPdfPoint(doc, 2, 0, 0), null);
}

console.log("\nmarks name the file they came from");
{
  check("every fixture mark belongs to the document", doc.marks.every((m) => m.tag === 1));
  eq("tagForFile matches the document by name", tagForFile(doc, "warn.tex"), 1);
  eq("a leading ./ is not the difference", tagForFile(doc, "./warn.tex"), 1);
  eq("a name no input carries has no tag", tagForFile(doc, "main.tex"), null);
}

console.log("\na chapter's records point at the chapter");
{
  const chapter = parse(
    "SyncTeX Version:1\n" +
    "Input:1:./main.tex\n" +
    "Input:2:./chapters/intro.tex\n" +
    "Content:\n" +
    "{1\n" +
    "[1,2:0,0:0,0,0\n" +
    "(1,2:100,100:0,0,0\n" +
    "g1,2:100,100\n" +
    ")\n" +
    "]\n" +
    "}1\n" +
    "{2\n" +
    "[2,7:0,0:0,0,0\n" +
    "(3,7:500,500:0,0,0\n" +
    "g2,7:500,500\n" +
    ")\n" +
    "]\n" +
    "}2\n"
  );
  const mark = fromPdfPoint(chapter, 3, 500, 500);
  eq("a click on page three stays on page three", mark.page, 3);
  eq("and names the file that was typeset", mark.tag, 2);
  eq("with the chapter's own line number", mark.line, 7);
  const anchor = chapter.anchors.find((a) => a.page === 3);
  eq("an anchor inherits the tag of the box it sits in", anchor.tag, 2);
  eq("editor to PDF stays inside the open file", toPdfPoint(chapter, 7, 1).line, 2);
  eq("and the unfiltered lookup still prefers the nearest", toPdfPoint(chapter, 7).line, 7);
  eq("the tag names the chapter file", tagForFile(chapter, "chapters/intro.tex"), 2);
}

console.log("\nunits and tolerances");
{
  eq("one synctex unit is one scaled point", SP_PER_POINT, 65536);
  const synthetic = parse(
    "SyncTeX v1\n" +
    "Input:1:./main.tex\n" +
    "Content:\n" +
    "(1,2:-65536,131072:0,0,0\n" +
    "g1,2:65536,196608\n"
  );
  eq("the TeX Live header spelling parses", synthetic.anchors.length, 1);
  eq("negative x survives", synthetic.anchors[0].x, -65536);
  eq("toPoints divides by 2^16", toPoints(synthetic.anchors[0]), { x: -1, y: 2 });
  const back = fromPdfPoint(synthetic, 1, 65536, 196608);
  eq("a synthetic glyph is findable", back.line, 2);
  eq("and its kind is kept", back.kind, "g");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
