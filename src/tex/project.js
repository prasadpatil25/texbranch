// The project layer: the branch is the source of truth for a document's own
// files, and the disk's /project directory is a workspace that can be rebuilt
// from it.
//
// The disk sync treats a machine as one big object: a save dirties a chunk,
// the chunk is uploaded whole, and restore drags project bytes back through
// the same machinery as the TeX distribution. That is the wrong shape for a
// document. A .tex file is kilobytes of text that a version control system
// stores as a diff, and the user already gave the machine a branch; the file
// belongs there as an ordinary blob, one commit per save, restorable by
// fetching a tree and the blobs that differ from the workspace.
//
// Layout: project files live under `project/` in the user's branch, one blob
// per file, paths relative to that prefix. The machine's own chunk objects
// live elsewhere in the same branch (objects/, manifest.json), so the two
// layers coexist on a branch that has both -- and a commit in either lane has
// to carry the other's entries. GitHub builds a tree from exactly the files
// given, so a project commit that listed only project files dropped the
// manifest and left a branch that could not boot; the tree is read first and
// the other lane's paths travel as `skipUpload` references, which names them
// without moving bytes.
//
// Cost: on GitHub a commit's file list is the whole tree, because its tree
// API replaces rather than merges (host/github.js builds one tree from the
// files given). Unchanged paths are listed with `skipUpload` and their
// existing blob id -- no bytes travel for them, and the only blob a save
// creates is the file that changed. The batch hosts inherit the previous
// tree and are sent only the changed files; `replaces` is what tells them
// update from create. So a save on GitHub costs N+6 requests regardless of
// project size -- two to resolve the branch, one to read its tree for the
// foreign entries, then N blobs, a tree, a commit and a reference update --
// where N is the files that changed. A save of up to GRAPHQL_COMMIT_BYTES
// that the branch already exists for goes through GitHub's GraphQL
// createCommitOnBranch instead (GitHubHost.commitOnBranch()): one request
// that applies the changes onto the head, so nothing is carried and the
// tree is read only for the check -- four requests where REST was N+6, and
// faster at every size measured up to that cap (the numbers are beside it).
//
// Deletion: GitHub expresses it by leaving the path out of the tree, which
// this module's file list does naturally. The batch hosts inherit the tree,
// so leaving a path out deletes nothing there: the removal travels as the
// commit's `removed` list, which gitlab.js and forgejo.js send as delete
// actions (github.js ignores it). Without it a file deleted in the editor
// stayed on the branch and the next boot's pull wrote it back. Only paths
// the branch has are sent -- both batch hosts refuse to delete a missing
// one, and a removal of a file that never reached the branch is no change.
//
// Conflicts: the lease is what decides whose turn a tab is having; this layer
// only needs to not delete the other writer's work when it loses the race.
// A failed fast-forward re-reads the branch's tree, takes it as the new base,
// replays this push's writes and removals onto it, and commits once more. A
// path both writers changed is this writer's -- last writer wins is the
// model the lease already imposes. And the loser is not always another
// writer: GitHub's ref reads are eventually consistent, and a resolve
// moments after a push can answer the head that push replaced -- which is
// exactly what this lane does by design, because the machine lane commits
// immediately before it in a sync. So the replay polls a read that still
// names the parent the 422 disproved (settledRef) instead of trusting it
// and burning its one retry on the same lag.

import { blobId } from "../core/objectid.js";
import { merge3, mergeableText } from "./merge.js";
import { isLostRace } from "../core/machine.js";
import * as files from "./files.js";

/** Where project files sit in the branch. */
export const PROJECT_PREFIX = "project/";

/**
 * The disk's record of the project files it last matched on the branch
 * (path -> blob id), relative to the disk, outside the project so no scan or
 * commit sees it. The page writes it just before each machine sync captures
 * the disk (recordBase), so the record on any machine commit describes that
 * capture: the branch's project/ as this disk last knew it. A boot's pull()
 * reads it back as the base of a three-way comparison -- the disk's copy,
 * the tree's, and the record's -- which is what tells a file changed on this
 * disk from one changed on the branch since. The commit message alone could
 * not: any head that is not a project commit was taken to mean the machine
 * lane wrote last and the disk is newer, and a GitHub web edit, or a merge,
 * then had the disk's older copy kept and committed over it.
 */
export const BASE_PATH = "var/lib/rrd/project-base.json";

/**
 * The machine lane's own messages, as src/core/machine.js and the page write
 * them: what a boot falls back on for a disk with no record (one captured
 * before records were kept). An autosave may say what it carries
 * (`autosave: installed packages`).
 */
export const MACHINE_MESSAGE = /^(autosave(: |$)|sync \d+: |create machine on |compaction: )/;

const EMPTY = new Uint8Array(0);

