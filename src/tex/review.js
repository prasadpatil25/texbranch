// Comments and suggested changes on a project: the review record.
//
// Overleaf keeps review threads beside the text on its server. Here there is
// no server, so they live in the repository like everything else: one file,
// review.json, alone on a ref of its own, `<branch>-review` -- never on the
// project's branch, so no comment reaches project/, a .zip, a build or the
// PDF, and the project lane's commits never carry it. It is written as the
// projects record is (src/tex/meta.js): read, change, commit with the head
// read as the parent, and on a write refused because another landed first,
// read again and apply the same change to that. Each change is by thread id,
// so two people commenting at once both land.
//
// A thread is a comment, or a suggestion: the selected text and what to put
// in its place, which the project's owner accepts (the replacement goes into
// the file through the editor's own save path, a normal edit) or rejects.
// Overleaf's tracked changes record every keystroke a reviewer types; a
// suggestion here is one replacement of one selection, which a git-based
// project can apply as an ordinary commit with nothing to replay.
//
// A thread is anchored to text, not to a line number: the quoted text with
// some of what stands before and after it. Lines move as the file is edited
// (by this tab, by another person's merged save); locate() finds the quote
// again, the occurrence whose surroundings and line fit best. Text that is
// gone leaves the thread detached, shown with its quote, never pointed at
// the wrong place.

import { blobId } from "../core/objectid.js";

export const REVIEW_FILE = "review.json";
export const REVIEW_MESSAGE = /^review: /;
export const reviewRef = (branch) => `${branch}-review`;
const CONTEXT = 48;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function emptyReview() { return { version: 1, threads: [] }; }

const str = (v, max = 20000) => (typeof v === "string" ? v.slice(0, max) : "");

/** A record read from the branch, made safe to use: unknown or broken parts dropped. */
export function normalizeReview(input) {
  const out = emptyReview();
  if (!input || !Array.isArray(input.threads)) return out;
  for (const t of input.threads) {
    if (!t || typeof t.id !== "string" || typeof t.file !== "string" || !t.anchor) continue;
    const messages = (Array.isArray(t.messages) ? t.messages : [])
      .filter((m) => m && typeof m.id === "string")
      .map((m) => ({ id: m.id, author: str(m.author, 200), when: str(m.when, 40), text: str(m.text) }));
    out.threads.push({
      id: t.id,
      kind: t.kind === "suggestion" ? "suggestion" : "comment",
      file: t.file,
      anchor: {
        quote: str(t.anchor.quote), before: str(t.anchor.before, CONTEXT * 2), after: str(t.anchor.after, CONTEXT * 2),
        line: Number.isFinite(t.anchor.line) ? t.anchor.line : 1
      },
      ...(t.kind === "suggestion" ? { replacement: str(t.replacement) } : {}),
      author: str(t.author, 200),
      when: str(t.when, 40),
      messages,
      resolved: t.resolved && typeof t.resolved === "object"
        ? { by: str(t.resolved.by, 200), when: str(t.resolved.when, 40), outcome: ["accepted", "rejected"].includes(t.resolved.outcome) ? t.resolved.outcome : "resolved" }
        : null
    });
  }
  return out;
}

/** An id no other writer will make: time and randomness. */
export function newId(now = Date.now()) {
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// --- anchoring ------------------------------------------------------------------

const lineOf = (text, at) => {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < at; i = text.indexOf("\n", i + 1)) line++;
  return line;
};

/** The anchor for text[from, to): the quote, its surroundings and its line. */
export function anchorAt(text, from, to) {
  return {
    quote: text.slice(from, to),
    before: text.slice(Math.max(0, from - CONTEXT), from),
    after: text.slice(to, to + CONTEXT),
    line: lineOf(text, from)
  };
}

const commonTail = (a, b) => { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; };
const commonHead = (a, b) => { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; };

