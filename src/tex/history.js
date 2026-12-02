// A document's history, read from the branch.
//
// Every project save is already a commit (src/tex/project.js), so the history
// Overleaf keeps in its own database is here in git -- what was missing is a
// way to look at it from the page. This is the reading side: which commits
// are versions of the document, what each one changed, and what changed
// inside a file, as lines. Restoring is not here and is not a git operation:
// the page writes an old version's bytes back into the workspace, and the
// next sync records that as a new commit. History is never rewritten -- the
// lease, the CAS and the other lane all assume a branch only moves forward.
//
// Costs, on every host (bisect.js already depends on both calls): the list is
// host.history, one request per page of commits. A version's changes are its
// commit and tree and its parent's commit and tree, four requests, each
// cached by commit id, so stepping through neighbours re-reads nothing. A
// file's diff is the two blobs, one request each.

import { PROJECT_PREFIX } from "./project.js";

// Read here by the history panel's restore; it lives with pull(), which reads
// the same way.
export { readBlobs } from "./project.js";

/**
 * Whether a commit is a version of the document: the project lane's commits
 * say "project: ..." (saves, the first import, restores). The machine lane's
 * commits carry the project files unchanged by construction (they list the
 * other lane's entries as they found them), so they are not versions.
 */
export function isProjectVersion(entry) {
  return /^project:/.test(String(entry && entry.message || ""));
}

/** A tree's entries under the project prefix, as project path -> blob id. */
export function projectIndex(entries, prefix = PROJECT_PREFIX) {
  const index = new Map();
  for (const entry of entries) {
    if (entry.path.startsWith(prefix)) index.set(entry.path.slice(prefix.length), entry.id);
  }
  return index;
}

/**
 * What changed between two project indexes, by path: added, modified (the
 * blob id differs) or removed. Sorted by path.
 *
 * @returns {Array<{path: string, change: "added"|"modified"|"removed", before: string|null, after: string|null}>}
 */