/**
 * Extensions a compile produces and a version history should not carry.
 *
 * The judgement is that these files are derived: every one of them is
 * regenerated by the next compile, and committing them would make the diff
 * of a real edit unreadable and the history mostly engine noise. .pdf is
 * deliberately not here -- it is an artifact a caller may choose to publish,
 * which is a decision rather than a default. .bbl is engine output too:
 * bibtex rebuilds it, and a hand-maintained one is the exception.
 */
const BUILD_OUTPUT_EXTENSIONS = new Set([
  ".aux", ".log", ".out", ".toc", ".lof", ".lot", ".fls", ".fdb_latexmk",
  ".synctex", ".synctex.gz", ".bbl", ".blg", ".nav", ".snm", ".vrb",
  ".idx", ".ind", ".ilg", ".bcf", ".run.xml", ".dvi", ".xdv",
  // Package outputs. They used to be harmless here because nothing but the
  // editor's own saves reached the lane; now the workspace scan picks up
  // what a compile writes, so each one a common package regenerates has to
  // be named or it lands in the history. (.ist and .xdy are not here: a
  // glossaries style is as often written by hand as generated.)
  ".loa", ".lol", ".thm", ".glo", ".gls", ".glg", ".acn", ".acr", ".alg",
  ".nlo", ".nls", ".nlg", ".brf", ".ptc", ".maf", ".upa", ".upb", ".auxlock",
  ".figlist", ".makefile", ".tdo", "-blx.bib"
]);

/**
 * Whether a workspace path is a compile's output rather than a source.
 *
 * Matched by suffix, not by whatever follows the last dot: the interesting
 * entries are compound. main.synctex.gz ends in .gz, main.run.xml in .xml, and
 * a last-dot read of either names a fragment that is not in the set, so both
 * slipped through the filter and into the history they exist to keep clean.
 */
export function isBuildOutput(path) {
  const lower = path.toLowerCase();
  for (const extension of BUILD_OUTPUT_EXTENSIONS) {
    if (lower.endsWith(extension)) return true;
  }
  return false;
}

/**
 * What compiling a job from scratch removes first: the build outputs its
 * compiles leave (isBuildOutput()) -- its own .aux, .toc, .bbl and the rest,
 * and those of the files it \include s, under their own names -- but not
 * another root document's, which its own compile wrote, and not a .bbl in a
 * project with no .bib: a submission's hand-made bibliography (arXiv asks
 * for the .bbl) is a build output by name and so on no branch, and removing
 * it would lose it. The PDF stays: it is the artifact, and the next compile
 * that works replaces it.
 *
 * @param {string[]} files the project's paths
 * @param {string} job the main document's name, without .tex
 * @returns {string[]}
 */
export function cleanable(files, job) {
  const others = files
    .filter((path) => !path.includes("/") && /\.(?:tex|ltx)$/i.test(path))
    .map((path) => path.replace(/\.(?:tex|ltx)$/i, ""))
    .filter((name) => name !== job);
  const bib = files.some((path) => /\.bib$/i.test(path) && !isBuildOutput(path));
  return files.filter((path) => {
    if (!isBuildOutput(path)) return false;
    if (!bib && /\.bbl$/i.test(path)) return false;
    if (path.includes("/")) return true;
    return !others.some((name) => path.startsWith(`${name}.`) || path.startsWith(`${name}-`));
  });
}

/**
 * Whether a workspace path can be a path in a git tree.
 *
 * GitHub refuses a tree with an empty, "." or ".." component, or a ".git"
 * one in any case -- 422 "tree.path contains a malformed path component" --
 * and git refuses the same, since a ".git" in a tree would overwrite a
 * checkout's own repository (with the variants Windows and macOS read as
 * ".git": trailing dots or spaces). A repository cloned or uploaded into
 * the project brings its .git/ along, and the first project commit of the
 * branch, which sends the whole workspace, was refused on every retry, so
 * the branch never got its project/ at all. Such a file stays on the disk,
 * which the machine lane carries, and off project/.
 */
export function isTreePath(path) {
  return String(path).split("/").every((part) =>
    part !== "" && part !== "." && part !== ".." && !/^\.git[. ]*$/i.test(part));
}

/**
 * Tree entries as an index: project-relative path -> blob id, for the paths
 * under the prefix.
 */
function indexFromEntries(entries, prefix) {
  const index = new Map();
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue;
    index.set(entry.path.slice(prefix.length), entry.id);
  }
  return index;
}

/**
 * The branch's tree as an index: project-relative path -> blob id, for the
 * paths under the prefix. `ref` is a resolveRef result.
 */
async function treeIndex(host, ref, prefix) {
  if (!ref) return new Map();
  return indexFromEntries(await host.readTree(ref.tree), prefix);
}

/** The branch's project files at `ref` (a resolveRef result), one tree read: what others' saves changed. */
export function projectIndexAt(host, ref, prefix = PROJECT_PREFIX) {
  return treeIndex(host, ref, prefix);
}