/**
 * Where an anchor's quote is in `text` now: { from, to }, or null when it is
 * gone. Among several occurrences, the one whose surroundings match most of
 * the recorded ones wins, then the one nearest the recorded line. An empty
 * quote (a suggestion to insert) is the place between its surroundings.
 */
export function locate(text, anchor) {
  if (!anchor) return null;
  const { quote = "", before = "", after = "", line = 1 } = anchor;
  const candidates = [];
  if (quote) {
    for (let at = text.indexOf(quote); at !== -1 && candidates.length < 500; at = text.indexOf(quote, at + 1)) {
      candidates.push({ from: at, to: at + quote.length });
    }
  } else {
    const joined = before + after;
    if (!joined) return text.length === 0 ? { from: 0, to: 0 } : null;
    for (let at = text.indexOf(joined); at !== -1 && candidates.length < 500; at = text.indexOf(joined, at + 1)) {
      candidates.push({ from: at + before.length, to: at + before.length });
    }
  }
  let best = null;
  for (const c of candidates) {
    const fit = commonTail(text.slice(Math.max(0, c.from - before.length), c.from), before) +
      commonHead(text.slice(c.to, c.to + after.length), after);
    const distance = Math.abs(lineOf(text, c.from) - line);
    if (!best || fit > best.fit || (fit === best.fit && distance < best.distance)) best = { ...c, fit, distance };
  }
  return best ? { from: best.from, to: best.to } : null;
}

// --- changes (record -> record; each by id, so a replay merges) ------------------

const clone = (review) => normalizeReview(JSON.parse(JSON.stringify(review)));
const find = (review, id) => review.threads.find((t) => t.id === id);

/** A new thread: a comment (`text`), or a suggestion (`replacement`, and an optional note). */
export function addThread(review, { id, kind = "comment", file, anchor, text = "", replacement, author, when }) {
  const next = clone(review);
  if (find(next, id)) return next;
  next.threads.push({
    id, kind: kind === "suggestion" ? "suggestion" : "comment", file, anchor,
    ...(kind === "suggestion" ? { replacement: replacement ?? "" } : {}),
    author, when,
    messages: text ? [{ id: `${id}.0`, author, when, text }] : [],
    resolved: null
  });
  return normalizeReview(next);
}

export function reply(review, threadId, { id, author, when, text }) {
  const next = clone(review);
  const thread = find(next, threadId);
  if (thread && text && !thread.messages.some((m) => m.id === id)) thread.messages.push({ id, author, when, text });
  return next;
}

/** Resolve a thread; a suggestion's outcome is "accepted" or "rejected". */
export function resolve(review, threadId, { by, when, outcome = "resolved" }) {
  const next = clone(review);
  const thread = find(next, threadId);
  if (thread && !thread.resolved) thread.resolved = { by, when, outcome };
  return normalizeReview(next);
}

export function reopen(review, threadId) {
  const next = clone(review);
  const thread = find(next, threadId);
  if (thread) thread.resolved = null;
  return next;
}

export function removeThread(review, threadId) {
  const next = clone(review);
  next.threads = next.threads.filter((t) => t.id !== threadId);
  return next;
}

/** A path renamed in the project: its threads follow it. */
export function renameFile(review, from, to) {
  const next = clone(review);
  for (const t of next.threads) {
    if (t.file === from) t.file = to;
    else if (t.file.startsWith(`${from}/`)) t.file = to + t.file.slice(from.length);
  }
  return next;
}

/** Open threads, and the count the editor's badge shows. */
export const openThreads = (review) => review.threads.filter((t) => !t.resolved);

// --- the record on its ref -------------------------------------------------------

/**
 * The record and the commit and blob it was read from. A ref of the name
 * holding anything but the record is not one: a project named "x-review"
 * from before the suffix was kept for helpers. Written on, GitHub would have
 * replaced that project's whole tree with review.json (and a merging host
 * added the file to it), so it is refused by name instead.
 */
