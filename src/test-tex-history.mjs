// Tests for reading a document's history off its branch (src/tex/history.js).
//
// The history view lists the project lane's commits, says what each changed
// against its parent, and draws a file's change as a line diff. The diff is
// the part most likely to be quietly wrong -- a Myers backtrack off by one
// draws a plausible picture of the wrong change -- so it is checked against
// a brute-force LCS on random inputs: every script must rebuild both texts
// exactly and be as short as the LCS says is possible. The version reads go
// through a fake host that counts requests, because the cost (four per
// version, cached) is part of the contract.
//
// Run with: node src/test-tex-history.mjs

import {
  isProjectVersion, projectIndex, changesBetween, versionAt, versionChanges,
  lineDiff, hunks, diffStat, MAX_DIFF_EDITS, readBlobs
} from "./tex/history.js";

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

// --------------------------------------------------------------- versions

console.log("\nwhich commits are versions of the document");
{
  check("a project save is", isProjectVersion({ message: "project: 2 files changed" }));
  check("the first import is", isProjectVersion({ message: "project: initial import from the machine" }));
  check("a restore is", isProjectVersion({ message: "project: restore main.tex from 1a2b3c4d" }));
  check("an autosave is not", !isProjectVersion({ message: "autosave" }));
  check("nor a sync, nor nothing", !isProjectVersion({ message: "sync 4" }) && !isProjectVersion({}));
}

console.log("\nwhat a version changed");
{
  const tree = [
    { path: "manifest.json", id: "m" }, { path: "objects/ab/cd", id: "o" },
    { path: "project/main.tex", id: "a1" }, { path: "project/refs.bib", id: "b1" }
  ];
  eq("the project index drops the machine's entries and the prefix",
     [...projectIndex(tree)], [["main.tex", "a1"], ["refs.bib", "b1"]]);

  const before = new Map([["main.tex", "a1"], ["old.tex", "o1"], ["same.tex", "s1"]]);
  const after = new Map([["main.tex", "a2"], ["new.tex", "n1"], ["same.tex", "s1"]]);
  eq("added, modified, removed, sorted by path; unchanged left out", changesBetween(before, after), [
    { path: "main.tex", change: "modified", before: "a1", after: "a2" },
    { path: "new.tex", change: "added", before: null, after: "n1" },
    { path: "old.tex", change: "removed", before: "o1", after: null }
  ]);
}

console.log("\nreading versions costs four requests, once");
{
  // c1 (root) <- c2 <- c3: c2 edits main.tex, c3 adds a chapter.
  const commits = {
    c1: { tree: "t1", parents: [] }, c2: { tree: "t2", parents: ["c1"] }, c3: { tree: "t3", parents: ["c2"] }
  };
  const trees = {
    t1: [{ path: "manifest.json", id: "m" }, { path: "project/main.tex", id: "v1" }],
    t2: [{ path: "manifest.json", id: "m" }, { path: "project/main.tex", id: "v2" }],
    t3: [{ path: "manifest.json", id: "m" }, { path: "project/main.tex", id: "v2" }, { path: "project/ch1.tex", id: "x" }]
  };
  const host = {
    requestCount: 0,
    async readCommit(id) { this.requestCount++; return { commit: id, ...commits[id] }; },
    async readTree(id) { this.requestCount++; return trees[id]; }
  };
  const cache = new Map();
  const v3 = await versionChanges(host, "c3", cache);
  eq("a version's changes against its parent", v3.changes.map((c) => [c.path, c.change]), [["ch1.tex", "added"]]);
  eq("four requests: commit and tree, parent's commit and tree", host.requestCount, 4);
  const v2 = await versionChanges(host, "c2", cache);
  eq("the neighbour shares the parent read", host.requestCount, 6);
  eq("and sees its own change", v2.changes.map((c) => [c.path, c.change]), [["main.tex", "modified"]]);
  const v1 = await versionChanges(host, "c1", cache);
  eq("a root's parent is the empty project, at no cost", host.requestCount, 6);
  eq("so everything in it is added", v1.changes.map((c) => c.change), ["added"]);
  check("a missing commit is empty without a request",
        (await versionAt(host, null, cache)).index.size === 0 && host.requestCount === 6);
}

// --------------------------------------------------------------- line diff

/** Rebuild both sides from a script: the check that a diff is a diff. */
function sides(ops) {
  const a = ops.filter((o) => o.op !== "add").map((o) => o.text);
  const b = ops.filter((o) => o.op !== "del").map((o) => o.text);
  return [a, b];
}
function lcs(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp[0][0];
}