/**
 * The id of the project folder's own tree at `ref`, read from one level of
 * the root where the host lists one (GitHub's readTreeLevel()); null when
 * the branch has no project folder, undefined when the host cannot say.
 * A head that moved with the same folder id moved nothing of the project:
 * the machine lane's own syncs, every two idle minutes. Read whole, each
 * such head cost the editor's check a listing of every chunk object.
 */
export async function projectTreeId(host, ref, prefix = PROJECT_PREFIX) {
  if (!ref || typeof host.readTreeLevel !== "function") return undefined;
  const name = prefix.replace(/\/$/, "");
  const entry = (await host.readTreeLevel(ref.tree)).find((e) => e.path === name && e.type === "tree");
  return entry ? entry.id : null;
}

/**
 * Whether the project's files at `commit` (an id) are those at `ref` (a
 * resolveRef result): the same commit, or the same project folder id
 * (projectTreeId()), since the machine lane's syncs move the head without
 * the project. False when the host cannot say (no one-level tree read).
 * Up to three requests: the commit's tree and one level of each root.
 */
export async function sameProjectFiles(host, commit, ref) {
  if (!commit || !ref) return false;
  if (commit === ref.commit) return true;
  if (typeof host.readTreeLevel !== "function" || typeof host.readCommit !== "function") return false;
  const then = await host.readCommit(commit);
  const [a, b] = await Promise.all([projectTreeId(host, then), projectTreeId(host, ref)]);
  return !!a && a === b;
}

/** projectIndexAt() from the project folder's own tree (projectTreeId()): its files alone. */
export async function projectIndexOfTree(host, treeId, prefix = PROJECT_PREFIX) {
  if (!treeId) return new Map();
  const entries = await host.readTree(treeId);
  return indexFromEntries(entries.map((entry) => ({ ...entry, path: prefix + entry.path })), prefix);
}

/**
 * Whether this host's commits replace the branch tree rather than merge.
 *
 * A host that replaces drops every path a commit does not name, which is fine
 * for a lane alone on its branch and wrong for this one: the machine's
 * manifest and objects share the branch, and a commit that did not carry them
 * cost a branch its boot.
 */
function replacesTree(host) {
  const capabilities = host.constructor && host.constructor.capabilities;
  return !!(capabilities && capabilities.replaceTree);
}

/**
 * The most a save sends through GitHub's one-request commit
 * (GitHubHost.commitOnBranch()); a larger one goes the REST way, whose blobs
 * travel in parallel. Measured on github.com (rrd-sandbox, 2026-12-05,
 * project.commit() with the check, three rounds each way in turn, medians):
 * one 2 KB file 2.1 s against REST's 3.8 s, 20 files 2.5 s against 4.1 s,
 * 512 KB 3.7 s against 4.9 s, 2 MB 3.4 s against 5.0 s, 4 MB 4.4 s against
 * 5.7 s, ten files of 400 KB 4.7 s against 5.5 s -- and one of 8 MB 7.2 s
 * against 6.2 s, where the one base64 body is slower than parallel blobs.
 * Four requests every time, against REST's N+6.
 */
export const GRAPHQL_COMMIT_BYTES = 4 * 1024 * 1024;

/**
 * Whether this save goes through the one-request commit: the host offers it,
 * has not refused it this session (`graphqlCommits` false), and the bytes are
 * within GRAPHQL_COMMIT_BYTES (or the host's own `graphqlCommitBytes`).
 */
function graphqlCommits(host, upload) {
  if (typeof host.commitOnBranch !== "function" || host.graphqlCommits === false) return false;
  const limit = host.graphqlCommitBytes ?? GRAPHQL_COMMIT_BYTES;
  let bytes = 0;
  for (const write of upload) bytes += write.bytes.length;
  return bytes <= limit;
}

/**
 * The branch's tree, split into the entries outside the project prefix -- the
 * machine lane's manifest and objects, which a tree-replacing commit must name
 * to keep -- and the project paths as an index. Both come from one read: a
 * commit on a replacing host must start from the branch's project files, not
 * the caller's memory of them, or a file another writer changed after the
 * caller last read the branch is named with the caller's older blob id and
 * the edit is reverted (and a file another writer added is left out and
 * deleted). The caller's index says only which paths this push changed.
 */
async function branchTree(host, ref, prefix) {
  const entries = await host.readTree(ref.tree);
  return {
    foreign: entries.filter((entry) => !entry.path.startsWith(prefix)),
    project: indexFromEntries(entries, prefix)
  };
}

/**
 * Blobs read from the host up to `concurrency` at a time.
 *
 * pull() and the history panel's restore both used to read them one after
 * another, each a full request to the host, so a project of thirty files
 * waited out thirty round trips in a row. Blob reads are independent and are not writes, so they are not
 * governed; eight is what hydration reads at (src/core/machine.js). An id
 * already in `cache` is not read again, and every read lands in it. The
 * first failure rejects, as the sequential loop did.
 *
 * @param {string[]} ids
 * @param {(id: string) => Promise<Uint8Array>} read
 * @param {{cache?: Map<string, Uint8Array>, concurrency?: number}} [options]
 * @returns {Promise<Map<string, Uint8Array>>} id -> bytes, for every id
 */
