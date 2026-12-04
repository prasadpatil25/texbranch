// Tests for the PDF viewer's arithmetic (src/tex/viewer.js).
//
// The viewer used to be one canvas at a fixed scale that went back to page 1
// on every compile. What replaced it is a column of pages drawn near the
// viewport, zoomed and fitted, searched, and put back where the reader was
// after a recompile -- and each of those is a calculation that can be wrong
// without a browser to show it. The cases here are the ones a reader meets:
// a fitted scale between steps, a recompile that loses pages, a phrase split
// across text items, a word kerned into two.
//
// Run with: node src/test-tex-viewer.mjs

import {
  ZOOM_STEPS, PAGE_GAP, COLUMN_PADDING, clampZoom, stepZoom, fitWidth, layout,
  pageAtY, currentPage, anchorAt, scrollFor, pagesNear, searchPages
} from "./tex/viewer.js";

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

const LETTER = { width: 612, height: 792 };

// --------------------------------------------------------------- zoom

console.log("\nzoom steps and fitting");
{
  eq("in from a step goes to the next step", stepZoom(1, 1), 1.1);
  eq("out from a step goes to the one below", stepZoom(1, -1), 0.9);
  // Fit-width lands between steps; the next step is relative to where it is.
  eq("in from a fitted 1.38 is 1.5", stepZoom(1.38, 1), 1.5);
  eq("out from a fitted 1.38 is 1.25", stepZoom(1.38, -1), 1.25);
  eq("the top step is a ceiling", stepZoom(ZOOM_STEPS[ZOOM_STEPS.length - 1], 1), 4);
  eq("the bottom step is a floor", stepZoom(ZOOM_STEPS[0], -1), 0.5);
  eq("clamping keeps a scale in range", [clampZoom(0.1), clampZoom(9)], [0.5, 4]);

  const fit = fitWidth([612, 612], 800);
  eq("fit-width fills the pane less padding and a scrollbar",
     fit, (800 - 2 * COLUMN_PADDING - 16) / 612);
  eq("the widest page decides", fitWidth([612, 792], 800), (800 - 2 * COLUMN_PADDING - 16) / 792);
  eq("a sliver of a pane still fits at the minimum", fitWidth([612], 10), 0.5);
}

// --------------------------------------------------------------- layout

console.log("\nwhere pages sit in the column");
{
  const g = layout([LETTER, LETTER, { width: 792, height: 612 }], 1);
  eq("tops step by height and gap", g.tops, [COLUMN_PADDING, COLUMN_PADDING + 792 + PAGE_GAP, COLUMN_PADDING + 2 * (792 + PAGE_GAP)]);
  eq("a landscape page keeps its own size", [g.widths[2], g.heights[2]], [792, 612]);
  eq("the column ends with padding, not a gap", g.total, COLUMN_PADDING + 792 * 2 + 612 + 2 * PAGE_GAP + COLUMN_PADDING);
  eq("an empty document has no column", layout([], 1).total, 0);
  eq("sizes are whole pixels at any scale", layout([LETTER], 1.33).heights, [Math.round(792 * 1.33)]);

  eq("the page under a point", pageAtY(g.tops[1] + 5, g), 1);
  eq("the gap after a page belongs to it", pageAtY(COLUMN_PADDING + 792 + 3, g), 0);
  eq("above the first page is the first page", pageAtY(0, g), 0);
  eq("far below is the last page", pageAtY(1e6, g), 2);
  eq("the current page is the one under the middle", currentPage(700, 400, g), 1);
}

// --------------------------------------------------------------- keeping place

console.log("\nstaying where the reader was across a recompile");
{
  const before = layout([LETTER, LETTER, LETTER, LETTER], 1.5);
  const scrollTop = before.tops[2] + before.heights[2] * 0.25;
  const anchor = anchorAt(scrollTop, before);
  eq("the anchor is a page and a fraction", [anchor.page, Number(anchor.fraction.toFixed(4))], [2, 0.25]);

  // Same document, new zoom: the same quarter of page 3.
  const zoomed = layout([LETTER, LETTER, LETTER, LETTER], 1);
  eq("a zoom keeps the reader on the same part of the same page",
     scrollFor(anchor, zoomed), Math.round(zoomed.tops[2] + zoomed.heights[2] * 0.25));

  // A recompile that grew page 1: the reader stays on page 3, not on the pixel.
  const grown = layout([{ width: 612, height: 1200 }, LETTER, LETTER, LETTER], 1.5);
  eq("a recompile that changes earlier pages keeps the page",
     pageAtY(scrollFor(anchor, grown), grown), 2);

  // A recompile that lost pages: the top of the last page there is.
  const shrunk = layout([LETTER, LETTER], 1.5);
  eq("a recompile that lost the page lands at the top of the last one",
     scrollFor(anchor, shrunk), shrunk.tops[1]);
  eq("no pages, no scroll", scrollFor(anchor, layout([], 1)), 0);
}

