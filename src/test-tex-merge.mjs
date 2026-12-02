// The three-way merge (src/tex/merge.js): two people editing one project at
// once. A project save held back every file another writer had changed
// since the session read it, so two people working on different paragraphs
// of one chapter were asked which whole copy to keep on every save. This
// checks what merges -- changes to different lines, the same change twice,
// adjacent edits -- and what is still asked about, and that no byte either
// side left alone changes (line endings, a missing final newline).

import { merge3, lines, mergeableText, replacement } from "./tex/merge.js";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want),
  `got ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`);

const doc = (...l) => l.map((x) => `${x}\n`).join("");
const base = doc("\\section{Intro}", "First paragraph.", "", "\\section{Method}", "Second paragraph.", "", "\\section{End}", "Third.");

console.log("what merges");
{
  const ours = base.replace("First paragraph.", "First paragraph, edited here.");
  const theirs = base.replace("Third.", "Third, edited there.");
  const m = merge3(base, ours, theirs);
  check("changes to different lines are both kept", m.clean &&
    m.text === base.replace("First paragraph.", "First paragraph, edited here.").replace("Third.", "Third, edited there."), m.text);
  eq("one side unchanged: the other's copy", merge3(base, base, theirs).text, theirs);
  eq("both unchanged from each other: that copy", merge3(base, ours, ours).text, ours);
  const same = base.replace("Second paragraph.", "Second, rewritten.");
  check("the same change on both sides is kept once", merge3(base, same, same.replace("Third.", "Third!")).text === same.replace("Third.", "Third!"));
  const both = base.replace("Second paragraph.", "Second, rewritten.");
  const m2 = merge3(base, both.replace("First paragraph.", "First!"), both);
  check("a change made on both sides beside another made on one", m2.clean && m2.text === both.replace("First paragraph.", "First!"), m2.text);
  const adjacentOurs = base.replace("\\section{Method}\n", "\\section{Methods}\n");
  const adjacentTheirs = base.replace("Second paragraph.\n", "Second paragraph, longer.\n");
  const m3 = merge3(base, adjacentOurs, adjacentTheirs);
  check("adjacent lines changed on each side merge", m3.clean &&
    m3.text === base.replace("\\section{Method}\n", "\\section{Methods}\n").replace("Second paragraph.\n", "Second paragraph, longer.\n"), m3.text);
  const inserted = base.replace("\\section{End}\n", "\\section{Results}\nNew.\n\n\\section{End}\n");
  const m4 = merge3(base, inserted, base.replace("\\section{Intro}", "\\section{Introduction}"));
  check("an insertion on one side, an edit elsewhere on the other", m4.clean &&
    m4.text === inserted.replace("\\section{Intro}", "\\section{Introduction}"));
  const deleted = base.replace("\\section{Method}\nSecond paragraph.\n\n", "");
  const m5 = merge3(base, deleted, base.replace("Third.", "Third, edited."));
  check("a deletion on one side, an edit elsewhere on the other", m5.clean && m5.text === deleted.replace("Third.", "Third, edited."));
}

console.log("\nwhat is still asked about");
{
  const m = merge3(base, base.replace("Second paragraph.", "Second, mine."), base.replace("Second paragraph.", "Second, theirs."));
  check("the same line changed differently is a conflict", !m.clean && m.text === null);
  eq("the conflict names its place in the base", m.conflicts, [{ baseLine: 5, lines: 1 }]);
  const m2 = merge3(base, base.replace("\\section{End}\n", "Mine.\n\\section{End}\n"), base.replace("\\section{End}\n", "Theirs.\n\\section{End}\n"));
  check("two different insertions at one place are a conflict", !m2.clean);
  const m3 = merge3(base, base.replace("Second paragraph.\n", ""), base.replace("Second paragraph.", "Second, edited."));
  check("a line deleted on one side and edited on the other is a conflict", !m3.clean);
  const m4 = merge3(base, base.replace("First paragraph.", "One.").replace("Third.", "Three."),
    base.replace("First paragraph.", "Uno."));
  check("one conflict anywhere fails the file, not just that region", !m4.clean && m4.conflicts.length === 1);
}

console.log("\nbytes neither side touched");
{
  const crlf = "a\r\nb\r\nc\r\nd";
  const m = merge3(crlf, "a\r\nB\r\nc\r\nd", "a\r\nb\r\nc\r\nD");
  eq("CRLF endings and a missing final newline survive", m.text, "a\r\nB\r\nc\r\nD");
  eq("lines keep their endings", lines("x\r\ny\nz"), ["x\r\n", "y\n", "z"]);
  eq("an empty file", merge3("", "a\n", "").text, "a\n");
  const m2 = merge3("a\nb\n", "a\nb\nc\n", "z\na\nb\n");
  eq("an addition at each end", m2.text, "z\na\nb\nc\n");
}

console.log("\nwhat is text");
{
  check("UTF-8 text is mergeable", mergeableText(new TextEncoder().encode("Sünkel, 论文\n")) === "Sünkel, 论文\n");
  check("bytes with a NUL are not", mergeableText(new Uint8Array([0x25, 0x50, 0x00, 0x46])) === null);
  check("invalid UTF-8 is not", mergeableText(new Uint8Array([0xff, 0xfe, 0x41])) === null);
}

console.log("\nan open editor's one change");
{
  eq("the common head and tail kept", replacement("hello world", "hello brave world"), { from: 6, to: 6, insert: "brave " });
  eq("a deletion", replacement("abcdef", "abef"), { from: 2, to: 4, insert: "" });
  eq("nothing changed", replacement("same", "same"), { from: 4, to: 4, insert: "" });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