export async function readBlobs(ids, read, { cache = new Map(), concurrency = 8 } = {}) {
  const wanted = [...new Set(ids)].filter((id) => !cache.has(id));
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const id = wanted[next++];
      cache.set(id, await read(id));
    }
  };
  const width = Math.max(1, Math.min(concurrency, wanted.length));
  await Promise.all(Array.from({ length: width }, worker));
  return new Map(ids.map((id) => [id, cache.get(id)]));
}

/**
 * Bring the workspace up to the branch.
 *
 * `have` is the caller's record of what the workspace already contains
 * (path -> blob id), from an earlier pull or push in this session, or from
 * whatever the caller persisted. Files whose id it already names are not
 * fetched or written; files the tree no longer has are deleted from the
 * workspace, because a stale \input{} target is a compile that reads code
 * that no longer exists. An empty `have` writes everything and deletes
 * nothing -- the safe start.
 *
 * @param {Function} run the guest runner
 * @param {{create_file: Function}} emulator the 9p side of the emulator
 * @param {import("../host/adapter.js").Host} host
 * @param {Object} [options]
 * @param {string} options.branch
 * @param {string} [options.prefix]
 * @param {Map<string, string>} [options.have]
 * @param {{ref: Object, entries: Array}} [options.attached] the ref and tree
 *   entries a caller already read (boot's peek does, to find the manifest).
 *   Given, the branch is not resolved and the tree is not read again; blob ids
 *   are immutable, so an entry a few seconds stale names the version the branch
 *   held when the disk was restored from it, which is what this pull mirrors.
 * @param {(event: Object) => void} [options.onStep]
 * @returns {Promise<{head: string|null, index: Map<string, string>, applied: string[], removed: string[],
 *   kept: string[], conflicts: string[], base: Map<string, string>|null, projectHead: boolean}>}
 *   `kept`: paths the disk holds newer than the tree (see below), for the
 *   caller to mark dirty; `conflicts`: those of them the branch changed too;
 *   `base`: the disk's record as read (BASE_PATH), null for none;
 *   `projectHead`: the head is a project commit (newOnDisk() reads both)
 */