export function changesBetween(before, after) {
  const changes = [];
  for (const [path, id] of after) {
    if (!before.has(path)) changes.push({ path, change: "added", before: null, after: id });
    else if (before.get(path) !== id) changes.push({ path, change: "modified", before: before.get(path), after: id });
  }
  for (const [path, id] of before) {
    if (!after.has(path)) changes.push({ path, change: "removed", before: id, after: null });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * A commit's project index, read through a cache keyed by commit id. A
 * missing commit (null, the parent of a root) is the empty project.
 *
 * @param {import("../host/adapter.js").Host} host
 * @param {string|null} commit
 * @param {Map<string, {index: Map, parents: string[]}>} cache
 */
export async function versionAt(host, commit, cache) {
  if (!commit) return { index: new Map(), parents: [] };
  if (cache.has(commit)) return cache.get(commit);
  const meta = await host.readCommit(commit);
  const index = projectIndex(await host.readTree(meta.tree));
  const version = { index, parents: meta.parents || [] };
  cache.set(commit, version);
  return version;
}

/**
 * What one commit changed in the project, against its first parent.
 *
 * @returns {Promise<{index: Map, parentIndex: Map, parent: string|null, changes: Array}>}
 */
export async function versionChanges(host, commit, cache) {
  const version = await versionAt(host, commit, cache);
  const parent = version.parents[0] || null;
  const previous = await versionAt(host, parent, cache);
  return {
    index: version.index, parentIndex: previous.index, parent,
    changes: changesBetween(previous.index, version.index)
  };
}

/** Beyond this many differing lines a diff is not worth drawing line by line. */
export const MAX_DIFF_EDITS = 4000;

/**
 * A ceiling on the memory Myers may use. The edit ceiling alone does not bound
 * it: `trace` keeps one copy of the V array per edit depth, and that array is
 * proportional to the number of lines. At 12,000 lines and 4,000 edits it was
 * 733 MB before returning null. The effective ceiling is therefore the smaller
 * of MAX_DIFF_EDITS and what this budget affords for the file's length: a
 * 20,000-line file with one edit still diffs (about 400 edits fit), while the
 * same file rewritten line by line is refused after 64 MB rather than
 * hundreds.
 */
export const MAX_DIFF_BYTES = 64 * 1024 * 1024;

/**
 * A line diff, as the operations that turn `a` into `b`: lines kept, lines
 * removed from a, lines added from b, each with its line numbers. Myers'
 * O((N+M)D) algorithm, so a small edit to a long file is cheap; a diff with
 * more than MAX_DIFF_EDITS edits -- or one whose edit depth would cost more
 * than MAX_DIFF_BYTES -- returns null instead of a picture nobody can read
 * (and memory nobody should spend).
 *
 * @param {string} a
 * @param {string} b
 * @param {Object} [options]
 * @param {number} [options.maxEdits] the edit-depth ceiling (MAX_DIFF_EDITS)
 * @param {number} [options.maxBytes] the trace's memory ceiling (MAX_DIFF_BYTES)
 * @returns {Array<{op: "same"|"del"|"add", text: string, aLine: number|null, bLine: number|null}>|null}
 */
export function lineDiff(a, b, { maxEdits = MAX_DIFF_EDITS, maxBytes = MAX_DIFF_BYTES } = {}) {
  const A = splitLines(a);
  const B = splitLines(b);
  // Common head and tail first: most versions change a few lines in the middle.
  let head = 0;
  while (head < A.length && head < B.length && A[head] === B[head]) head++;
  let tail = 0;
  while (tail < A.length - head && tail < B.length - head &&
         A[A.length - 1 - tail] === B[B.length - 1 - tail]) tail++;
  const a2 = A.slice(head, A.length - tail);
  const b2 = B.slice(head, B.length - tail);
  // Each depth costs one Int32 copy of the 2*(n+m)+3 diagonal array. Bound
  // that before the first copy, not after the cap has already been passed.
  const max = a2.length + b2.length;
  const affordable = maxBytes > 0
    ? Math.floor(maxBytes / (8 * Math.max(1, max))) - 1
    : 0;
  const budget = Math.max(0, Math.min(maxEdits, affordable));
  // One V array is itself 8*max bytes; a budget that affords none of it must
  // refuse before myers() allocates the array.
  if (max > 0 && budget < 1) return null;
  const middle = myers(a2, b2, budget);
  if (!middle) return null;

  const ops = [];
  for (let i = 0; i < head; i++) ops.push({ op: "same", text: A[i], aLine: i + 1, bLine: i + 1 });
  let ai = head;
  let bi = head;
  for (const step of middle) {
    if (step === "same") { ops.push({ op: "same", text: A[ai], aLine: ai + 1, bLine: bi + 1 }); ai++; bi++; }
    else if (step === "del") { ops.push({ op: "del", text: A[ai], aLine: ai + 1, bLine: null }); ai++; }
    else { ops.push({ op: "add", text: B[bi], aLine: null, bLine: bi + 1 }); bi++; }
  }
  for (let i = 0; i < tail; i++) {
    ops.push({ op: "same", text: A[ai + i], aLine: ai + i + 1, bLine: bi + i + 1 });
  }
  return ops;
}

/** Lines, without the final empty one a trailing newline makes. */
function splitLines(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Myers' shortest edit script between two arrays of lines, as "same" |
 * "del" | "add" steps, or null past `maxEdits` (the three-way merge in
 * src/tex/merge.js diffs lines that keep their endings, which lineDiff()
 * drops).
 */
export function editScript(a, b, maxEdits = MAX_DIFF_EDITS) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const middle = myers(a.slice(head, a.length - tail), b.slice(head, b.length - tail), maxEdits);
  if (!middle) return null;
  return [...Array(head).fill("same"), ...middle, ...Array(tail).fill("same")];
}

/** Myers' shortest edit script, as "same" | "del" | "add" steps. */
function myers(a, b, maxEdits) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (!max) return [];
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    if (d > maxEdits) return null;
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, offset, d, k);
    }
  }
  return null;
}

function backtrack(trace, a, b, offset, d, k) {
  const steps = [];
  let x = a.length;
  let y = b.length;
  for (let depth = d; depth > 0; depth--) {
    const v = trace[depth];
    const kk = x - y;
    const down = kk === -depth || (kk !== depth && v[offset + kk - 1] < v[offset + kk + 1]);
    const prevK = down ? kk + 1 : kk - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { steps.push("same"); x--; y--; }
    steps.push(down ? "add" : "del");
    if (down) y--; else x--;
  }
  while (x > 0 && y > 0) { steps.push("same"); x--; y--; }
  return steps.reverse();
}

/**
 * Diff operations grouped into hunks: each run of changes with `context`
 * unchanged lines either side, runs closer than twice that merged, the way
 * a unified diff reads.
 *
 * @returns {Array<Array<{op: string, text: string, aLine: number|null, bLine: number|null}>>}
 */
export function hunks(ops, context = 3) {
  const changed = [];
  ops.forEach((op, i) => { if (op.op !== "same") changed.push(i); });
  if (!changed.length) return [];
  const groups = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length, changed[0] + context + 1);
  for (const i of changed.slice(1)) {
    if (i - context <= end) end = Math.min(ops.length, i + context + 1);
    else {
      groups.push(ops.slice(start, end));
      start = Math.max(0, i - context);
      end = Math.min(ops.length, i + context + 1);
    }
  }
  groups.push(ops.slice(start, end));
  return groups;
}

/** Added and removed line counts, for a file list's "+12 −3". */
export function diffStat(ops) {
  let added = 0;
  let removed = 0;
  for (const op of ops || []) {
    if (op.op === "add") added++;
    else if (op.op === "del") removed++;
  }
  return { added, removed };
}
