// What the projects page knows about projects beyond their branches: titles,
// tags, archived and trashed, and how each compiles: its engine, compiler
// and main document, so a project opens on any device as it was last
// compiled (the editor reads them from its URL, which the projects page
// writes from here).
//
// None of it can live on a project's own branch. GitHub replaces a commit's
// tree with the files the commit lists, so a file neither lane writes would
// be deleted by the next machine or project commit (AGENTS.md, "two lanes,
// one branch"); and renaming a branch would orphan what this browser keeps
// under its name (the edit journal, the kept preamble format). So a title
// is a record, not a branch name, and the records live together in one file,
// projects.json, on a branch of their own: META_REF. It is a third writer
// with a ref nobody else writes, as the lease is, and it commits the same
// way (src/core/lease.js): the file is the whole tree, the previous blob is
// named for the hosts whose per-file API needs it, and the parent is the
// head it read, so a write that raced another is refused and replayed on
// top of it. Every change is a pure function of the record, which is what
// makes the replay safe.
//
// The record is a hint. A branch with no entry is a project with its branch
// name as title, no tags, in no bin; an entry whose branch is gone is
// ignored (and pruned when its project is deleted). Losing the file loses
// titles and tags, never a project.

import { blobId } from "../core/objectid.js";

export const META_REF = "rrd-projects";
export const META_FILE = "projects.json";

/** The colours a new tag takes in turn: readable on both themes. */
/** A project's engine: the machine, this tab (BusyTeX), or GitHub's runner. */
export const ENGINES = ["machine", "wasm", "github"];
/** Its compiler, under the names the editor's menu uses; each engine runs some. */
export const COMPILERS = ["pdflatex", "xelatex", "lualatex", "latex"];
/** A main document: a .tex at the project's root, as the editor's menu offers them (maindoc.js). */
export function mainName(value) {
  return typeof value === "string" && value.length <= 200 && /^[^/\\]+\.tex$/i.test(value) &&
    value !== ".tex" && !value.startsWith(".") ? value : null;
}

export const TAG_COLORS = ["#2F7D6D", "#3D6FB6", "#9A5BB5", "#B5654A", "#A88A2A", "#4F8A3C", "#B04A6E", "#5A6F7E"];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** An empty record. */
export function emptyMeta() {
  return { version: 1, projects: {}, tags: {} };
}

/**
 * A record as read, made safe to use: unknown fields dropped, wrong types
 * replaced, tags a project names but the record does not define defined.
 */
export function normalizeMeta(input) {
  const out = emptyMeta();
  if (!input || typeof input !== "object") return out;
  const tags = input.tags && typeof input.tags === "object" ? input.tags : {};
  for (const [name, tag] of Object.entries(tags)) {
    const clean = tagName(name);
    if (!clean) continue;
    out.tags[clean] = { color: tag && typeof tag.color === "string" && /^#[0-9a-f]{6}$/i.test(tag.color) ? tag.color : nextColor(out) };
  }
  const projects = input.projects && typeof input.projects === "object" ? input.projects : {};
  for (const [branch, p] of Object.entries(projects)) {
    if (!p || typeof p !== "object") continue;
    const entry = {};
    if (typeof p.title === "string" && p.title.trim()) entry.title = p.title.trim().slice(0, 200);
    if (Array.isArray(p.tags)) {
      const names = [...new Set(p.tags.map(tagName).filter(Boolean))];
      for (const n of names) if (!out.tags[n]) out.tags[n] = { color: nextColor(out) };
      if (names.length) entry.tags = names.sort();
    }
    if (p.archived === true) entry.archived = true;
    if (Number.isFinite(p.trashed) && p.trashed > 0) entry.trashed = p.trashed;
    if (ENGINES.includes(p.engine)) entry.engine = p.engine;
    if (COMPILERS.includes(p.compiler)) entry.compiler = p.compiler;
    if (mainName(p.main)) entry.main = p.main;
    if (Object.keys(entry).length) out.projects[branch] = entry;
  }
  return out;
}

/** A tag's name as kept: trimmed, inner space collapsed, at most 40 characters; "" when nothing is left. */
export function tagName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
}