export async function pull(run, emulator, host, {
  branch, prefix = PROJECT_PREFIX, have = new Map(), attached = null,
  mountpoint, transfer, onStep = () => {}
} = {}) {
  const ref = attached ? attached.ref : await host.resolveRef(branch);
  const index = attached
    ? indexFromEntries(attached.entries, prefix)
    : await treeIndex(host, ref, prefix);
  // What `have` does not vouch for is usually on the disk already: boot
  // pulls right after hydration put back the machine the same commits
  // wrote, so the workspace holds these very files. Boot passes no `have`,
  // and this loop used to fetch every file from the host, one request after
  // another, and write each with its own guest command -- seconds a boot for
  // a project of tens of files, to write bytes that were already there. So
  // the disk's copies are read in one command (files.readDiskMany) and
  // hashed here, and only a file whose git blob id differs from the tree's --
  // or that is missing -- is fetched (eight at a time) and written (one
  // apply() for all), where the tree's copy is the newer (below).
  //
  // Where they disagree, either copy can be the newer. A full sync commits
  // the machine lane and then the project lane, and the project commit can
  // fail (a dropped connection) with the tab closed before its retry, or
  // the files can change in the terminal, where the editor never sees them:
  // then the disk holds the newest edit, and overwriting it threw that edit
  // away. But the branch moves without this disk too -- a GitHub web edit, a
  // merge -- and keeping the disk's copy then reverted that edit. Which one
  // moved is what the disk's record (BASE_PATH) says, file by file:
  //
  //   - a project commit at the head: the project lane read this disk after
  //     its capture, so the tree is the newer, as it always was;
  //   - the tree still has the id the record does: the branch has not
  //     touched the file since, and the disk's copy is the newer -- kept,
  //     and handed back for the caller to mark dirty, so the next project
  //     commit brings project/ up to it; a file the disk no longer has is
  //     kept absent, and that commit removes it;
  //   - the disk still has the id the record does: the branch changed it,
  //     this disk did not, and the tree's copy is written -- also where the
  //     disk dropped a file the branch changed, since the content is what
  //     cannot come back;
  //   - both changed: kept as the disk has it, and named in `conflicts`.
  //     The branch's copy stays in its history; the disk's is nowhere else.
  //
  // A file the record names and the tree no longer does was removed on the
  // branch: deleted here too if the disk's copy is the one the branch had,
  // otherwise a conflict as above. Under a project head it goes either way:
  // the project lane removes only what it found gone from this disk after
  // the capture, and a copy left behind would read as new (newOnDisk()).
  // A disk with no record -- captured before records were kept -- falls back
  // on the head's message: the machine lane's own (MACHINE_MESSAGE) keeps
  // the disk's copies, anything else lets the tree win, and so does a host
  // that reports no message.
  const message = ref && typeof ref.message === "string" ? ref.message : null;
  const projectHead = message !== null && /^project:/.test(message);
  const machineHead = message !== null && MACHINE_MESSAGE.test(message);
  const onDisk = (path) => `${files.PROJECT_DIR}/${files.safePath(path)}`;
  const wanted = [...index].filter(([path, id]) => have.get(path) !== id);
  // The record travels in the files' own command. A pull whose `have`
  // vouches for every file reads neither: `have` is the caller's account of
  // the disk, newer than any record on it.
  let found = new Map();
  let base = null;
  if (wanted.length || !have.size) {
    found = await files.readDiskMany(run, emulator, [...wanted.map(([path]) => onDisk(path)), BASE_PATH],
                                     { mountpoint, transfer });
    base = parseBase(found.get(BASE_PATH));
  }
  const dropped = base ? [...base.keys()].filter((path) => !index.has(path) && !have.has(path)) : [];
  if (dropped.length) {
    for (const [path, bytes] of await files.readDiskMany(run, emulator, dropped.map(onDisk), { mountpoint, transfer })) {
      found.set(path, bytes);
    }
  }
  const diskId = async (path) => {
    const bytes = found.get(onDisk(path));
    return bytes ? blobId(bytes) : null;
  };

  const stale = [];
  const kept = [];
  const conflicts = [];
  for (const [path, id] of wanted) {
    const here = await diskId(path);
    if (here === id) continue;
    let side;
    if (projectHead) side = "tree";
    else if (!base) side = machineHead ? "disk" : "tree";
    else {
      const then = base.has(path) ? base.get(path) : null;
      if (id === then) side = "disk";
      else if (here === then || here === null) side = "tree";
      else side = "both";
    }
    if (side === "tree") { stale.push([path, id]); continue; }
    kept.push(path);
    if (side === "both") conflicts.push(path);
  }
  const blobs = await readBlobs(stale.map(([, id]) => id), (id) => host.readObject(id));

  // A tracked path the tree no longer names was removed by some writer; the
  // workspace copy is a stale file. Untracked paths are not touched: engine
  // outputs live in the same directory and were never the branch's.
  const removed = [...have.keys()].filter((path) => !index.has(path));
  for (const path of dropped) {
    const here = await diskId(path);
    if (here === null) continue;
    if (projectHead || here === base.get(path)) removed.push(path);
    else { kept.push(path); conflicts.push(path); }
  }

  await files.apply(run, emulator, {
    writes: stale.map(([path, id]) => ({ path, bytes: blobs.get(id) })),
    removes: removed, mountpoint, transfer
  });
  const applied = stale.map(([path]) => path);
  for (const [path, id] of stale) onStep({ type: "pull", path, bytes: blobs.get(id).length });
  for (const path of removed) onStep({ type: "pull-removed", path });
  for (const path of kept) onStep({ type: "pull-kept", path, conflict: conflicts.includes(path) });

  // What each read file now holds on the disk -- the tree's blob where one was
  // written, the disk's own bytes otherwise -- for a page that opens a file
  // while the guest is busy (editing.js FileCopies). Read anyway; kept free.
  const copies = new Map();
  for (const [path] of wanted) {
    const bytes = blobs.has(index.get(path)) && applied.includes(path) ? blobs.get(index.get(path)) : found.get(onDisk(path));
    if (bytes) copies.set(path, bytes);
  }

  return { head: ref ? ref.commit : null, index, applied, removed, kept, conflicts, base, projectHead, copies };
}

/**
 * The files a boot finds on the disk that neither the tree nor the disk's
 * record names: made on this disk since it last matched the branch -- saved
 * before a project commit that never landed, or made behind the editor --
 * and so owed to the project lane. Nothing else would send them: the first
 * scan of a session is a baseline that marks nothing, and only the first
 * commit to an empty index sends the whole workspace. Only with a record,
 * and only under a head the project lane did not write: without a record, a
 * file the tree lacks could as well be one the branch deleted; under a
 * project head, the project lane read this disk after its capture, and a
 * file it did not commit is most likely one deleted since.
 *
 * @param {Object} pulled what pull() returned
 * @param {string[]} paths the disk's files as the page tracks them, build
 *   outputs and compiled PDFs already left out
 * @returns {string[]}
 */
export function newOnDisk(pulled, paths) {
  if (!pulled.base || pulled.projectHead) return [];
  return paths.filter((path) => !pulled.index.has(path) && !pulled.base.has(path));
}

/**
 * The index a disk's record may claim when some paths' newest bytes never
 * reached the disk -- a save queued behind a compile whose write failed
 * (editing.js PendingSaves). The project lane still commits those bytes, so
 * the index names their ids; the disk holds older ones. Recorded as is, the
 * next boot's pull read the disk's older copy as an edit made on the disk
 * (the tree's id is the record's) and the next project commit pushed it over
 * the newer one. Each such path is recorded with the id of what the disk
 * actually holds, so the pull sees the branch as the side that changed and
 * writes the newer bytes; a path the disk lacks is left out of the record.
 *
 * @param {Map<string, string>} index this session's index
 * @param {Map<string, Uint8Array|null>} onDisk each such path's bytes on the disk, null if absent
 * @returns {Promise<Map<string, string>>}
 */