// --------------------------------------------------------------- lazy drawing

console.log("\nwhich pages are worth drawing");
{
  const g = layout(Array.from({ length: 50 }, () => LETTER), 1);
  const top = g.tops[20];
  const near = pagesNear(top, 600, g, 1);
  check("the pages in view are drawn", near.includes(20) && near.includes(21));
  // 600 px of margin reaches the end of page 19 above and the start of page
  // 21 below (pages are 804 px apart at scale 1); page 22 is beyond it.
  check("and a viewport's worth either side", near.includes(19) && !near.includes(22), JSON.stringify(near));
  check("but not the far ones", !near.includes(0) && !near.includes(49) && near.length < 8, JSON.stringify(near));
  eq("at the top, from the first page", pagesNear(0, 600, g, 1)[0], 0);
  eq("an empty document draws nothing", pagesNear(0, 600, layout([], 1)), []);
}

// --------------------------------------------------------------- search

console.log("\nsearching the PDF's text");
{
  const pages = [
    [{ str: "The repository is the" }, { str: "root disk", hasEOL: true }, { str: "of a machine." }],
    [{ str: "Hel" }, { str: "lo, " }, { str: "ROOT  DISK" }]
  ];
  const hits = searchPages(pages, "root disk");
  eq("matches on every page, case-blind, whitespace collapsed", hits.map((h) => h.page), [0, 1]);
  eq("a match inside one item is one span", hits[0].spans, [{ item: 1, from: 0, to: 9 }]);

  const across = searchPages(pages, "disk of a");
  eq("a phrase across a line end matches through the inserted space",
     across.map((h) => h.spans), [[{ item: 1, from: 5, to: 9 }, { item: 2, from: 0, to: 4 }]]);
  eq("the line-end space itself is in no span", across[0].spans.every((s) => s.to > s.from), true);

  eq("a word kerned into two items is still found",
     searchPages(pages, "hello").map((h) => h.spans), [[{ item: 0, from: 0, to: 3 }, { item: 1, from: 0, to: 2 }]]);
  eq("an empty query finds nothing", searchPages(pages, "   "), []);
  eq("a missing word finds nothing", searchPages(pages, "zebra"), []);
  eq("repeats on a page are each a match", searchPages([[{ str: "aa aa aa" }]], "aa").length, 3);
  eq("items with no string do not break the page", searchPages([[{}, { str: "x" }]], "x").length, 1);
}

// pdf.js opened without its data folders dropped every JBIG2 image, and the
// Type 3 glyphs drawn with them: the LaTeX brochure's font sheet
// (sample-crop.pdf) showed as two empty boxes, in the file view and in the
// compiled PDF, while poppler drew it whole. Every PDF the page opens gets
// the folders, and each holds what pdf.js asks it for.
console.log("pdf.js gets its decoders, fonts, CMaps and colour profiles");
{
  const { readFileSync, existsSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const here = (path) => fileURLToPath(new URL(path, import.meta.url));
  const tex = readFileSync(here("../app/tex.js"), "utf8");
  const opens = [...tex.matchAll(/pdfjs\.getDocument\((.*)\)\.promise/g)].map((m) => m[1]);
  check("every PDF the page opens is handed PDF_OPTIONS", opens.length >= 2 && opens.every((args) => args.includes("...PDF_OPTIONS")),
        JSON.stringify(opens));
  const folders = Object.fromEntries([...tex.matchAll(/(\w+): pdfData\("(\w+)"\)/g)].map((m) => [m[1], m[2]]));
  eq("the four options, each a folder pdf.js ships",
     folders, { wasmUrl: "wasm", standardFontDataUrl: "standard_fonts", cMapUrl: "cmaps", iccUrl: "iccs" });
  // The files pdf.js fetches by these names (its own worker's spelling).
  const wanted = ["wasm/jbig2.wasm", "wasm/openjpeg.wasm", "wasm/qcms_bg.wasm", "standard_fonts/FoxitSerif.pfb",
                  "cmaps/UniJIS-UTF16-H.bcmap", "iccs/CGATS001Compat-v2-micro.icc"];
  const missing = wanted.filter((f) => !existsSync(here("../vendor/pdfjs/" + f)));
  eq("and the vendored pdf.js has them", missing, []);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