function nextColor(meta) {
  return TAG_COLORS[Object.keys(meta.tags).length % TAG_COLORS.length];
}

function clone(meta) {
  return JSON.parse(JSON.stringify(meta));
}

/** An entry made empty is removed, so the file holds only what says something. */
function edit(meta, branch, fn) {
  const next = clone(meta);
  const entry = { ...(next.projects[branch] || {}) };
  fn(entry);
  if (Object.keys(entry).length) next.projects[branch] = entry;
  else delete next.projects[branch];
  return next;
}

// --- the changes, each a pure function of the record ------------------------

/** A title, or the branch name again when `title` is empty or the branch's own. */
export function setTitle(meta, branch, title, fallback) {
  const clean = String(title ?? "").trim().slice(0, 200);
  return edit(meta, branch, (e) => {
    if (!clean || clean === fallback) delete e.title; else e.title = clean;
  });
}

export function setArchived(meta, branch, archived) {
  return edit(meta, branch, (e) => {
    if (archived) { e.archived = true; delete e.trashed; } else delete e.archived;
  });
}

/** Into the bin with the time it went there, or out of it. */
export function setTrashed(meta, branch, when) {
  return edit(meta, branch, (e) => {
    if (when) { e.trashed = when; delete e.archived; } else delete e.trashed;
  });
}