console.log("\na line diff is exact and minimal");
{
  const ops = lineDiff("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
  eq("a changed line and an added one", ops.map((o) => `${o.op}:${o.text}`),
     ["same:a", "del:b", "add:B", "same:c", "same:d", "add:e"]);
  eq("line numbers on both sides", ops.map((o) => [o.aLine, o.bLine]),
     [[1, 1], [2, null], [null, 2], [3, 3], [4, 4], [null, 5]]);
  eq("identical texts are all kept", lineDiff("x\ny", "x\ny").every((o) => o.op === "same"), true);
  eq("from nothing, everything is added", lineDiff("", "p\nq").map((o) => o.op), ["add", "add"]);
  eq("to nothing, everything is removed", lineDiff("p\nq\n", "").map((o) => o.op), ["del", "del"]);
  eq("a trailing newline is not a line", lineDiff("p\n", "p").map((o) => o.op), ["same"]);
  eq("CRLF and LF lines compare equal", lineDiff("p\r\nq\r\n", "p\nq\n").every((o) => o.op === "same"), true);

  // Random texts over a small alphabet, so lines repeat and the diff has
  // choices to make -- the cases a wrong backtrack gets wrong.
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const text = () => Array.from({ length: rand(14) }, () => "abcde"[rand(5)]).join("\n");
  let exact = 0;
  let minimal = 0;
  const trials = 400;
  for (let t = 0; t < trials; t++) {
    const a = text();
    const b = text();
    const ops = lineDiff(a, b);
    const [ra, rb] = sides(ops);
    const A = a ? a.split("\n") : [];
    const B = b ? b.split("\n") : [];
    if (JSON.stringify(ra) === JSON.stringify(A) && JSON.stringify(rb) === JSON.stringify(B)) exact++;
    const edits = ops.filter((o) => o.op !== "same").length;
    if (edits === A.length + B.length - 2 * lcs(A, B)) minimal++;
  }
  eq(`every one of ${trials} random scripts rebuilds both texts`, exact, trials);
  eq("and is as short as the LCS allows", minimal, trials);

  const big = Array.from({ length: MAX_DIFF_EDITS + 10 }, (_, i) => `line ${i}`).join("\n");
  eq("a diff past the edit ceiling is refused, not drawn", lineDiff(big, ""), null);
  const long = Array.from({ length: 20000 }, (_, i) => `l${i}`);
  const edited = [...long];
  edited[10000] = "changed";
  const started = Date.now();
  const small = lineDiff(long.join("\n"), edited.join("\n"));
  check("a one-line edit to a 20,000-line file is quick", Date.now() - started < 500 && diffStat(small).added === 1,
        `${Date.now() - started} ms`);

  // MAX_DIFF_EDITS alone did not bound memory: trace keeps one copy of a
  // V array proportional to the line count per edit depth. A small byte
  // budget must refuse a full rewrite instead of allocating it.
  eq("an edit depth the memory budget cannot afford is refused",
     lineDiff(big, "", { maxBytes: 1024 * 1024 }), null);
  const within = lineDiff(long.join("\n"), edited.join("\n"), { maxBytes: 1024 * 1024 });
  check("a small edit to the same long file still fits the budget",
        !!within && diffStat(within).added === 1);
}

console.log("\nhunks and stats");
{
  const a = Array.from({ length: 30 }, (_, i) => `l${i}`);
  const b = [...a];
  b[2] = "x";
  b[25] = "y";
  const ops = lineDiff(a.join("\n"), b.join("\n"));
  const groups = hunks(ops, 3);
  eq("two distant changes are two hunks", groups.length, 2);
  // The first change is on line 3: only two lines of context exist above it.
  eq("each with up to three lines of context either side", groups.map((g) => g.length), [7, 8]);
  b[8] = "z";
  eq("changes within twice the context merge", hunks(lineDiff(a.join("\n"), b.join("\n")), 3).length, 2);
  eq("no changes, no hunks", hunks(lineDiff("p", "p")), []);
  eq("the stat counts both kinds", diffStat(ops), { added: 2, removed: 2 });
}

console.log("\nreading a restore's blobs in parallel");
{
  // A host whose reads each take a turn of the event loop, counting how many
  // are in flight at once.
  let inFlight = 0, peak = 0;
  const reads = [];
  const read = async (id) => {
    reads.push(id);
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    return new TextEncoder().encode(`bytes of ${id}`);
  };
  const ids = Array.from({ length: 20 }, (_, i) => `id${i}`);
  const cache = new Map([["id3", new TextEncoder().encode("cached")]]);
  const got = await readBlobs([...ids, "id0"], read, { cache });
  eq("eight reads in flight at most, and eight reached", peak, 8);
  eq("every id not cached is read once, a repeat included", reads.length, 19);
  check("a cached id is not read again", !reads.includes("id3"));
  eq("and comes from the cache", new TextDecoder().decode(got.get("id3")), "cached");
  eq("every id has its bytes", new TextDecoder().decode(got.get("id19")), "bytes of id19");
  check("the reads land in the cache", cache.size === 20 && cache.has("id19"));

  const second = [];
  await readBlobs(ids, async (id) => { second.push(id); return new Uint8Array(0); }, { cache });
  eq("a second restore of the same version reads nothing", second, []);

  let error = null;
  try {
    await readBlobs(["a", "b"], async (id) => { if (id === "b") throw new Error("404 b"); return new Uint8Array(0); });
  } catch (err) { error = err; }
  eq("a failed read rejects", error && error.message, "404 b");
  eq("and an empty list reads nothing", (await readBlobs([], read)).size, 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