export async function diskIndex(index, onDisk) {
  const recorded = new Map(index);
  for (const [path, bytes] of onDisk) {
    if (bytes) recorded.set(path, await blobId(bytes));
    else recorded.delete(path);
  }
  return recorded;
}

/**
 * Write the disk's record (BASE_PATH): `index` is the branch's project/ as
 * this session last knew it -- from the boot's pull or the last project
 * commit -- and the page writes it just before a machine sync captures the
 * disk, so the capture and its record agree. One guest command, and none
 * when the record already says the same (`previous`, the text last read or
 * written). A record that fails to land leaves the older one, which can
 * make the next boot call a file changed on both sides; that keeps the
 * disk's copy, so the failure costs a warning, not an edit.
 *
 * @returns {Promise<string>} the record's text, for the next call's `previous`
 */
export async function recordBase(run, emulator, index, { previous = null, mountpoint, transfer } = {}) {
  const text = baseText(index);
  if (text === previous) return text;
  await files.writeDiskFile(run, emulator, {
    path: BASE_PATH, bytes: new TextEncoder().encode(text), mountpoint, transfer
  });
  return text;
}

/** A record's text: the same index always gives the same bytes. */
export function baseText(index) {
  const sorted = [...index].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({ version: 1, index: Object.fromEntries(sorted) });
}

/** A record read back, or null for none -- or one this code cannot read. */
function parseBase(bytes) {
  if (!bytes) return null;
  try {
    const record = JSON.parse(new TextDecoder().decode(bytes));
    if (!record || record.version !== 1 || !record.index || typeof record.index !== "object") return null;
    const index = new Map();
    for (const [path, id] of Object.entries(record.index)) {
      try { files.safePath(path); } catch { continue; }
      if (typeof id === "string") index.set(path, id);
    }
    return index;
  } catch {
    return null;
  }
}

/**
 * The file list one commit carries: everything indexed, changed files with
 * bytes, and the branch's foreign entries by reference.
 */
function fileList(upload, entries, prefix, foreign = []) {
  const changed = new Set(upload.map((write) => write.path));
  const list = [];
  for (const entry of foreign) {
    list.push({ path: entry.path, bytes: EMPTY, id: entry.id, skipUpload: true });
  }
  for (const [path, id] of entries) {
    if (changed.has(path)) continue;
    list.push({ path: prefix + path, bytes: EMPTY, id, skipUpload: true });
  }
  for (const write of upload) {
    list.push({
      path: prefix + write.path, bytes: write.bytes, id: write.id, replaces: write.replaces
    });
  }
  return list;
}

/**
 * The branch's ref, once the API admits what the failed update proved.
 *
 * The 422 said the head is not the commit this push parented on. A resolve
 * that still names it is therefore the read lagging a write, not the truth:
 * GitHub's ref reads are eventually consistent, and the write this lane
 * reads right after is its own tab's machine sync moments earlier. Ask again
 * until the answer changes; a real conflict changes on the first ask, so the
 * waiting is only ever spent on the consistency window. Bounded, because a
 * read that will not settle has to be handed back -- the replay's 422
 * decides then.
 */