/** Define a tag (a no-op when it exists). */
export function addTag(meta, name, color) {
  const clean = tagName(name);
  if (!clean) throw new Error("a tag needs a name");
  if (meta.tags[clean]) return meta;
  const next = clone(meta);
  next.tags[clean] = { color: color && /^#[0-9a-f]{6}$/i.test(color) ? color : nextColor(next) };
  return next;
}

/** A tag's colour, one of `#rrggbb`. */
export function setTagColor(meta, name, color) {
  if (!meta.tags[name] || !/^#[0-9a-f]{6}$/i.test(color || "")) return meta;
  const next = clone(meta);
  next.tags[name] = { ...next.tags[name], color };
  return next;
}

/** Rename a tag everywhere it is used; merging into an existing one keeps that one's colour. */
export function renameTag(meta, from, to) {
  const clean = tagName(to);
  if (!clean) throw new Error("a tag needs a name");
  if (!meta.tags[from] || from === clean) return meta;
  const next = clone(meta);
  if (!next.tags[clean]) next.tags[clean] = next.tags[from];
  delete next.tags[from];
  for (const entry of Object.values(next.projects)) {
    if (entry.tags && entry.tags.includes(from)) {
      entry.tags = [...new Set(entry.tags.map((t) => (t === from ? clean : t)))].sort();
    }
  }
  return next;
}

/** Delete a tag and take it off every project. */
export function deleteTag(meta, name) {
  if (!meta.tags[name]) return meta;
  const next = clone(meta);
  delete next.tags[name];
  for (const [branch, entry] of Object.entries(next.projects)) {
    if (!entry.tags) continue;
    entry.tags = entry.tags.filter((t) => t !== name);
    if (!entry.tags.length) delete entry.tags;
    if (!Object.keys(entry).length) delete next.projects[branch];
  }
  return next;
}

/** Put a tag on a project or take it off; the tag is defined if it was not. */
export function setTagged(meta, branch, name, on) {
  const clean = tagName(name);
  if (!clean) throw new Error("a tag needs a name");
  const base = on ? addTag(meta, clean) : meta;
  return edit(base, branch, (e) => {
    const tags = new Set(e.tags || []);
    if (on) tags.add(clean); else tags.delete(clean);
    if (tags.size) e.tags = [...tags].sort(); else delete e.tags;
  });
}

/**
 * How a project compiles: `engine`, `compiler` and `main`, each kept only
 * when it is one the editor knows (undefined leaves it as it is, null
 * removes it).
 */
export function setSettings(meta, branch, { engine, compiler, main } = {}) {
  return edit(meta, branch, (e) => {
    if (engine === null) delete e.engine; else if (ENGINES.includes(engine)) e.engine = engine;
    if (compiler === null) delete e.compiler; else if (COMPILERS.includes(compiler)) e.compiler = compiler;
    if (main === null) delete e.main; else if (mainName(main)) e.main = main;
  });
}

/** A copy compiles where its original does. */
export function copySettings(meta, from, to) {
  const { engine, compiler, main } = meta.projects[from] || {};
  return setSettings(meta, to, { engine, compiler, main });
}

/** A project gone for good takes its entry with it. */
export function forget(meta, branch) {
  if (!meta.projects[branch]) return meta;
  const next = clone(meta);
  delete next.projects[branch];
  return next;
}

/**
 * Project rows (src/tex/projects.js projectsOf()) with what the record says
 * of each: its title, tags, and whether it is archived or in the bin.
 */
export function withMeta(rows, meta) {
  return rows.map((row) => {
    const entry = meta.projects[row.branch] || {};
    return {
      ...row,
      title: entry.title || row.title,
      named: !!entry.title,
      tags: entry.tags || [],
      archived: !!entry.archived,
      trashed: entry.trashed || null,
      engine: entry.engine || null,
      compiler: entry.compiler || null,
      main: entry.main || null
    };
  });
}

/** How many projects carry each tag, among `rows`. */
export function tagCounts(rows) {
  const counts = {};
  for (const row of rows) for (const t of row.tags || []) counts[t] = (counts[t] || 0) + 1;
  return counts;
}

// --- reading and writing the file -------------------------------------------

/**
 * The record as the branch holds it, with what a write needs to build on:
 * the head commit and the file's blob. An absent branch or file is an empty
 * record with neither.
 */
export async function readMeta(host) {
  const head = await host.resolveRef(META_REF);
  if (!head) return { meta: emptyMeta(), commit: null, blob: null };
  const entries = await host.readTree(head.tree);
  const entry = entries.find((e) => e.path === META_FILE);
  if (!entry) return { meta: emptyMeta(), commit: head.commit, blob: null };
  let parsed = null;
  try { parsed = JSON.parse(decoder.decode(await host.readObject(entry.id))); } catch { /* unreadable: as if empty */ }
  return { meta: normalizeMeta(parsed), commit: head.commit, blob: entry.id };
}

/** Whether an error is a write refused because the branch moved since it was read. */
function raced(err) {
  return err && (err.status === 409 || err.status === 422 ||
    (err.status === 400 && /changed|sha|exist/i.test(err.message || "")) ||
    /fast.?forward|cannot lock ref|does not match/i.test(err.message || ""));
}

/**
 * Apply `change` (record -> record) to the file and commit it. A write the
 * host refuses because another landed first is read again and the change
 * applied to that, up to `tries` times. A change that changes nothing makes
 * no commit.
 *
 * @param {Object} host
 * @param {(meta: Object) => Object} change
 * @param {Object} [options]
 * @param {string} [options.message]
 * @param {number} [options.tries]
 * @param {number} [options.retryDelayMs] the wait before a replay, times its number:
 *   GitHub's ref reads can answer the head a write just replaced for some
 *   seconds (AGENTS.md, "eventually consistent"), and a replay read at once
 *   would build on that stale head and be refused again
 * @returns {Promise<Object>} the record as it now stands
 */
export async function updateMeta(host, change, { message = "projects: update", tries = 4, retryDelayMs = 1000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1 && retryDelayMs) await new Promise((r) => setTimeout(r, retryDelayMs * (attempt - 1)));
    const current = await readMeta(host);
    const next = normalizeMeta(change(current.meta));
    const same = JSON.stringify(next) === JSON.stringify(current.meta);
    if (same && (current.blob || JSON.stringify(next) === JSON.stringify(emptyMeta()))) return next;
    const bytes = encoder.encode(JSON.stringify(next, null, 2) + "\n");
    try {
      await host.commit({
        branch: META_REF,
        message,
        files: [{ path: META_FILE, bytes, id: await blobId(bytes), ...(current.blob ? { replaces: current.blob } : {}) }],
        parent: current.commit,
        branchExists: !!current.commit
      });
      return next;
    } catch (err) {
      if (attempt >= tries || !raced(err)) throw err;
    }
  }
}
