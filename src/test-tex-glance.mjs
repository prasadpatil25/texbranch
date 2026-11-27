// Tests for the glance: src/tex/glance.js, a project's files read from its
// branch before the machine is up.
//
// The editor shows them while the boot runs, read-only, so what it shows
// has to be what the branch's project lane holds and nothing else: not the
// machine lane's manifest and chunk objects beside it, not a build output
// or a path no git tree can hold, and the main document the page itself
// would pick. The last GitHub build's PDF is shown only when it is of that
// main document. A branch that does not exist yet (a new project) has
// nothing to show and must not be taken for an empty one.
//
// Run with: node src/test-tex-glance.mjs

import { glance } from "./tex/glance.js";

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

const enc = (text) => new TextEncoder().encode(text);

/** A host with branches as {path: text}, counting its reads. */
function fakeHost(branches) {
  const objects = new Map();
  const trees = new Map();
  const refs = new Map();
  let n = 0;
  for (const [name, files] of Object.entries(branches)) {
    const tree = `t${++n}`;
    trees.set(tree, Object.entries(files).map(([path, text]) => {
      const id = `o${++n}`;
      objects.set(id, typeof text === "string" ? enc(text) : text);
      return { path, id, size: 0 };
    }));
    refs.set(name, { commit: `c-${name}`, tree });
  }
  const host = {
    reads: 0,
    async resolveRef(name) { return refs.get(name) || null; },
    async readTree(id) { return trees.get(id); },
    async readObject(id) { host.reads++; if (!objects.has(id)) throw new Error("no such object"); return objects.get(id); }
  };
  return host;
}

const DOC = "\\documentclass{article}\n\\begin{document}Hi.\\end{document}\n";

console.log("what a glance shows");
{
  const host = fakeHost({
    paper: {
      "manifest.json": "{}",
      "objects/ab/cdef": "chunk",
      "project/main.tex": DOC,
      "project/sections/intro.tex": "Intro.\n",
      "project/figure.png": new Uint8Array([137, 80, 78, 71]),
      "project/main.aux": "\\relax",
      "project/.git/config": "[core]"
    }
  });
  const seen = await glance(host, "paper");
  eq("the project lane's files, not the machine's, no build output, no .git", seen.files,
     ["figure.png", "main.tex", "sections/intro.tex"]);
  eq("main.tex is the main document, read without opening anything", [seen.main, host.reads], ["main.tex", 0]);
  eq("a file reads as its bytes", new TextDecoder().decode(await seen.read("sections/intro.tex")), "Intro.\n");
  await seen.read("sections/intro.tex");
  eq("and is read once", host.reads, 1);
  let refused = false;
  try { await seen.read("main.aux"); } catch { refused = true; }
  check("a path the glance does not show is refused", refused);
  eq("the branch's head is kept", seen.head, "c-paper");
  eq("no GitHub build: no PDF", await seen.pdf(), null);
}

console.log("the main document");
{
  const host = fakeHost({
    thesis: { "project/notes.tex": "Some notes.\n", "project/tesis.tex": DOC, "project/cap1.tex": "Chapter.\n" }
  });
  const seen = await glance(host, "thesis");
  eq("without main.tex, the root file that is a document", seen.main, "tesis.tex");
  const chosen = await glance(host, "thesis", { saved: "notes.tex" });
  eq("this browser's choice for the branch wins", chosen.main, "notes.tex");
}

console.log("branches with nothing to show");
{
  const host = fakeHost({ machineOnly: { "manifest.json": "{}" } });
  eq("a branch that does not exist (a new project)", await glance(host, "new-one"), null);
  eq("a machine with no project files on the branch yet", await glance(host, "machineOnly"), null);
}

console.log("the last GitHub build's PDF");
{
  const record = (main, commit) => JSON.stringify({ build: "b1", main, compiler: "pdflatex", commit });
  const host = fakeHost({
    paper: { "project/main.tex": DOC },
    "paper-pdf": { "build.json": record("main.tex", "c-paper"), "main.pdf": "%PDF-1.5 paper", "main.log": "log" },
    other: { "project/main.tex": DOC, "project/poster.tex": DOC },
    "other-pdf": { "build.json": record("poster.tex", "c-old"), "poster.pdf": "%PDF poster" },
    old: { "project/main.tex": DOC },
    "old-pdf": { "build.json": record("main.tex", "c-earlier"), "main.pdf": "%PDF-1.5 old" }
  });
  const shown = await (await glance(host, "paper")).pdf();
  eq("the build of this main document, of the branch's head", [new TextDecoder().decode(shown.pdf), shown.current],
     ["%PDF-1.5 paper", true]);
  eq("another document's build is not shown as this one's", await (await glance(host, "other")).pdf(), null);
  const earlier = await (await glance(host, "old")).pdf();
  eq("a build of an earlier commit is shown, and says so", [!!earlier, earlier.current], [true, false]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failed: " + failures.join("; ")); process.exit(1); }
