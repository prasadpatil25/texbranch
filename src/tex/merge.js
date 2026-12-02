// A three-way merge of text files, line by line, for two people editing one
// project at once.
//
// A project save sends whole files, so when another tab, device or person
// had changed a file since this session read it, the save held the file
// back and asked which copy to keep (project.js commit()'s `check`): two
// people editing different paragraphs of one chapter met that question on
// every save. Git's answer is a three-way merge against the version both
// started from, and that is this: each side's changes are found against the
// base (Myers' diff, src/tex/history.js editScript()), changes to different
// lines are both kept, the same change made on both sides is kept once, and
// only lines both sides changed differently are a conflict. A conflict is
// not written into the file with markers -- a LaTeX source full of <<<<<<<
// does not compile -- the caller asks instead, as before.
//
// Lines keep their endings ("\n", "\r\n", or none on the last line), so a
// merge changes no byte neither side changed. Adjacent changes (one side's
// edit ending on the line where the other's begins) merge; an insertion at
// the very place the other side changed or inserted is a conflict, since
// the order of the two is a guess.

import { editScript } from "./history.js";

/** Lines with their endings; the last may have none. */
export function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

/**
 * Where `ours` differs from `base`: hunks of base lines [start, end) replaced
 * by `lines`, in order. Null when the diff is too large to compute.
 */
function hunksOf(base, ours, maxEdits) {
  const script = editScript(base, ours, maxEdits);
  if (!script) return null;
  const hunks = [];
  let b = 0;
  let o = 0;
  let open = null;
  for (const step of script) {
    if (step === "same") {
      if (open) { hunks.push(open); open = null; }
      b++; o++;
      continue;
    }
    open ??= { start: b, end: b, lines: [] };
    if (step === "del") { b++; open.end = b; }
    else { open.lines.push(ours[o]); o++; }
  }
  if (open) hunks.push(open);
  return hunks;
}

/** Base lines [lo, hi) with one side's hunks inside that range applied. */
function applyWithin(base, lo, hi, hunks) {
  const out = [];
  let at = lo;
  for (const h of hunks) {
    out.push(...base.slice(at, h.start), ...h.lines);
    at = h.end;
  }
  out.push(...base.slice(at, hi));
  return out;
}

const overlaps = (a, b) => (a.start < b.end && b.start < a.end) || a.start === b.start ||
  // An insertion strictly inside the other side's replaced lines.
  (a.start === a.end && b.start < a.start && a.start < b.end) ||
  (b.start === b.end && a.start < b.start && b.start < a.end);

/**
 * Merge `ours` and `theirs`, both edited from `base`.
 *
 * @param {string} base
 * @param {string} ours
 * @param {string} theirs
 * @param {Object} [options]
 * @param {number} [options.maxEdits] past this many edits a side, no merge is tried
 * @returns {{clean: boolean, text: string|null, conflicts: Array<{baseLine: number, lines: number}>}}
 *   `text` is the merge when `clean`; `conflicts` the base line (1-based)
 *   and length of each region both sides changed differently
 */
export function merge3(base, ours, theirs, { maxEdits } = {}) {
  if (ours === theirs) return { clean: true, text: ours, conflicts: [] };
  if (ours === base) return { clean: true, text: theirs, conflicts: [] };
  if (theirs === base) return { clean: true, text: ours, conflicts: [] };
  const B = lines(base);
  const mine = hunksOf(B, lines(ours), maxEdits);
  const other = hunksOf(B, lines(theirs), maxEdits);
  if (!mine || !other) return { clean: false, text: null, conflicts: [{ baseLine: 1, lines: B.length }] };

  // Walk both sides' hunks in base order, grouping each run that overlaps.
  const all = [...mine.map((h) => ({ ...h, side: 0 })), ...other.map((h) => ({ ...h, side: 1 }))]
    .sort((a, b) => a.start - b.start || a.end - b.end || a.side - b.side);
  const out = [];
  const conflicts = [];
  let at = 0;
  for (let i = 0; i < all.length;) {
    const group = [all[i]];
    let lo = all[i].start;
    let hi = all[i].end;
    let j = i + 1;
    // A later hunk joins when it starts inside the group's lines, or touches
    // one of the other side's hunks there (an insertion at the same place).
    const joins = (h) => h.start < hi || group.some((g) => g.side !== h.side && overlaps(g, h));
    while (j < all.length && joins(all[j])) {
      group.push(all[j]);
      lo = Math.min(lo, all[j].start);
      hi = Math.max(hi, all[j].end);
      j++;
    }
    out.push(...B.slice(at, lo));
    const sides = [group.filter((h) => h.side === 0), group.filter((h) => h.side === 1)];
    if (!sides[0].length || !sides[1].length) {
      out.push(...applyWithin(B, lo, hi, group));
    } else {
      const a = applyWithin(B, lo, hi, sides[0]);
      const b = applyWithin(B, lo, hi, sides[1]);
      if (a.join("") === b.join("")) out.push(...a);
      else {
        conflicts.push({ baseLine: lo + 1, lines: hi - lo });
        out.push(...a);
      }
    }
    at = hi;
    i = j;
  }
  out.push(...B.slice(at));
  return conflicts.length
    ? { clean: false, text: null, conflicts }
    : { clean: true, text: out.join(""), conflicts };
}

/**
 * Whether bytes are text a line merge may touch: UTF-8 with no NUL. A PDF,
 * an image or a font is never merged.
 */
export function mergeableText(bytes) {
  if (!bytes) return null;
  if (bytes.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

/**
 * The smallest single change that turns `from` into `to`: the common head
 * and tail kept, the middle replaced. How a file another writer changed is
 * put into an open editor without moving what the reader is looking at.
 */
export function replacement(from, to) {
  let head = 0;
  const max = Math.min(from.length, to.length);
  while (head < max && from.charCodeAt(head) === to.charCodeAt(head)) head++;
  let tail = 0;
  while (tail < max - head && from.charCodeAt(from.length - 1 - tail) === to.charCodeAt(to.length - 1 - tail)) tail++;
  return { from: head, to: from.length - tail, insert: to.slice(head, to.length - tail) };
}