async function settledRef(host, branch, used, attempts = 10, waitMs = 300) {
  for (let i = 0; ; i++) {
    const ref = await host.resolveRef(branch);
    if ((ref ? ref.commit : null) !== used || i >= attempts) return ref;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/**
 * Commit workspace changes to the branch.
 *
 * `writes` is what changed on the workspace side ({path, bytes} relative to
 * the project), `removes` is paths to delete, `index` is the same record
 * pull returns. Writes that hash to the id the index already has are not
 * changes; a call that changes nothing does no requests at all.
 *
 * The commit is built on the branch's project files as they stand (a
 * replacing host's tree is read for it), so another writer's edit or added
 * file is kept. The index returned is not that tree: it is this session's
 * view -- the caller's index with this push's writes and removals -- which is
 * what the disk the writes were read from now matches. The page records it on
 * the disk before the next machine sync (recordBase()), and the next boot's
 * pull reads that record to tell an edit made on the disk from one made on
 * the branch. Returning the branch's tree recorded another writer's files as
 * matched by a disk that never received them: the pull then kept the disk's
 * older copy of a web edit and took a web-added file for one deleted on the
 * disk, and the next project commit reverted the one and deleted the other.
 *
 * @param {import("../host/adapter.js").Host} host
 * @param {Object} options
 * @param {string} options.branch
 * @param {string} [options.prefix]
 * @param {Array<{path: string, bytes: Uint8Array}>} options.writes
 * @param {string[]} [options.removes]
 * @param {Map<string, string>} options.index
 * @param {string} [options.message]
 * @param {boolean} [options.retryOnConflict]
 * @returns {Promise<{commit: string|null, index: Map, files: number, requests: number}>}
 *   `index`: this session's view (above), not the branch's tree
 */
/**
 * `check`: a file this save would overwrite or remove is left alone when the
 * branch's copy is no longer the one this session started from (`index`) --
 * another tab, device or a web edit changed it since -- and named in the
 * answer's `conflicts` ({ path, base, theirs, ours }, blob ids, null for
 * none) instead of being sent; the other files commit as ever. Whole files
 * are what a save sends, so without it the later save of one file silently
 * replaced the earlier, which is why a session without the machine took the
 * machine's lease. A file whose branch copy already equals this save's is
 * neither sent nor a conflict. `force` names the paths sent regardless (the
 * user chose their copy). A replacing host reads the branch's project files
 * on every save anyway; a merging host reads them for the check alone, one
 * request, and only when asked. `requireBranch`: refuse rather than create a
 * branch that is not there (a session's, deleted under it, would otherwise
 * come back as project files without a machine).
 *
 * `merge` (with `check`): a file both sides changed is offered to it before
 * it is held back -- `merge({ path, base, theirs, bytes })`, the blob ids
 * and this save's bytes -- and bytes it answers are sent in its place, in
 * the same commit (textMerger() merges text line by line). The answer's
 * `merged` lists those ({ path, bytes, id }): the caller's copy must take
 * them, and the returned index already names them. A merge that answers
 * null leaves the file a conflict, as without one.
 */
export async function commit(host, {
  branch, prefix = PROJECT_PREFIX, writes = [], removes = [], index,
  message, retryOnConflict = true, check = false, force = [], requireBranch = false, merge = null
} = {}) {
  // The caller leaves these out (isTreePath()); one that slips through is
  // named here rather than sent, which the host answers with a 422 that
  // names no path.
  const refused = [...writes.map((write) => write.path), ...removes].filter((path) => !isTreePath(path));
  if (refused.length) {
    throw new Error(`${refused.slice(0, 3).map((p) => JSON.stringify(p)).join(", ")}` +
      `${refused.length > 3 ? ` and ${refused.length - 3} more` : ""} cannot be a path in a git tree`);
  }
  const upload = [];
  const entries = new Map(index);
  for (const write of writes) {
    const id = await blobId(write.bytes);
    if (entries.get(write.path) === id) continue;
    upload.push({ path: write.path, bytes: write.bytes, id, replaces: index.get(write.path) });
    entries.set(write.path, id);
  }
  // path -> the blob being deleted, for the paths the branch actually has.
  let removed = new Map();
  for (const path of removes) {
    if (index.has(path)) removed.set(path, index.get(path));
    entries.delete(path);
  }
  if (!(upload.length + removed.size)) return { commit: null, index, files: 0, requests: 0, conflicts: [], merged: [] };
  // What the disk matches once this lands; `entries` may become the
  // winner's tree on a merging host's replay below, this does not.
  const session = new Map(entries);
  const forced = new Set(force);

  let ref = await host.resolveRef(branch);
  if (!ref && requireBranch) throw new Error(`${branch} is not on the host any more`);
  for (let attempt = 0; ; attempt++) {
    // A replacing host's tree is exactly the files the commit names, so the
    // base must be the branch's project files as they stand -- not the
    // caller's index, which another writer may have moved since. The read is
    // the one the carry needed anyway; the machine lane's entries come from
    // the same answer.
    // GitHub's one-request commit applies the changes onto the head, so it
    // needs the tree only for the check; the REST path below reads it to carry.
    const viaGraphql = ref && graphqlCommits(host, upload);
    let carried = ref && replacesTree(host) && (!viaGraphql || check) ? await branchTree(host, ref, prefix) : null;

    // The check, against the branch's project files as they stand (above).
    let send = upload;
    let drop = removed;
    const conflicts = [];
    const merged = [];
    if (check) {
      const current = carried ? carried.project : ref ? await treeIndex(host, ref, prefix) : new Map();
      send = [];
      drop = new Map();
      for (const write of upload) {
        const theirs = current.get(write.path);
        if (theirs === write.id) continue;
        const base = index.get(write.path);
        if (theirs !== base && !forced.has(write.path)) {
          // Both sides changed a file both have: merged when the lines allow.
          const bytes = merge && base !== undefined && theirs !== undefined
            ? await merge({ path: write.path, base, theirs, bytes: write.bytes }) : null;
          if (!bytes) {
            conflicts.push({ path: write.path, base: base ?? null, theirs: theirs ?? null, ours: write.id });
            continue;
          }
          const id = await blobId(bytes);
          merged.push({ path: write.path, bytes, id });
          // A merge that comes out as their copy needs no commit for it.
          if (id === theirs) continue;
          // A copy, not the write: a replay merges the save's own bytes again.
          send.push({ path: write.path, bytes, id, replaces: theirs });
          continue;
        }
        // A merging host replaces the blob the branch has now.
        if (!replacesTree(host)) write.replaces = theirs;
        send.push(write);
      }
      for (const [path, base] of removed) {
        const theirs = current.get(path);
        if (theirs === undefined) continue;
        if (theirs !== base && !forced.has(path)) {
          conflicts.push({ path, base, theirs, ours: null });
          continue;
        }
        drop.set(path, theirs);
      }
    }
    // A file held back stays at what this session started from; a merged
    // one is what the caller's copy takes.
    const kept = new Map(session);
    for (const { path, id } of merged) kept.set(path, id);
    for (const conflict of conflicts) {
      if (conflict.base === null) kept.delete(conflict.path);
      else kept.set(conflict.path, conflict.base);
    }
    const changed = send.length + drop.size;
    if (!changed) return { commit: null, index: kept, files: 0, requests: 0, conflicts, merged };

    const text = message || `project: ${changed} file${changed === 1 ? "" : "s"} changed`;
    try {
      let committed = null;
      if (viaGraphql) {
        try {
          committed = await host.commitOnBranch({
            branch, expectedHead: ref.commit, message: text,
            files: send.map((write) => ({ path: prefix + write.path, bytes: write.bytes, id: write.id })),
            removed: [...drop.keys()].map((path) => prefix + path)
          });
        } catch (err) {
          // A moved head is the replay's below, and a rate limit is the
          // caller's to wait out. Anything else GraphQL refused goes the REST
          // way, which the head's compare-and-swap keeps safe even if the
          // refused request landed after all; a token or server without
          // GraphQL is not asked again this session.
          if (isLostRace(err) || err.name === "RateLimited") throw err;
          if ([401, 403, 404].includes(err.status) || (err.types || []).some((t) => /FORBIDDEN|INSUFFICIENT_SCOPES/.test(t))) {
            host.graphqlCommits = false;
          }
          if (replacesTree(host) && !carried) carried = await branchTree(host, ref, prefix);
        }
      }
      if (!committed) {
        const base = carried ? carried.project : new Map(entries);
        for (const write of send) base.set(write.path, write.id);
        for (const path of drop.keys()) base.delete(path);
        committed = await host.commit({
          branch, parent: ref ? ref.commit : null, branchExists: !!ref, message: text,
          files: fileList(send, base, prefix, carried ? carried.foreign : []),
          removed: [...drop].map(([path, id]) => ({ path: prefix + path, id }))
        });
      }
      // `parent`: the head this commit was made on, so a caller can tell a
      // branch that moved only by its own commit from one others moved.
      return {
        commit: committed.commit, parent: ref ? ref.commit : null, index: kept, files: changed,
        requests: committed.requests || 0, conflicts, merged
      };
    } catch (err) {
      const lost = isLostRace(err);
      if (!lost || !retryOnConflict || attempt > 0) throw err;

      // Someone moved the branch first, or our read of it had not caught up
      // with a write of our own. Either way the ref the replay uses must be
      // the one the retry parent is: the entries recomputed below describe
      // its tree, so a second resolve at the top of the retry could base them
      // on one commit and parent on another.
      ref = await settledRef(host, branch, ref ? ref.commit : null);

      // Their tree is the new base; this push's writes and removals replay
      // onto it, and paths neither side touched follow the base. Re-sending
      // the same changes makes the diff of what actually differs from the
      // new base, not from the stale one. A replacing host recomputes that
      // base at the top of the next attempt from the tree it reads there; a
      // merging host needs the actions' replaces flags and its removals
      // filtered to paths the winner still has.
      if (!replacesTree(host)) {
        const theirs = await treeIndex(host, ref, prefix);
        // A removal replays only where their tree still has the path, with
        // their blob id: the winner may have deleted it already.
        const replayed = new Map();
        for (const path of removed.keys()) {
          if (theirs.has(path)) replayed.set(path, theirs.get(path));
          theirs.delete(path);
        }
        removed = replayed;
        for (const write of upload) {
          write.replaces = theirs.get(write.path);
          theirs.set(write.path, write.id);
        }
        entries.clear();
        for (const [path, id] of theirs) entries.set(path, id);
      }
    }
  }
}

/**
 * The `merge` commit() takes: the base and the branch's copy read from the
 * host (two requests, only for a file both sides changed), and the three
 * merged line by line (src/tex/merge.js). Only UTF-8 text with no NUL is
 * merged; null for anything else and for lines both sides changed.
 */
export function textMerger(host) {
  return async ({ base, theirs, bytes }) => {
    const ours = mergeableText(bytes);
    if (ours === null) return null;
    const [baseBytes, theirBytes] = await Promise.all([host.readObject(base), host.readObject(theirs)]);
    const was = mergeableText(baseBytes);
    const now = mergeableText(theirBytes);
    if (was === null || now === null) return null;
    const result = merge3(was, ours, now);
    return result.clean ? new TextEncoder().encode(result.text) : null;
  };
}