export async function readReview(host, branch, { since = null } = {}) {
  const ref = reviewRef(branch);
  const head = await host.resolveRef(ref);
  if (!head) return { review: emptyReview(), commit: null, blob: null };
  // The head read last time (`since`, an answer of this function): the
  // record is what it was, and its tree and file are not read again -- the
  // editor asks every 30 s, and nearly always nothing has moved.
  if (since && since.commit === head.commit) return since;
  const entries = await host.readTree(head.tree);
  if (entries.some((e) => e.path !== REVIEW_FILE)) {
    throw new Error(`${ref} is a branch of its own, not the comments of ${branch}: Review cannot use it ` +
      `without writing over it. Rename one of the two projects to use Review here.`);
  }
  const entry = entries.find((e) => e.path === REVIEW_FILE);
  if (!entry) return { review: emptyReview(), commit: head.commit, blob: null };
  let parsed = null;
  try { parsed = JSON.parse(decoder.decode(await host.readObject(entry.id))); } catch { /* unreadable: as if empty */ }
  return { review: normalizeReview(parsed), commit: head.commit, blob: entry.id };
}

/** A write refused because the ref moved since it was read (meta.js's test, for its own record). */
function raced(err) {
  return err && (err.status === 409 || err.status === 422 ||
    (err.status === 400 && /changed|sha|exist/i.test(err.message || "")) ||
    /fast.?forward|cannot lock ref|does not match/i.test(err.message || ""));
}

/**
 * Apply `change` (record -> record) and commit it to `<branch>-review`; a
 * write refused for a moved ref is read again and the change applied to
 * that, up to `tries` times. A change that changes nothing makes no commit.
 * @param {(made: {commit: string, parent: string|null, blob: string}) => void} [options.onCommit]
 *   told of the commit once it has landed, and of the one it stands on
 * @returns {Promise<Object>} the record as it now stands
 */
export async function updateReview(host, branch, change, { message = "review: update", tries = 4, retryDelayMs = 1000, onCommit = () => {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1 && retryDelayMs) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt - 1)));
    const current = await readReview(host, branch);
    const next = normalizeReview(change(current.review));
    if (JSON.stringify(next) === JSON.stringify(current.review)) return next;
    const bytes = encoder.encode(JSON.stringify(next, null, 2) + "\n");
    const blob = await blobId(bytes);
    let made;
    try {
      made = await host.commit({
        branch: reviewRef(branch),
        message: REVIEW_MESSAGE.test(message) ? message : `review: ${message}`,
        files: [{ path: REVIEW_FILE, bytes, id: blob, ...(current.blob ? { replaces: current.blob } : {}) }],
        parent: current.commit,
        branchExists: !!current.commit
      });
    } catch (err) {
      if (attempt >= tries || !raced(err)) throw err;
      continue;
    }
    onCommit({ commit: made.commit, parent: current.commit, blob });
    return next;
  }
}

/**
 * Whether a read of the record is still news once it is back. The page reads
 * the record when its ref moves and writes it on a click, and the two cross:
 * a read sent before a write landed came back after it with the record as it
 * was, and a comment just resolved was open again until the next check, up
 * to 30 s later (seen on github.com). A read is dropped when a write of this
 * page's landed since it was sent, or when it answers a head this page has
 * written over: GitHub's ref reads lag its writes.
 */
export class ReviewReads {
  constructor() {
    this.writes = 0;
    /** The heads this page's commits stand on; null, no record yet. */
    this.behind = new Set();
  }

  /** @param {{parent: string|null}} made what updateReview()'s onCommit is told */
  wrote({ parent }) {
    this.writes++;
    this.behind.add(parent);
  }

  /** Before a read is sent: a function that says, of the head it answers, whether to take it. */
  begin() {
    const writes = this.writes;
    return (commit) => writes === this.writes && !this.behind.has(commit);
  }
}
