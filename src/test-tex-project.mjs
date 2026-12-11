// Tests for the project layer: readable sources on the machine's own branch.
//
// The bug this suite exists for was measured on a real branch. A project
// commit on GitHub listed only project/ paths, and GitHub builds a tree from
// exactly the files given -- so the commit deleted the machine's manifest and
// objects, and the branch stopped booting ("branch 19 ... is not a machine:
// there is no manifest.json in it"). The mirror is just as real: a machine
// commit that lists only its manifest and objects deletes every project file.
// Both lanes must carry the other's entries, and both are tested here against
// a host shaped like GitHub -- replacement, not merge -- because that is the
// host where forgetting costs the branch.
//
// The second real-host lesson, modelled below: GitHub's ref reads are
// eventually consistent, so a resolve moments after a push can answer with
// the head that push replaced. This lane reads right after its own tab's
// machine sync by design, so a project push parented on the stale head,
// failed the fast-forward check, and its single replay read the same stale
// value and failed too -- no project commit landed. The replay now polls
// (`settledRef`), and `staleReads` on the host makes resolveRef answer the
// pre-write head so the test would fail without the poll.
//
// Run with: node src/test-tex-project.mjs

import { commit, pull, MACHINE_MESSAGE, isBuildOutput, isTreePath, recordBase, baseText, newOnDisk, diskIndex, cleanable, BASE_PATH, textMerger, GRAPHQL_COMMIT_BYTES } from "./tex/project.js";
import { guestChanges } from "./tex/editing.js";
import { Machine } from "./core/machine.js";
import { MemoryDevice } from "./device/memory.js";
import { blobId, objectPath } from "./core/objectid.js";
import { Governor } from "./core/governor.js";
import * as manifestModule from "./core/manifest.js";
import { tar, untar } from "./tex/archive.js";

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
function same(name, actual, expected) {
  check(name, actual instanceof Uint8Array && expected instanceof Uint8Array &&
        actual.length === expected.length && actual.every((b, i) => b === expected[i]),
        `got ${actual && actual.length} bytes, want ${expected && expected.length}`);
}

const enc = new TextEncoder();

/**
 * A host shaped like GitHub: a commit's tree is exactly the files given, the
 * ref update is fast-forward-only, and skipUpload entries are named in the
 * tree without being uploaded. This is the shape that ate branch 19.
 */
class ReplacingHost {
  static get capabilities() {
    return { orphanCommit: true, casRef: true, batchCommit: false,
             replaceTree: true, maxBodyBytes: 1e9 };
  }

  constructor() {
    this.objects = new Map();
    this.trees = new Map();
    this.commits = new Map();
    this.branches = new Map();
    this.requestCount = 0;
    this.treeReads = 0;
    this.uploads = [];
    this.onRefUpdate = null;
    this.previousHeads = new Map();
    this.staleReads = 0;
    this._counter = 0;
  }

  _id(prefix) { return `${prefix}${++this._counter}`; }

  async resolveRef(branch) {
    // As GitHub spends: the ref, then the commit for its tree -- but a 404 on
    // the first ends it, which is the state a branch that is not there is in.
    let head = this.branches.get(branch);
    // GitHub's ref reads are eventually consistent: after a push, a read can
    // still answer the head the push replaced. A test opts in by preloading
    // staleReads, and each such read consumes one.
    if (head && this.staleReads > 0 && this.previousHeads.has(branch)) {
      this.staleReads--;
      head = this.previousHeads.get(branch);
    }
    this.requestCount += head ? 2 : 1;
    // The commit read that finds the tree carries the message too, on every
    // real host; boot's pull reads it to tell which lane wrote last.
    return head ? { commit: head, tree: this.commits.get(head).tree, message: this.commits.get(head).message } : null;
  }

  async readCommit(id) {
    this.requestCount++;
    const commit = this.commits.get(id);
    return { commit: id, tree: commit.tree, parents: commit.parents, message: commit.message };
  }

  async readTree(treeId) {
    this.requestCount++;
    this.treeReads++;
    return this.trees.get(treeId).map((entry) => ({ path: entry.path, id: entry.id, size: 0 }));
  }

  async readObject(id) {
    this.requestCount++;
    if (!this.objects.has(id)) throw new Error(`object ${id} not found`);
    return this.objects.get(id);
  }

  async commit({ branch, message, files, parent = null, orphan = false, branchExists }) {
    const before = this.requestCount;
    for (const file of files) {
      if (file.skipUpload) continue;
      this.requestCount++;
      this.uploads.push(file.path);
      this.objects.set(file.id, file.bytes);
    }
    this.requestCount++; // tree
    // As GitHub answers a tree with an empty, ".", ".." or ".git" component:
    // the whole tree is refused, and the message names no path.
    if (files.some((f) => f.path.split("/").some((part) => part === "" || part === "." || part === ".." ||
        /^\.git[. ]*$/i.test(part)))) {
      const err = new Error("POST /git/trees -> 422 tree.path contains a malformed path component");
      err.status = 422;
      throw err;
    }
    const treeId = this._id("tree");
    this.trees.set(treeId, files.map((f) => ({ path: f.path, id: f.id })));

    this.requestCount++; // commit
    const commitId = this._id("commit");
    this.commits.set(commitId, {
      tree: treeId, parents: orphan || !parent ? [] : [parent], message
    });

    this.requestCount++; // ref
    if (this.onRefUpdate) {
      const hook = this.onRefUpdate;
      this.onRefUpdate = null;
      await hook();
    }
    const current = this.branches.get(branch) || null;
    const existing = branchExists === undefined ? parent !== null : branchExists;
    // force:true is what an orphan commit sends past the fast-forward check.
    if (existing && !orphan && current !== parent) {
      const err = new Error("Update is not a fast forward");
      err.status = 422;
      throw err;
    }
    this.previousHeads.set(branch, current);
    this.branches.set(branch, commitId);
    return { commit: commitId, requests: this.requestCount - before };
  }

  /** Test helper: every path at a branch's head, sorted. */
  paths(branch) {
    const head = this.branches.get(branch);
    if (!head) return [];
    return this.trees.get(this.commits.get(head).tree)
      .map((entry) => entry.path).sort();
  }

  /** Test helper: the bytes a path's blob holds at a branch's head. */
  bytesAt(branch, path) {
    const head = this.branches.get(branch);
    const tree = this.trees.get(this.commits.get(head).tree);
    const entry = tree.find((e) => e.path === path);
    return entry ? this.objects.get(entry.id) : null;
  }
}

/**
 * A host shaped like GitLab and Forgejo: one batch request per commit, and
 * the commit merges into the branch's existing tree instead of replacing it.
 */
class MergingHost {
  static get capabilities() {
    return { orphanCommit: false, casRef: false, batchCommit: true,
             replaceTree: false, maxBodyBytes: 1e9 };
  }

  constructor() {
    this.objects = new Map();
    this.trees = new Map();
    this.branches = new Map();
    this.requestCount = 0;
    this.treeReads = 0;
    this.actions = [];
    this._counter = 0;
  }

  async resolveRef(branch) {
    this.requestCount++;
    const head = this.branches.get(branch);
    return head ? { commit: head, tree: head } : null;
  }

  async readTree(ref) {
    this.requestCount++;
    this.treeReads++;
    return [...(this.trees.get(ref) || new Map())]
      .map(([path, id]) => ({ path, id, size: 0 }));
  }

  async readObject(id) { this.requestCount++; return this.objects.get(id); }

  async commit({ branch, files, removed = [] }) {
    const before = this.requestCount;
    const toCommit = files.filter((file) => !file.skipUpload);
    this.requestCount++; // the one batch request
    const tree = new Map(this.trees.get(this.branches.get(branch)) || []);
    for (const file of toCommit) {
      this.objects.set(file.id, file.bytes);
      this.actions.push({ path: file.path, update: !!file.replaces });
      tree.set(file.path, file.id);
    }
    // The batch inherits the tree, so omission deletes nothing; a removal is
    // an explicit delete action, and both real hosts refuse one for a path
    // the branch does not have (GitLab 400, Forgejo 404).
    for (const file of removed) {
      if (!tree.has(file.path)) {
        throw Object.assign(new Error(`delete of a missing path: ${file.path}`), { status: 400 });
      }
      this.actions.push({ path: file.path, delete: true });
      tree.delete(file.path);
    }
    const commitId = `batch${++this._counter}`;
    this.trees.set(commitId, tree);
    this.branches.set(branch, commitId);
    return { commit: commitId, requests: this.requestCount - before };
  }

  paths(branch) {
    return [...(this.trees.get(this.branches.get(branch)) || new Map()).keys()].sort();
  }
}

/** The 9p side: a flat namespace in memory, like the emulator's share. */
function fakeEmulator() {
  const files = new Map();
  return {
    files,
    create_file: async (name, bytes) => { files.set(name, bytes); },
    read_file: async (name) => {
      if (!files.has(name)) throw new Error(`not in the share: ${name}`);
      return files.get(name);
    }
  };
}

/**
 * A guest whose disk is a Map. It plays the copy and delete commands the file
 * helpers send, so pull can be watched end to end without a virtual machine.
 */
function guestOnDisk(emulator) {
  const disk = new Map();
  const removed = [];
  const seen = [];
  const shareOf = (path) => path.slice(path.lastIndexOf("/") + 1);
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    seen.push(bare);
    // The file helpers quote every path -- project file names carry spaces --
    // and the guest's shell strips those quotes before cp or rm sees a word.
    // No name in these fixtures contains a literal quote, so removing them is
    // exactly what the real shell does.
    const plain = bare.replace(/'/g, "");
    // files.readMany(): the named files that are on the disk, tarred into the
    // share (busybox ran the same command; see that function).
    const out = plain.match(/^tar -c --no-recursion -f (\S+) -C (\S+) -T (\S+) 2>\/dev\/null; true$/);
    if (out) {
      const names = new TextDecoder().decode(emulator.files.get(shareOf(out[3]))).split("\n").filter(Boolean);
      const present = names.filter((name) => disk.has(`${out[2]}/${name}`));
      emulator.files.set(shareOf(out[1]), tar(present.map((name) => ({ path: name, bytes: disk.get(`${out[2]}/${name}`) }))));
      return "rc=0";
    }
    // files.apply(): its script, line by line -- the unpack and the deletions.
    const script = plain.match(/^sh (\S+) 2>&1$/);
    if (script) {
      for (const line of new TextDecoder().decode(emulator.files.get(shareOf(script[1]))).replace(/'/g, "").split("\n")) {
        const unpack = line.match(/^tar -x -m -o -f (\S+) -C (\S+)$/);
        if (unpack) for (const [path, bytes] of untar(emulator.files.get(shareOf(unpack[1])))) disk.set(`${unpack[2]}/${path}`, bytes);
        const gone = line.match(/^rm -f (\S+)$/);
        if (gone) { removed.push(gone[1]); disk.delete(gone[1]); }
      }
      return "rc=0";
    }
    const cp = plain.match(/^mkdir -p .+ && cp (\S+) (\S+) 2>&1$/);
    if (cp) {
      const share = cp[1].slice(cp[1].lastIndexOf("/") + 1);
      disk.set(cp[2], emulator.files.get(share));
      emulator.files.delete(share);
      return "rc=0";
    }
    const rm = plain.match(/^rm -f (\S+)( 2>&1)?$/);
    if (rm) {
      if (rm[1].includes("/project/")) {
        removed.push(rm[1]);
        disk.delete(rm[1]);
      }
      return "rc=0";
    }
    return "rc=0";
  };
  run.disk = disk;
  run.removed = removed;
  run.seen = seen;
  return run;
}

const MANIFEST = manifestModule.MANIFEST_PATH;
const MANIFEST_BYTES = enc.encode('{"version":4,"sync":1,"chunks":{}}');
const OBJECT_BYTES = enc.encode("a chunk of the disk, in a test");

/** Seed a branch with the two files a machine commit would leave. */
async function seedMachine(host, branch) {
  const manifestId = await blobId(MANIFEST_BYTES);
  const objectId = await blobId(OBJECT_BYTES);
  await host.commit({
    branch, message: "create machine", parent: null, branchExists: false,
    files: [
      { path: MANIFEST, bytes: MANIFEST_BYTES, id: manifestId },
      { path: objectPath(objectId), bytes: OBJECT_BYTES, id: objectId }
    ]
  });
  return { manifestId, objectId };
}

// --------------------------------------------- what counts as build output

console.log("\nwhat counts as a compile's output");
{
  eq("a source is not", isBuildOutput("main.tex"), false);
  eq("a bibliography is not", isBuildOutput("refs.bib"), false);
  eq("a class file is not", isBuildOutput("altacv.cls"), false);
  // The workspace scan now reaches the lane, so package outputs must be named.
  eq("a theorem list is", isBuildOutput("main.thm"), true);
  eq("a glossary output is", isBuildOutput("main.gls"), true);
  eq("biblatex's bibtex-backend file is", isBuildOutput("main-blx.bib"), true);
  eq("but an ordinary bibliography is still not", isBuildOutput("refs-blx-notes.bib"), false);
  eq("a hand-written glossary style is not", isBuildOutput("custom.ist"), false);
  eq("a PDF is not, because publishing is a decision", isBuildOutput("main.pdf"), false);
  eq("a log is", isBuildOutput("main.log"), true);
  eq("a fls is", isBuildOutput("main.fls"), true);
  eq("an fdb_latexmk is", isBuildOutput("main.fdb_latexmk"), true);
  // The two the last-dot match missed: their final extensions are .gz and
  // .xml, so only the compound suffix in the set can catch them.
  eq("a synctex.gz is", isBuildOutput("Prasad_Patil_Resume_altacv.synctex.gz"), true);
  eq("a run.xml is", isBuildOutput("main.run.xml"), true);
  eq("case does not save it", isBuildOutput("MAIN.SYNCTEX.GZ"), true);
}

// ------------------------------- the regression: a project commit keeps the machine

console.log("\na project commit on GitHub keeps the machine's files");
{
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "19");

  const index = new Map();
  const tex = enc.encode("\\documentclass{article}\n");
  const before = host.requestCount;
  const result = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: tex }], index
  });

  eq("the tree still names the manifest, the object and the new file",
     host.paths("19"), [MANIFEST, objectPath(objectId), "project/main.tex"].sort());
  same("the manifest is the same bytes", host.bytesAt("19", MANIFEST), MANIFEST_BYTES);
  same("so is the object", host.bytesAt("19", objectPath(objectId)), OBJECT_BYTES);
  same("and the new file is on the branch", host.bytesAt("19", "project/main.tex"), tex);
  eq("the index names the file's blob", result.index.get("main.tex"), await blobId(tex));
  eq("the commit itself cost a blob, a tree, a commit and a ref", result.requests, 4);
  eq("resolving the branch and reading its tree is what the carry adds",
     host.requestCount - before, 7);
}

// ------------------------------ a cloned repository's .git/ in the workspace

console.log("\na cloned repository's .git/ stays off the branch");
{
  // Branches 49-51 of a real repository never got a project/: the workspace
  // held a cloned resume repository, .git/ and all, the branch's first
  // project commit sent the whole workspace, and GitHub refused every retry
  // with "tree.path contains a malformed path component".
  eq("a source is a tree path", isTreePath("main.tex"), true);
  eq("so is one in a folder", isTreePath("source/beamerthememetropolis.dtx"), true);
  eq("and a dotfile beside .git", isTreePath(".gitignore"), true);
  eq("and .github/", isTreePath(".github/workflows/docker-image.yml"), true);
  eq("a file in .git/ is not", isTreePath(".git/config"), false);
  eq("nor in a nested repository's", isTreePath("vendor/lib/.git/HEAD"), false);
  eq("in any case", isTreePath(".GIT/config"), false);
  eq("nor what Windows and macOS read as .git", isTreePath(".git. /config"), false);
  eq("a . component is not", isTreePath("a/./b.tex"), false);
  eq("nor a .. one", isTreePath("a/../b.tex"), false);
  eq("nor an empty one", isTreePath("a//b.tex"), false);

  // The fake refuses as GitHub does, so the lane's filter is what the
  // commit below depends on.
  const host = new ReplacingHost();
  await seedMachine(host, "51");
  let refusedByHost = null;
  try {
    await host.commit({ branch: "51", message: "x", parent: host.branches.get("51"),
      files: [{ path: "project/.git/config", bytes: enc.encode("[core]"), id: "x" }] });
  } catch (err) { refusedByHost = err; }
  check("GitHub refuses a .git path in a tree", refusedByHost && refusedByHost.status === 422,
        refusedByHost && refusedByHost.message);

  // A path that slips past the filter is named before any request.
  const before = host.requestCount;
  let named = null;
  try {
    await commit(host, { branch: "51", index: new Map(), writes: [
      { path: "main.tex", bytes: enc.encode("\\documentclass{article}\n") },
      { path: ".git/config", bytes: enc.encode("[core]\n") }
    ] });
  } catch (err) { named = err; }
  check("commit() refuses a path no tree can hold", !!named);
  check("naming it", named && named.message.includes('".git/config"'), named && named.message);
  eq("before it spends a request", host.requestCount - before, 0);

  // The workspace scan does not owe the lane a look at .git/, so neither a
  // compile's rescan nor boot's newOnDisk() marks it dirty.
  const scan = new Map([
    ["main.tex", "1 a"], [".gitignore", "1 a"], [".git/config", "1 a"], [".git/objects/pack/p.pack", "9 a"]
  ]);
  eq("guestChanges leaves .git/ out of what changed",
     guestChanges(new Map(), scan, { index: new Map() }).changed, [".gitignore", "main.tex"]);

  // And what the lane does send lands, beside the machine's files.
  const sent = [...scan.keys()].filter(isTreePath);
  const result = await commit(host, { branch: "51", index: new Map(),
    writes: sent.map((path) => ({ path, bytes: enc.encode(path) })) });
  check("the rest of the workspace commits", !!result.commit);
  eq("and the branch's project/ is exactly it",
     host.paths("51").filter((p) => p.startsWith("project/")), ["project/.gitignore", "project/main.tex"]);
}

// ------------------------------------- carrying unchanged files by reference

console.log("\na second save carries every other path by reference");
{
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "19");
  const seeded = host.uploads.length;

  const v1 = enc.encode("first version\n");
  const first = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map()
  });
  const v2 = enc.encode("second version\n");
  const second = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v2 }], index: first.index
  });

  eq("a save uploads the changed file and nothing else",
     host.uploads.slice(seeded), ["project/main.tex", "project/main.tex"]);
  check("no machine bytes travel on a save",
        host.uploads.slice(seeded).every((path) => path.startsWith("project/")));
  eq("the second commit is still a blob, a tree, a commit and a ref", second.requests, 4);
  same("the branch holds the newer bytes", host.bytesAt("19", "project/main.tex"), v2);
  eq("and the tree is complete every time",
     host.paths("19"), [MANIFEST, objectPath(objectId), "project/main.tex"].sort());

  const dropped = await commit(host, {
    branch: "19", writes: [], removes: ["main.tex"], index: second.index
  });
  eq("a removal is a change", dropped.files, 1);
  eq("and the branch keeps only the machine's files",
     host.paths("19"), [MANIFEST, objectPath(objectId)].sort());
  eq("the index no longer names the removed path", dropped.index.has("main.tex"), false);
}

// ------------------------------------------------- replaying onto the winner

console.log("\na losing writer replays onto the winner's tree");
{
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "19");
  const v1 = enc.encode("first version\n");
  const first = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map()
  });

  // A second writer lands between our read and our reference update -- the
  // race the fast-forward check exists to catch.
  const bib = enc.encode("@article{someone}\n");
  const bibId = await blobId(bib);
  host.onRefUpdate = () => {
    const head = host.branches.get("19");
    const theirs = host.trees.get(host.commits.get(head).tree)
      .map((entry) => ({ path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true }));
    theirs.push({ path: "project/refs.bib", bytes: bib, id: bibId });
    return host.commit({
      branch: "19", message: "their save", parent: head, branchExists: true, files: theirs
    });
  };

  const commitsBefore = host.commits.size;
  const v2 = enc.encode("second version\n");
  const result = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v2 }], index: first.index
  });

  eq("the rejected attempt, their commit and the retry", host.commits.size - commitsBefore, 3);
  eq("the winner's file is still there",
     host.paths("19"), [MANIFEST, objectPath(objectId), "project/main.tex", "project/refs.bib"].sort());
  same("the winner's bytes are intact", host.bytesAt("19", "project/refs.bib"), bib);
  same("and ours landed on top", host.bytesAt("19", "project/main.tex"), v2);
  // The index is what this session's disk matches, which is the disk's
  // record at the next sync: their file is on the branch, not on this disk,
  // and claiming it made the next boot take it for one deleted here.
  check("the index does not claim their file, which this disk never got", !result.index.has("refs.bib"));
  eq("and records our change", result.index.get("main.tex"), await blobId(v2));
}

// The project's conflict detection used to read the lost-race spellings itself
// and only know a 422 and "not a fast forward"; the machine's isLostRace() is
// the one list of host spellings, so a refusal on a host whose lock is the git
// ref lock -- Forgejo's 403 PushRejected -- has to ride the same replay.
console.log("\na losing writer on a ref-locked host replays through the shared lost-race test");
{
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "19");
  const bib = enc.encode("@article{someone}\n");
  const bibId = await blobId(bib);
  const v1 = enc.encode("first version\n");
  const first = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map()
  });

  host.onRefUpdate = () => {
    const head = host.branches.get("19");
    const theirs = host.trees.get(host.commits.get(head).tree)
      .map((entry) => ({ path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true }));
    theirs.push({ path: "project/refs.bib", bytes: bib, id: bibId });
    return host.commit({
      branch: "19", message: "their save", parent: head, branchExists: true, files: theirs
    }).then(() => {
      const err = new Error(
        `POST /repos/o/r/contents -> 403 PushRejected Error: exit status 1 - remote: error: ` +
        `cannot lock ref 'refs/heads/19': is at abcdef123456 but expected abcdef987654`);
      err.status = 403;
      throw err;
    });
  };

  const commitsBefore = host.commits.size;
  const v2 = enc.encode("second version\n");
  const result = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v2 }], index: first.index
  });

  eq("the rejected attempt, their commit and the retry", host.commits.size - commitsBefore, 3);
  eq("the winner's file is still there",
     host.paths("19"), [MANIFEST, objectPath(objectId), "project/main.tex", "project/refs.bib"].sort());
  same("the winner's bytes are intact", host.bytesAt("19", "project/refs.bib"), bib);
  same("and ours landed on top", host.bytesAt("19", "project/main.tex"), v2);
  check("the index does not claim their file, which this disk never got", !result.index.has("refs.bib"));
  eq("and records our change", result.index.get("main.tex"), await blobId(v2));
}

// ------------------------------- a save after the branch moved underneath

console.log("\na save that starts after the branch moved keeps the winner's files");
{
  // The replay above catches a writer that lands *during* the ref update, so
  // the 422 forces a re-read. This is the other shape: the branch moved
  // before this save even resolved it -- a GitHub web edit, a merge, another
  // device -- so the ref update fast-forwards and no conflict path runs. The
  // commit must still carry the branch's project files, not this tab's
  // memory of them, or the web edit is reverted and a web-added file is
  // deleted by a commit that reports success.
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "19");
  const v1 = enc.encode("first version\n");
  const first = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map()
  });

  const head = host.branches.get("19");
  const theirs = host.trees.get(host.commits.get(head).tree).map((entry) => ({
    path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true
  }));
  const web = enc.encode("edited in the browser\n");
  const webId = await blobId(web);
  const appendix = enc.encode("\\section{Appendix}\n");
  const appendixId = await blobId(appendix);
  const main = theirs.find((entry) => entry.path === "project/main.tex");
  main.bytes = web;
  main.id = webId;
  main.skipUpload = false;
  theirs.push({ path: "project/appendix.tex", bytes: appendix, id: appendixId });
  const webCommit = await host.commit({
    branch: "19", message: "web edit", parent: head, branchExists: true, files: theirs
  });

  // This tab's index is from before the web edit; it edits a different file.
  const notes = enc.encode("our notes\n");
  const before = host.requestCount;
  const result = await commit(host, {
    branch: "19", writes: [{ path: "notes.tex", bytes: notes }], index: first.index
  });
  eq("the commit still costs its resolve, carry read, blob and three writes",
     host.requestCount - before, 7);

  same("the browser's edit is still what the branch holds",
       host.bytesAt("19", "project/main.tex"), web);
  check("the browser's added file is still there",
        host.paths("19").includes("project/appendix.tex"));
  same("our file landed", host.bytesAt("19", "project/notes.tex"), notes);
  eq("the returned index is this session's: its own main.tex, no appendix, and our file",
     [result.index.get("main.tex"), result.index.get("appendix.tex"), result.index.get("notes.tex")],
     [first.index.get("main.tex"), undefined, await blobId(notes)]);
  eq("and the machine's files are still carried",
     host.paths("19").filter((path) => !path.startsWith("project/")).sort(),
     [MANIFEST, objectPath(objectId)].sort());
  eq("the commit parents on the web edit",
     host.commits.get(result.commit).parents, [webCommit.commit]);
}

console.log("\nthe next boot after such a save pulls the winner's files instead of reverting them");
{
  // The index a save returns is recorded on the disk before the next machine
  // sync (recordBase()), and the next boot's pull reads that record to tell
  // a disk edit from a branch edit. Returned as the branch's tree, it claimed
  // the web edit and the web-added file for a disk that never received them:
  // the pull kept the disk's older main.tex and took appendix.tex for one
  // deleted on the disk, so the next project commit reverted the web edit
  // and deleted the appendix.
  const host = new ReplacingHost();
  await seedMachine(host, "19");
  const emulator = fakeEmulator();
  const guest = guestOnDisk(emulator);
  const v1 = enc.encode("first version\n");
  const first = await commit(host, { branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map() });
  guest.disk.set("/disk/project/main.tex", v1);

  const head = host.branches.get("19");
  const files = host.trees.get(host.commits.get(head).tree)
    .map((entry) => ({ path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true }));
  const web = enc.encode("edited in the browser\n");
  const edited = files.find((entry) => entry.path === "project/main.tex");
  Object.assign(edited, { bytes: web, id: await blobId(web), skipUpload: false });
  const appendix = enc.encode("\\section{Appendix}\n");
  files.push({ path: "project/appendix.tex", bytes: appendix, id: await blobId(appendix) });
  await host.commit({ branch: "19", message: "web edit", parent: head, branchExists: true, files });

  const notes = enc.encode("our notes\n");
  guest.disk.set("/disk/project/notes.tex", notes);
  const saved = await commit(host, { branch: "19", writes: [{ path: "notes.tex", bytes: notes }], index: first.index });
  // The page's next machine sync: the record first, then the machine commit.
  await recordBase(guest, emulator, saved.index);
  const h2 = host.branches.get("19");
  await host.commit({
    branch: "19", message: "sync 2: 3 chunks", parent: h2, branchExists: true,
    files: host.trees.get(host.commits.get(h2).tree)
      .map((entry) => ({ path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true }))
  });

  const ref = await host.resolveRef("19");
  const pulled = await pull(guest, emulator, host, { branch: "19", attached: { ref, entries: await host.readTree(ref.tree) } });
  eq("the boot pulls the web edit and the web-added file", [...pulled.applied].sort(), ["appendix.tex", "main.tex"]);
  eq("and owes nothing back to the branch", pulled.kept, []);
  same("the disk has the web edit", guest.disk.get("/disk/project/main.tex"), web);
  same("and the appendix", guest.disk.get("/disk/project/appendix.tex"), appendix);
  same("and keeps our notes", guest.disk.get("/disk/project/notes.tex"), notes);
}

console.log("\nan edit pushed but never written to the disk is pulled at the next boot, not reverted");
{
  // A save queued behind a compile fails to write; the page keeps the bytes
  // (editing.js PendingSaves) and the project lane pushes them. The disk
  // still holds the older text. Recorded with the index's id, the next boot
  // took the disk's older copy for an edit made there and owed it back over
  // the pushed one. diskIndex() records what the disk really holds.
  const host = new ReplacingHost();
  await seedMachine(host, "19");
  const v1 = enc.encode("before the failed save\n");
  const first = await commit(host, { branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map() });
  const v2 = enc.encode("the edit only the page held\n");
  const pushed = await commit(host, { branch: "19", writes: [{ path: "main.tex", bytes: v2 }], index: first.index });

  const recordWith = async (index) => {
    const emulator = fakeEmulator();
    const guest = guestOnDisk(emulator);
    guest.disk.set("/disk/project/main.tex", v1);           // the write that failed
    await recordBase(guest, emulator, index);
    const ref = await host.resolveRef("19");
    const machineHead = await host.commit({
      branch: "19", message: "sync 2: 3 chunks", parent: ref.commit, branchExists: true,
      files: (await host.readTree(ref.tree)).map((e) => ({ path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }))
    });
    const head = await host.resolveRef("19");
    const pulled = await pull(guest, emulator, host, { branch: "19", attached: { ref: head, entries: await host.readTree(head.tree) } });
    return { pulled, disk: guest.disk.get("/disk/project/main.tex"), machineHead };
  };

  const plain = await recordWith(pushed.index);
  eq("recorded with the index's id, the boot owes the disk's older text back", plain.pulled.kept, ["main.tex"]);

  const recorded = await diskIndex(pushed.index, new Map([["main.tex", v1]]));
  eq("diskIndex records what the disk holds", recorded.get("main.tex"), await blobId(v1));
  const fixed = await recordWith(recorded);
  eq("so the boot pulls the pushed edit", fixed.pulled.applied, ["main.tex"]);
  eq("and owes nothing back", fixed.pulled.kept, []);
  same("the disk ends with the edit", fixed.disk, v2);

  const absent = await diskIndex(new Map([["a.tex", "1"], ["b.tex", "2"]]), new Map([["b.tex", null]]));
  eq("a path the disk lacks is left out of the record", [...absent.keys()], ["a.tex"]);
}

// --------------------------------------------- a read that lags a write

console.log("\na ref read that lags a write is polled out, not replayed into");
{
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "19");
  const v1 = enc.encode("first version\n");
  const first = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v1 }], index: new Map()
  });

  // A push lands -- in the incident this was the machine lane in the same
  // sync -- and then the next push's reads lag it: every resolve still
  // answers the pre-write head, for longer than the old replay's reads (the
  // attempt's, the replay's, and the retry's). The poll is what walks
  // through the lag instead of parenting into it.
  const bib = enc.encode("@article{someone}\n");
  const second = await commit(host, {
    branch: "19", writes: [{ path: "refs.bib", bytes: bib }], index: first.index
  });
  host.staleReads = 3;

  const commitsBefore = host.commits.size;
  const v2 = enc.encode("second version\n");
  const result = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: v2 }], index: second.index
  });

  eq("the stale attempt and the retry", host.commits.size - commitsBefore, 2);
  eq("the poll consumed every stale answer", host.staleReads, 0);
  eq("the retry parented on the head the poll settled on",
     host.commits.get(result.commit).parents, [second.commit]);
  same("the write that moved the head survives", host.bytesAt("19", "project/refs.bib"), bib);
  same("and ours landed on top of it", host.bytesAt("19", "project/main.tex"), v2);
  eq("the machine's files are still carried",
     host.paths("19").includes(MANIFEST) && host.paths("19").includes(objectPath(objectId)), true);
}

// ---------------------------------------------------- the batch-commit hosts

console.log("\na batch host merges, and needs no tree read");
{
  const host = new MergingHost();
  await seedMachine(host, "19");
  const reads = host.treeReads;
  host.actions = [];

  const tex = enc.encode("\\documentclass{book}\n");
  const result = await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: tex }], index: new Map()
  });

  eq("no tree read for entries the host inherits anyway", host.treeReads, reads);
  eq("only the changed file is sent", host.actions, [{ path: "project/main.tex", update: false }]);
  eq("the commit is the single batch request", result.requests, 1);
  eq("and the machine's manifest was never asked for again",
     host.paths("19"), [MANIFEST, objectPath(await blobId(OBJECT_BYTES)), "project/main.tex"].sort());

  // A deletion on a batch host. The commit inherits the tree, so leaving the
  // path out deleted nothing: the file stayed on the branch and the next
  // boot's pull wrote it back into the workspace.
  host.actions = [];
  const before = host.requestCount;
  const dropped = await commit(host, {
    branch: "19", writes: [], removes: ["main.tex"], index: result.index
  });
  eq("a removal on a batch host is an explicit delete action", host.actions,
     [{ path: "project/main.tex", delete: true }]);
  eq("the file is gone from the branch", host.paths("19"),
     [MANIFEST, objectPath(await blobId(OBJECT_BYTES))].sort());
  eq("still one batch request, after the one resolve", host.requestCount - before, 2);
  eq("and the index forgets it", dropped.index.has("main.tex"), false);
}

console.log("\nremoving a path the branch never had");
{
  // A file created and deleted between two syncs never reached the branch.
  // Both batch hosts refuse to delete a missing path, and on any host it is
  // no change worth a commit.
  for (const host of [new ReplacingHost(), new MergingHost()]) {
    await seedMachine(host, "19");
    const kind = host.constructor.name;
    const before = host.requestCount;
    const result = await commit(host, {
      branch: "19", writes: [], removes: ["scratch.tex"], index: new Map()
    });
    eq(`${kind}: no commit`, result.commit, null);
    eq(`${kind}: and no requests`, host.requestCount - before, 0);
  }
}

// --------------------------------------------------- pull, the read direction

console.log("\npull: the branch is the source of truth");
{
  const host = new ReplacingHost();
  const emulator = fakeEmulator();
  const guest = guestOnDisk(emulator);
  const a = enc.encode("chapter one\n");
  const b = enc.encode("chapter two\n");
  await commit(host, {
    branch: "19", index: new Map(),
    writes: [{ path: "a.tex", bytes: a }, { path: "b.tex", bytes: b }]
  });

  const pulled = await pull(guest, emulator, host, { branch: "19" });
  eq("everything the tree names is applied", [...pulled.applied].sort(), ["a.tex", "b.tex"]);
  same("the bytes landed on the disk", guest.disk.get("/disk/project/a.tex"), a);
  eq("the index is the tree's", pulled.index.get("b.tex"), await blobId(b));
  // What the page opens while the guest is busy (editing.js FileCopies).
  same("the pull hands back what each file now holds, written", pulled.copies.get("a.tex"), a);
  eq("for every file it read", [...pulled.copies.keys()].sort(), ["a.tex", "b.tex"]);

  const b2 = enc.encode("chapter two, revised\n");
  const updated = await commit(host, {
    branch: "19", writes: [{ path: "b.tex", bytes: b2 }], index: pulled.index
  });
  const second = await pull(guest, emulator, host, { branch: "19", have: updated.index });
  eq("a file whose id is already known is not fetched", second.applied, []);
  eq("nothing was deleted", second.removed, []);

  // Boot reads a branch's ref and tree to find the machine's manifest; handing
  // those same reads to the pull is the difference between one tree read and
  // two on every boot of an existing machine.
  const peekedRef = await host.resolveRef("19");
  const peekedEntries = await host.readTree(peekedRef.tree);
  const before = host.requestCount;
  const attached = await pull(guest, emulator, host, {
    branch: "19", have: updated.index, attached: { ref: peekedRef, entries: peekedEntries }
  });
  eq("an attached pull spends no requests of its own", host.requestCount - before, 0);
  eq("and names the head it was handed", attached.head, peekedRef.commit);
  eq("indexing what it was handed", [...attached.index.keys()].sort(), ["a.tex", "b.tex"]);
  eq("with nothing left to apply", attached.applied, []);

  const withStale = new Map(updated.index);
  withStale.set("c.tex", await blobId(enc.encode("gone\n")));
  const third = await pull(guest, emulator, host, { branch: "19", have: withStale });
  eq("a tracked path the tree no longer names is removed", third.removed, ["c.tex"]);
  eq("and the delete went through the guest", guest.removed, ["/disk/project/c.tex"]);
}

console.log("\npull at boot: when the machine lane wrote last, the disk is the newer copy");
{
  // The timeline that lost an edit: a full sync commits the machine lane --
  // whose disk holds the edit -- and its project commit then fails (a dropped
  // connection), and the tab closes before the retry. project/ is a version
  // behind the disk. The next boot used to overwrite the disk with it.
  const host = new ReplacingHost();
  const emulator = fakeEmulator();
  const guest = guestOnDisk(emulator);
  const v1 = enc.encode("\\documentclass{article} first\n");
  const v2 = enc.encode("\\documentclass{article} the edit\n");
  const chapter = enc.encode("a chapter\n");
  const projectCommit = await commit(host, {
    branch: "21", index: new Map(),
    writes: [{ path: "main.tex", bytes: v1 }, { path: "ch.tex", bytes: chapter }]
  });
  // The machine lane's commit carries project/ as it found it.
  const carried = (await host.readTree((await host.resolveRef("21")).tree)).map((e) => ({ path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }));
  const manifestId = await blobId(MANIFEST_BYTES);
  await host.commit({
    branch: "21", message: "sync 2: 3 chunks", parent: projectCommit.commit, branchExists: true,
    files: [...carried, { path: MANIFEST, bytes: MANIFEST_BYTES, id: manifestId }]
  });
  guest.disk.set("/disk/project/main.tex", v2);          // the edit, on the disk the machine committed
  // ch.tex was deleted in the terminal before that sync: absent from the disk.
  const ref = await host.resolveRef("21");
  eq("the head is the machine lane's", ref.message, "sync 2: 3 chunks");
  const attached = { ref, entries: await host.readTree(ref.tree) };

  const before = host.requestCount;
  const steps = [];
  const pulled = await pull(guest, emulator, host, { branch: "21", attached, onStep: (e) => steps.push(e) });
  same("the disk keeps the edit", guest.disk.get("/disk/project/main.tex"), v2);
  check("and the deletion", !guest.disk.has("/disk/project/ch.tex"));
  eq("both are handed back as kept, for the project lane to commit", [...pulled.kept].sort(), ["ch.tex", "main.tex"]);
  eq("nothing is applied over them", pulled.applied, []);
  same("the copy handed back is the disk's kept edit, not the tree's", pulled.copies.get("main.tex"), v2);
  check("and a file the disk lacks has none", !pulled.copies.has("ch.tex"));
  eq("and nothing is fetched to do it", host.requestCount - before, 0);
  eq("a step names each", steps.filter((e) => e.type === "pull-kept").map((e) => e.path).sort(), ["ch.tex", "main.tex"]);
  eq("the index is still the tree's, so the next commit sees what changed", pulled.index.get("main.tex"), await blobId(v1));

  // The project lane writes last: project/ is the newer, and the tree wins.
  const later = await commit(host, { branch: "21", index: pulled.index, writes: [{ path: "main.tex", bytes: enc.encode("newer still\n") }] });
  const ref2 = await host.resolveRef("21");
  check("now the head is a project commit", /^project:/.test(ref2.message), ref2.message);
  const again = await pull(guest, emulator, host, { branch: "21", attached: { ref: ref2, entries: await host.readTree(ref2.tree) } });
  eq("a project head puts the tree's files on the disk, as it always did", [...again.applied].sort(), ["ch.tex", "main.tex"]);
  eq("and keeps nothing", again.kept, []);
  same("main.tex is the project lane's", guest.disk.get("/disk/project/main.tex"), enc.encode("newer still\n"));
  check("ch.tex is back", !!guest.disk.get("/disk/project/ch.tex"));
  check("(the later commit landed)", !!later.commit);

  // A host that does not say what the head's message is gets the old rule.
  guest.disk.set("/disk/project/main.tex", v2);
  const quiet = { ref: { commit: ref.commit, tree: ref.tree }, entries: attached.entries };
  const old = await pull(guest, emulator, host, { branch: "21", attached: quiet });
  eq("without a message the tree wins", [old.applied.includes("main.tex"), old.kept], [true, []]);
}

console.log("\npull at boot: the disk's record tells an edit made here from one made on the branch");
{
  // Every head that was not a project commit used to count as the machine
  // lane's, so the disk was taken as the newer copy -- and a GitHub web edit,
  // or this tab's idle sync carrying one, then had the disk's older copy kept
  // and committed over it. The record the page writes just before each
  // machine capture (recordBase) is the base that tells the two apart.
  const DISK = "/disk/project/";
  const RECORD = `/disk/${BASE_PATH}`;
  const manifestId = await blobId(MANIFEST_BYTES);
  const v1 = enc.encode("main, as committed\n");
  const ch1 = enc.encode("a chapter, as committed\n");
  const appendix = enc.encode("an appendix\n");
  const web = enc.encode("main, as edited on github.com\n");
  const mainHere = enc.encode("main, as edited in this tab\n");
  const chHere = enc.encode("a chapter, as edited in this tab\n");
  const headOf = async (host) => {
    const ref = await host.resolveRef("22");
    return { ref, entries: await host.readTree(ref.tree) };
  };
  // A commit over the branch as it stands, with some project files replaced
  // (bytes) or removed (null): a web edit, or the machine lane carrying the
  // project as it found it.
  const commitOver = async (host, message, changes = new Map()) => {
    const { ref, entries } = await headOf(host);
    const files = entries
      .filter((e) => e.path !== MANIFEST && !changes.has(e.path.slice("project/".length)))
      .map((e) => ({ path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }));
    for (const [path, bytes] of changes) {
      if (bytes) files.push({ path: `project/${path}`, bytes, id: await blobId(bytes) });
    }
    files.push({ path: MANIFEST, bytes: MANIFEST_BYTES, id: manifestId });
    await host.commit({ branch: "22", message, parent: ref.commit, branchExists: true, files });
  };
  // The session before: a project commit, the record the page writes before
  // the machine sync, and that sync, which captured the disk as it stood.
  const session = async () => {
    const host = new ReplacingHost();
    const emulator = fakeEmulator();
    const guest = guestOnDisk(emulator);
    const writes = [{ path: "main.tex", bytes: v1 }, { path: "ch.tex", bytes: ch1 }, { path: "appendix.tex", bytes: appendix }];
    const committed = await commit(host, { branch: "22", index: new Map(), writes });
    for (const { path, bytes } of writes) guest.disk.set(DISK + path, bytes);
    const recorded = await recordBase(guest, emulator, committed.index);
    await commitOver(host, "sync 2: 4 chunks");
    return { host, emulator, guest, recorded, index: committed.index };
  };

  {
    const { host, emulator, guest, recorded, index } = await session();
    eq("the record lands outside the project, as the index's text", new TextDecoder().decode(guest.disk.get(RECORD)), baseText(index));
    eq("and is that text", recorded, baseText(index));
    // A disk captured before records were kept: the head's message decides,
    // and a web edit's is not the machine lane's.
    guest.disk.delete(RECORD);
    await commitOver(host, "Update main.tex", new Map([["main.tex", web]]));
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    same("no record: a web edit at the head reaches the disk", guest.disk.get(DISK + "main.tex"), web);
    eq("and the disk's older copy is not kept against it", pulled.kept, []);
    eq("the pull reports no record", pulled.base, null);
  }
  {
    const { host, emulator, guest, recorded, index } = await session();
    await commitOver(host, "Update main.tex", new Map([["main.tex", web]]));
    // This tab never saw the web edit. Its next machine sync records the
    // same index (no write) and carries the web edit's tree, as the machine
    // lane does; the disk it captures has the tab's own edit of ch.tex.
    guest.disk.set(DISK + "ch.tex", chHere);
    const before = guest.seen.length;
    eq("a record that says the same is not written again",
       await recordBase(guest, emulator, index, { previous: recorded }), recorded);
    eq("(no guest command for it)", guest.seen.length - before, 0);
    await commitOver(host, "autosave");
    const mark = guest.seen.length;
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    same("under the machine lane's head, the web edit reaches the disk", guest.disk.get(DISK + "main.tex"), web);
    same("and the disk's own edit is kept", guest.disk.get(DISK + "ch.tex"), chHere);
    eq("kept: only the disk's edit", pulled.kept, ["ch.tex"]);
    eq("applied: only the web edit", pulled.applied, ["main.tex"]);
    eq("no conflict", pulled.conflicts, []);
    eq("the record is read in the files' own command: one read, one write",
       guest.seen.slice(mark).filter((c) => !c.startsWith("rm -f '/mnt/")).length, 2);
  }
  {
    const { host, emulator, guest } = await session();
    await commitOver(host, "Update main.tex", new Map([["main.tex", web]]));
    guest.disk.set(DISK + "main.tex", mainHere);
    await commitOver(host, "autosave");
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    same("changed on both sides: the disk's copy stays (the branch's is in its history)",
         guest.disk.get(DISK + "main.tex"), mainHere);
    eq("kept, for the next commit", pulled.kept, ["main.tex"]);
    eq("and named a conflict", pulled.conflicts, ["main.tex"]);
  }
  {
    const { host, emulator, guest } = await session();
    await commitOver(host, "Update main.tex", new Map([["main.tex", web]]));
    guest.disk.delete(DISK + "main.tex");
    await commitOver(host, "autosave");
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    same("deleted here and edited there: the edit comes back", guest.disk.get(DISK + "main.tex"), web);
    eq("(nothing kept)", pulled.kept, []);
  }
  {
    const { host, emulator, guest } = await session();
    await commitOver(host, "Delete two files", new Map([["appendix.tex", null], ["ch.tex", null]]));
    guest.disk.set(DISK + "ch.tex", chHere);
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    check("removed on the branch and untouched here: removed from the disk", !guest.disk.has(DISK + "appendix.tex"));
    eq("and reported removed", pulled.removed, ["appendix.tex"]);
    same("removed there but edited here: the disk's copy stays", guest.disk.get(DISK + "ch.tex"), chHere);
    eq("kept as a conflict", [pulled.kept, pulled.conflicts], [["ch.tex"], ["ch.tex"]]);
  }
  {
    const { host, emulator, guest, index } = await session();
    // The project lane read this disk after the machine captured it, so a
    // project head is the newer copy however the record reads.
    guest.disk.set(DISK + "main.tex", mainHere);
    // Edited before it was deleted: the capture has the edit, the project
    // lane the deletion, which is the later of the two.
    guest.disk.set(DISK + "appendix.tex", enc.encode("an appendix, edited before it was deleted\n"));
    const later = await commit(host, { branch: "22", index, removes: ["appendix.tex"], writes: [{ path: "ch.tex", bytes: chHere }] });
    check("(a project commit is the head)", !!later.commit);
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    same("a project head's files win", guest.disk.get(DISK + "ch.tex"), chHere);
    same("including over a disk edit the record would call newer", guest.disk.get(DISK + "main.tex"), v1);
    check("and its removal reaches the disk", !guest.disk.has(DISK + "appendix.tex"));
    eq("(nothing kept)", pulled.kept, []);
  }
  {
    const { host, emulator, guest } = await session();
    guest.disk.set(RECORD, enc.encode("{ not json"));
    await commitOver(host, "Update main.tex", new Map([["main.tex", web]]));
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    eq("a record that does not parse is no record", pulled.base, null);
    same("(and the tree wins under a head that is not the machine lane's)", guest.disk.get(DISK + "main.tex"), web);
  }

  console.log("\npull at boot: a file made on this disk since it last matched the branch is owed to it");
  // The timeline that lost a new file: it was saved, the full sync's machine
  // commit captured it, the project commit failed, and the tab closed. The
  // next boot's first scan is a baseline that marks nothing, and only a
  // commit to an empty index sends the whole workspace, so nothing ever
  // sent it. newOnDisk() names it from the record.
  const listed = ["appendix.tex", "ch.tex", "ch2.tex", "main.tex"];
  {
    const { host, emulator, guest } = await session();
    guest.disk.set(DISK + "ch2.tex", enc.encode("a new chapter\n"));
    await commitOver(host, "sync 3: 2 chunks");
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    eq("the new file is owed to the branch", newOnDisk(pulled, listed), ["ch2.tex"]);
    eq("(and nothing else moved)", [pulled.applied, pulled.kept], [[], []]);
  }
  {
    const { host, emulator, guest, index } = await session();
    guest.disk.set(DISK + "ch2.tex", enc.encode("a new chapter\n"));
    await commitOver(host, "Update main.tex", new Map([["main.tex", web]]));
    const pulled = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    eq("under any head but a project commit", newOnDisk(pulled, listed), ["ch2.tex"]);
    // A file the branch added is the tree's, not new here; a file the record
    // names is the disk's own, dropped or not.
    const plusTree = { ...pulled, index: new Map([...pulled.index, ["ch2.tex", "x"]]) };
    eq("not one the tree names", newOnDisk(plusTree, listed), []);
    const plusRecord = { ...pulled, base: new Map([...pulled.base, ["ch2.tex", "x"]]) };
    eq("nor one the record names", newOnDisk(plusRecord, listed), []);
    await commit(host, { branch: "22", index, writes: [{ path: "ch.tex", bytes: chHere }] });
    const underProject = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    eq("not under a project head: the project lane read this disk later, and did not commit it",
       newOnDisk(underProject, listed), []);
    guest.disk.delete(RECORD);
    await commitOver(host, "autosave");
    const unrecorded = await pull(guest, emulator, host, { branch: "22", attached: await headOf(host) });
    eq("and not without a record, where it could as well be one the branch deleted", newOnDisk(unrecorded, listed), []);
  }
}

console.log("\npull at boot: what the disk already holds is not fetched again");
{
  // Boot pulls right after hydration, with no `have`: the disk holds the
  // files the same commits wrote. Only a file whose bytes differ, or that is
  // missing, may cost a request.
  const host = new ReplacingHost();
  const emulator = fakeEmulator();
  const guest = guestOnDisk(emulator);
  const files = Array.from({ length: 12 }, (_, i) => ({ path: `ch/sec${i}.tex`, bytes: enc.encode(`section ${i}\n`) }));
  files.push({ path: "my paper.tex", bytes: enc.encode("\\documentclass{article}\n") });
  await commit(host, { branch: "20", index: new Map(), writes: files });
  for (const f of files) guest.disk.set(`/disk/project/${f.path}`, f.bytes);
  const ref = await host.resolveRef("20");
  const attached = { ref, entries: await host.readTree(ref.tree) };

  let before = host.requestCount;
  let mark = guest.seen.length;
  const steps = [];
  const clean = await pull(guest, emulator, host, { branch: "20", attached, onStep: (e) => steps.push(e) });
  eq("a disk that matches the tree costs no request", host.requestCount - before, 0);
  eq("and applies nothing", clean.applied, []);
  eq("one guest command reads the thirteen files back", guest.seen.slice(mark).filter((c) => !c.startsWith("rm -f '/mnt/")).length, 1);
  eq("and no step claims a pull", steps.filter((e) => e.type === "pull").length, 0);
  eq("the index is still the whole tree", clean.index.size, 13);

  // One file edited on the disk after its commit, one gone from it.
  guest.disk.set("/disk/project/ch/sec3.tex", enc.encode("an edit the branch does not have\n"));
  guest.disk.delete("/disk/project/my paper.tex");
  before = host.requestCount;
  mark = guest.seen.length;
  const repaired = await pull(guest, emulator, host, { branch: "20", attached });
  eq("only the changed and the missing file are fetched", host.requestCount - before, 2);
  eq("and applied", [...repaired.applied].sort(), ["ch/sec3.tex", "my paper.tex"]);
  same("the tree's bytes are back", guest.disk.get("/disk/project/ch/sec3.tex"), files[3].bytes);
  same("including under a name with a space", guest.disk.get("/disk/project/my paper.tex"), files[12].bytes);
  eq("two guest commands: the read, then one write for both",
     guest.seen.slice(mark).filter((c) => !c.startsWith("rm -f '/mnt/")).length, 2);

  // A `have` that vouches for a file still skips it without reading the disk.
  mark = guest.seen.length;
  await pull(guest, emulator, host, { branch: "20", attached, have: clean.index });
  eq("a pull whose `have` names every file touches the guest not at all",
     guest.seen.slice(mark).filter((c) => !c.startsWith("rm -f '/mnt/")).length, 0);
}

// ----------------------------------- the mirror: a machine sync keeps the project

console.log("\na machine sync and a compaction keep the project's files");
{
  const K = 1024;
  const DISK = 2 * 1024 * K;
  const CHUNK = 256 * K;

  const events = [];
  const host = new ReplacingHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = new Machine({
    host, device, branch: "19",
    governor: new Governor({ ratePerMin: 6e6, concurrency: 8 }),
    onEvent: (event) => events.push(event)
  });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  device.write(0, enc.encode("the disk's first write"));
  const established = await machine.sync({ message: "create machine on 19" });
  // The ref check costs one request here -- the branch is missing, so the
  // lookup 404s -- then two blobs (the chunk and the manifest), a tree, a
  // commit and the ref.
  eq("establishing pays the ref check plus two blobs and three writes",
     established.requests, 6);

  const tex = enc.encode("\\documentclass{report}\n");
  await commit(host, {
    branch: "19", writes: [{ path: "main.tex", bytes: tex }], index: new Map()
  });
  eq("the adopt left the machine's files alone",
     host.paths("19").includes(MANIFEST), true);

  // The project commit moved the head. The next machine sync must follow it
  // rather than fail the fast-forward check and replay through the conflict
  // path -- the reason _branchCarry() reads the branch instead of trusting
  // the remembered head.
  const commitsBefore = host.commits.size;
  device.write(1 * 1024 * K, enc.encode("a later write, another chunk"));
  const second = await machine.sync({ message: "sync 2" });
  eq("the sync followed the project lane's head", second.requests, 8);
  eq("one commit, no rejected attempt", host.commits.size - commitsBefore, 1);
  eq("and no conflict was declared",
     events.some((event) => event.type === "conflict-detected"), false);
  eq("the project's file is still on the branch after a machine commit",
     host.paths("19").includes("project/main.tex"), true);
  eq("with the machine's files intact",
     host.paths("19").filter((p) => p !== "project/main.tex").every(
       (p) => p === MANIFEST || p.startsWith("objects/")), true);
  same("and the file's bytes untouched",
       host.bytesAt("19", "project/main.tex"), tex);

  const compacted = await machine.compact({});
  eq("a compaction is parentless", host.commits.get(compacted.commit).parents, []);
  eq("and still carries the project's file",
     host.paths("19").includes("project/main.tex"), true);
  eq("and the manifest",
     host.paths("19").includes(MANIFEST), true);
  // A blank base's zero chunks are absence, not objects, so the compacted
  // manifest names exactly the two chunks the test wrote: offset 0 and the
  // later write one megabyte in (chunk 4 of 256 KB).
  const manifest = manifestModule.parse(await host.bytesAt("19", MANIFEST));
  eq("the compacted manifest names exactly the chunks that are not blank",
     manifestModule.indices(manifest), [0, 4]);
}

// ------------------------------------------------------------------- summary

console.log("\nwhat a compile from scratch removes first");
{
  const files = [
    "main.tex", "main.aux", "main.toc", "main.bbl", "main.blg", "main.log", "main.synctex.gz", "main.pdf",
    "main-blx.bib", "main.run.xml", "refs.bib", "chapters/intro.tex", "chapters/intro.aux",
    "supplement.tex", "supplement.aux", "supplement.log", "supplement-blx.bib", "xref-supplement.tex",
    "figures/plot.pdf"
  ];
  const removed = cleanable(files, "main");
  eq("the job's build outputs and its chapters' go",
     removed.sort(),
     ["chapters/intro.aux", "main-blx.bib", "main.aux", "main.bbl", "main.blg", "main.log", "main.run.xml",
      "main.synctex.gz", "main.toc"]);
  check("its PDF, its sources and the generated xref file stay",
        !removed.includes("main.pdf") && !removed.includes("refs.bib") && !removed.includes("xref-supplement.tex"));
  check("and another document's outputs are its own compile's", !removed.some((p) => p.startsWith("supplement")));
  // arXiv asks for the .bbl; with no .bib in the project it is the only copy.
  eq("a .bbl with no .bib beside it is a source, not an output",
     cleanable(["paper.tex", "paper.bbl", "paper.aux"], "paper"), ["paper.aux"]);
  eq("an empty project removes nothing", cleanable([], "main"), []);
}

// ------------------------------------------------ conflicts, without a lease

console.log("\na save checks the branch's copy of each file before it replaces it");
{
  // A session without the machine takes no lease (app/tex.js): two tabs,
  // two devices or a web edit can change the project meanwhile, and a save
  // sends whole files, so the later save of a file silently replaced the
  // earlier one. With `check` a file whose branch copy is no longer the one
  // this session started from is held back and named; the rest commit.
  const host = new ReplacingHost();
  const { objectId } = await seedMachine(host, "p");
  const v1 = enc.encode("first version\n");
  const notesV1 = enc.encode("notes\n");
  const gone = enc.encode("to be removed\n");
  const first = await commit(host, {
    branch: "p", index: new Map(),
    writes: [{ path: "main.tex", bytes: v1 }, { path: "notes.tex", bytes: notesV1 }, { path: "old.tex", bytes: gone }]
  });

  // Elsewhere: main.tex edited, old.tex edited, both.tex created.
  const theirs = enc.encode("their edit\n");
  const theirOld = enc.encode("they kept and changed it\n");
  const theirBoth = enc.encode("theirs, made at the same time\n");
  const head = host.branches.get("p");
  const files = host.trees.get(host.commits.get(head).tree).map((e) => ({ path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }));
  for (const [path, bytes] of [["project/main.tex", theirs], ["project/old.tex", theirOld], ["project/both.tex", theirBoth]]) {
    const at = files.findIndex((f) => f.path === path);
    const entry = { path, bytes, id: await blobId(bytes) };
    if (at >= 0) files[at] = entry; else files.push(entry);
  }
  await host.commit({ branch: "p", message: "elsewhere", parent: head, branchExists: true, files });

  // Here: main.tex edited, notes.tex edited, both.tex created, old.tex removed.
  const ours = enc.encode("our edit\n");
  const notesV2 = enc.encode("our notes, edited\n");
  const ourBoth = enc.encode("ours\n");
  const before = host.requestCount;
  const result = await commit(host, {
    branch: "p", index: first.index, check: true, removes: ["old.tex"],
    writes: [{ path: "main.tex", bytes: ours }, { path: "notes.tex", bytes: notesV2 }, { path: "both.tex", bytes: ourBoth }]
  });
  eq("the files changed on both sides are named, the rest not", result.conflicts.map((c) => c.path).sort(),
     ["both.tex", "main.tex", "old.tex"]);
  const main = result.conflicts.find((c) => c.path === "main.tex");
  eq("each with what it started from, theirs and ours", [main.base, main.theirs, main.ours],
     [first.index.get("main.tex"), await blobId(theirs), await blobId(ours)]);
  eq("one made on both sides started from nothing", result.conflicts.find((c) => c.path === "both.tex").base, null);
  eq("one removed here and changed there is no removal of ours", result.conflicts.find((c) => c.path === "old.tex").ours, null);
  same("their main.tex is still the branch's", host.bytesAt("p", "project/main.tex"), theirs);
  same("their old.tex was not removed", host.bytesAt("p", "project/old.tex"), theirOld);
  same("our other edit landed", host.bytesAt("p", "project/notes.tex"), notesV2);
  eq("in one commit", result.files, 1);
  eq("and it cost what a save costs on GitHub: the check reads nothing more", host.requestCount - before, 7);
  eq("the session's index keeps the held-back files at where it started",
     [result.index.get("main.tex"), result.index.has("both.tex"), result.index.get("old.tex"), result.index.get("notes.tex")],
     [first.index.get("main.tex"), false, first.index.get("old.tex"), await blobId(notesV2)]);
  eq("the machine's files are carried", host.paths("p").filter((p) => !p.startsWith("project/")).sort(),
     [MANIFEST, objectPath(objectId)].sort());

  // The user keeps theirs where they choose it, and theirs elsewhere.
  const kept = await commit(host, {
    branch: "p", index: result.index, check: true, force: ["main.tex"],
    writes: [{ path: "main.tex", bytes: ours }, { path: "both.tex", bytes: ourBoth }]
  });
  same("keep mine sends it over theirs", host.bytesAt("p", "project/main.tex"), ours);
  eq("a file not forced is still held back", kept.conflicts.map((c) => c.path), ["both.tex"]);

  const agreeing = await commit(host, {
    branch: "p", index: kept.index, check: true, writes: [{ path: "both.tex", bytes: theirBoth }]
  });
  eq("the same bytes on both sides are no conflict, and nothing to send",
     [agreeing.conflicts.length, agreeing.commit], [0, null]);

  const removedThere = await commit(host, {
    branch: "p", index: new Map([...kept.index, ["ghost.tex", "never-there"]]), check: true, removes: ["ghost.tex"]
  });
  eq("removing what the branch no longer has is neither a removal nor a conflict",
     [removedThere.conflicts.length, removedThere.commit], [0, null]);

  let threw = null;
  try { await commit(host, { branch: "deleted-meanwhile", index: new Map(), requireBranch: true, writes: [{ path: "a.tex", bytes: ours }] }); }
  catch (err) { threw = err.message; }
  check("a session's branch deleted under it is not made again as project files alone", /not on the host/.test(threw || ""), threw || "made it");
}

console.log("\na save that loses the race is checked again against the winner");
{
  const host = new ReplacingHost();
  await seedMachine(host, "p");
  const first = await commit(host, { branch: "p", index: new Map(), writes: [{ path: "main.tex", bytes: enc.encode("v1\n") }] });
  const theirs = enc.encode("theirs, landing during our ref update\n");
  const theirsId = await blobId(theirs);
  host.onRefUpdate = () => {
    host.onRefUpdate = null;
    const head = host.branches.get("p");
    const files = host.trees.get(host.commits.get(head).tree).map((e) => (e.path === "project/main.tex"
      ? { path: e.path, bytes: theirs, id: theirsId } : { path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }));
    return host.commit({ branch: "p", message: "their save", parent: head, branchExists: true, files });
  };
  const result = await commit(host, { branch: "p", index: first.index, check: true, writes: [{ path: "main.tex", bytes: enc.encode("ours\n") }] });
  eq("the replay finds their edit and holds ours back", result.conflicts.map((c) => c.path), ["main.tex"]);
  same("theirs stands", host.bytesAt("p", "project/main.tex"), theirs);
}

console.log("\ntwo people editing different lines of one file: merged in the save, not asked about");
{
  // With `merge` (textMerger(), src/tex/merge.js), a file both sides
  // changed is merged line by line before it is held back: two people on
  // different paragraphs of one chapter were asked which whole copy to
  // keep on every save.
  const host = new ReplacingHost();
  await seedMachine(host, "p");
  const lines = (...l) => enc.encode(l.map((x) => `${x}\n`).join(""));
  const first = await commit(host, { branch: "p", index: new Map(), writes: [
    { path: "main.tex", bytes: lines("intro", "middle", "end") }, { path: "fig.pdf", bytes: new Uint8Array([37, 80, 68, 70, 0, 1]) }] });
  const head = host.branches.get("p");
  const theirMain = lines("intro", "middle", "end, edited there");
  const theirPdf = new Uint8Array([37, 80, 68, 70, 0, 2]);
  const files = host.trees.get(host.commits.get(head).tree).map((e) => ({ path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }));
  for (const [path, bytes] of [["project/main.tex", theirMain], ["project/fig.pdf", theirPdf]]) {
    files[files.findIndex((f) => f.path === path)] = { path, bytes, id: await blobId(bytes) };
  }
  await host.commit({ branch: "p", message: "elsewhere", parent: head, branchExists: true, files });

  const before = host.requestCount;
  const result = await commit(host, {
    branch: "p", index: first.index, check: true, merge: textMerger(host),
    writes: [{ path: "main.tex", bytes: lines("intro, edited here", "middle", "end") }, { path: "fig.pdf", bytes: new Uint8Array([37, 80, 68, 70, 0, 3]) }]
  });
  const mergedMain = lines("intro, edited here", "middle", "end, edited there");
  same("both edits are on the branch", host.bytesAt("p", "project/main.tex"), mergedMain);
  eq("the merged file is named with its bytes for the caller's copy", result.merged.map((m) => m.path), ["main.tex"]);
  same("which are the merge", result.merged[0].bytes, mergedMain);
  eq("and the index names the merge", result.index.get("main.tex"), await blobId(mergedMain));
  eq("a binary file both changed is still asked about", result.conflicts.map((c) => c.path), ["fig.pdf"]);
  eq("the merge cost two reads (base and theirs) over a save's seven", host.requestCount - before, 9);

  const clash = await commit(host, {
    branch: "p", index: result.index, check: true, merge: textMerger(host),
    writes: [{ path: "main.tex", bytes: lines("intro, edited here", "middle, mine", "end, edited there") }]
  });
  const head2 = host.branches.get("p");
  const files2 = host.trees.get(host.commits.get(head2).tree).map((e) => ({ path: e.path, bytes: new Uint8Array(0), id: e.id, skipUpload: true }));
  const theirs2 = lines("intro, edited here", "middle, theirs", "end, edited there");
  files2[files2.findIndex((f) => f.path === "project/main.tex")] = { path: "project/main.tex", bytes: theirs2, id: await blobId(theirs2) };
  check("set up: the line was committed", !!clash.commit);
  await host.commit({ branch: "p", message: "elsewhere again", parent: head2, branchExists: true, files: files2 });
  const conflict = await commit(host, {
    branch: "p", index: clash.index, check: true, merge: textMerger(host),
    writes: [{ path: "main.tex", bytes: lines("intro, edited here", "middle, mine again", "end, edited there") }]
  });
  eq("the same line changed on both sides is still asked about", conflict.conflicts.map((c) => c.path), ["main.tex"]);
  same("and theirs stands", host.bytesAt("p", "project/main.tex"), theirs2);

  const mHost = new MergingHost();
  const m1 = await commit(mHost, { branch: "m", index: new Map(), writes: [{ path: "a.tex", bytes: lines("one", "two", "three") }] });
  await commit(mHost, { branch: "m", index: m1.index, writes: [{ path: "a.tex", bytes: lines("one", "two", "three, theirs") }] });
  const m2 = await commit(mHost, { branch: "m", index: m1.index, check: true, merge: textMerger(mHost),
    writes: [{ path: "a.tex", bytes: lines("one, ours", "two", "three") }] });
  eq("on a merging host too", [m2.conflicts.length, m2.merged.length], [0, 1]);
  same("both edits on the branch", mHost.objects.get(mHost.trees.get(mHost.branches.get("m")).get("project/a.tex")), lines("one, ours", "two", "three, theirs"));
}

console.log("\na merging host checks with one read of the tree");
{
  const host = new MergingHost();
  const first = await commit(host, { branch: "m", index: new Map(), writes: [{ path: "main.tex", bytes: enc.encode("v1\n") }] });
  const elsewhere = await commit(host, { branch: "m", index: first.index, writes: [{ path: "main.tex", bytes: enc.encode("theirs\n") }] });
  check("set up: the branch moved", !!elsewhere.commit);
  const reads = host.treeReads;
  const result = await commit(host, { branch: "m", index: first.index, check: true, writes: [{ path: "main.tex", bytes: enc.encode("ours\n") }] });
  eq("their edit is held, not overwritten", result.conflicts.map((c) => c.path), ["main.tex"]);
  eq("one tree read for it", host.treeReads - reads, 1);
  const unchecked = host.treeReads;
  await commit(host, { branch: "m", index: elsewhere.index, writes: [{ path: "notes.tex", bytes: enc.encode("n\n") }] });
  eq("without check, no read, as before", host.treeReads - unchecked, 0);
}

console.log("\na machine made on a branch the project lane made keeps its files");
{
  // A new project opens without its machine (app/tex.js): its branch is
  // made by a project commit, project/ and nothing else. When the machine is
  // started, it begins fresh on that branch, and its first commit must land
  // on the project's head carrying its files: a commit that listed only the
  // machine's would replace the tree and delete them, as it did branch 19's
  // the other way round.
  const K = 1024;
  const DISK = 2 * 1024 * K;
  const CHUNK = 256 * K;
  for (const [name, make] of [["GitHub (replaces the tree)", () => new ReplacingHost()], ["a merging host", () => new MergingHost()]]) {
    const host = make();
    const v1 = enc.encode("\\documentclass{article}\n");
    const made = await commit(host, { branch: "new", index: new Map(), writes: [{ path: "main.tex", bytes: v1 }] });
    check(`${name}: set up, a branch of project files alone`, !host.paths("new").includes(MANIFEST));
    const events = [];
    const device = new MemoryDevice({ diskSize: DISK });
    const machine = new Machine({ host, device, branch: "new", governor: new Governor({ ratePerMin: 6e6, concurrency: 8 }),
      onEvent: (event) => events.push(event) });
    const loaded = await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true, projectOnly: true });
    eq(`${name}: it loads as a new machine on an existing branch`, loaded, { existing: false, projectOnly: true });
    device.write(0, enc.encode("the disk's first write"));
    const established = await machine.sync({ message: "create machine on new" });
    check(`${name}: the machine is on the branch`, host.paths("new").includes(MANIFEST));
    if (host.bytesAt) same(`${name}: and the project's file is still there`, host.bytesAt("new", "project/main.tex"), v1);
    else check(`${name}: and the project's file is still there`, host.paths("new").includes("project/main.tex"));
    eq(`${name}: no conflict on the way`, events.some((e) => e.type === "conflict-detected"), false);
    if (host.commits) eq(`${name}: its commit's parent is the project's`, host.commits.get(established.commit).parents, [made.commit]);
  }

  // A branch that has a machine is not made one again.
  const host = new ReplacingHost();
  await seedMachine(host, "taken");
  const machine = new Machine({ host, device: new MemoryDevice({ diskSize: DISK }), branch: "taken",
    governor: new Governor({ ratePerMin: 6e6, concurrency: 8 }) });
  let refused = null;
  try { await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true, projectOnly: true }); }
  catch (err) { refused = err.message; }
  check("a branch with a machine already is refused as a project-only one", /has a machine already/.test(refused || ""), refused || "loaded");
}

// ------------------------------------------ GitHub's one-request commit (GraphQL)

/**
 * GitHub with createCommitOnBranch, as measured on github.com: the changes
 * are applied onto the head's tree (nothing to carry), one request; a head
 * other than `expectedHead` is STALE_DATA, a deletion of a path the head
 * lacks NOT_FOUND, each in a 200 answer. `refuse` plays a token or server
 * without GraphQL (a 403).
 */
class GraphqlHost extends ReplacingHost {
  constructor() {
    super();
    this.graphqlCalls = 0;
    this.refuse = false;
    this.beforeGraphql = null;
  }

  async commitOnBranch({ branch, expectedHead, message, files = [], removed = [] }) {
    this.requestCount++;
    this.graphqlCalls++;
    if (this.beforeGraphql) {
      const hook = this.beforeGraphql;
      this.beforeGraphql = null;
      await hook();
    }
    if (this.refuse) throw Object.assign(new Error("POST /graphql -> 403 Resource not accessible"), { status: 403, graphql: true });
    const head = this.branches.get(branch);
    if (head !== expectedHead) {
      throw Object.assign(new Error("GraphQL commit: Expected branch to point to x"), { graphql: true, types: ["STALE_DATA"], lostRace: true });
    }
    const tree = new Map(this.trees.get(this.commits.get(head).tree).map((e) => [e.path, e.id]));
    for (const path of removed) {
      if (!tree.has(path)) throw Object.assign(new Error("GraphQL commit: A path was requested for deletion which does not exist"), { graphql: true, types: ["NOT_FOUND"] });
      tree.delete(path);
    }
    for (const file of files) {
      const id = await blobId(file.bytes);
      this.objects.set(id, file.bytes);
      tree.set(file.path, id);
    }
    const treeId = this._id("tree");
    this.trees.set(treeId, [...tree].map(([path, id]) => ({ path, id })));
    const commitId = this._id("commit");
    this.commits.set(commitId, { tree: treeId, parents: [head], message });
    this.previousHeads.set(branch, head);
    this.branches.set(branch, commitId);
    return { commit: commitId, requests: 1 };
  }
}

console.log("\na save on GitHub is one GraphQL request, applied onto the head");
{
  const host = new GraphqlHost();
  const { objectId } = await seedMachine(host, "g");
  const first = await commit(host, { branch: "g", writes: [{ path: "main.tex", bytes: enc.encode("a\n") }, { path: "b.tex", bytes: enc.encode("b\n") }], index: new Map() });
  eq("the first save went the GraphQL way", host.graphqlCalls, 1);
  eq("the machine's files stay without being named", host.paths("g"), [MANIFEST, objectPath(objectId), "project/b.tex", "project/main.tex"].sort());

  // The page's save: checked against the branch's copy.
  let before = host.requestCount;
  const reads = host.treeReads;
  const second = await commit(host, { branch: "g", writes: [{ path: "main.tex", bytes: enc.encode("a2\n") }], index: first.index, check: true });
  eq("a checked save costs four requests: the ref (2), the tree, the commit", host.requestCount - before, 4);
  eq("its commit is one request", second.requests, 1);
  eq("the tree is read once, for the check", host.treeReads - reads, 1);
  same("the edit is on the branch", host.bytesAt("g", "project/main.tex"), enc.encode("a2\n"));
  eq("nothing went through the REST blobs", host.uploads.filter((p) => p.startsWith("project/")), []);

  // Unchecked, nothing is read but the ref.
  before = host.requestCount;
  const third = await commit(host, { branch: "g", writes: [{ path: "b.tex", bytes: enc.encode("b2\n") }], removes: ["main.tex"], index: second.index });
  eq("an unchecked save reads no tree: three requests", host.requestCount - before, 3);
  eq("the removal and the write both landed", host.paths("g"), [MANIFEST, objectPath(objectId), "project/b.tex"].sort());
  check("the index follows", !third.index.has("main.tex") && third.index.get("b.tex") === await blobId(enc.encode("b2\n")));

  // Another writer's file is kept: the commit is applied onto the head.
  await host.commitOnBranch({ branch: "g", expectedHead: host.branches.get("g"), message: "web edit",
    files: [{ path: "project/web.tex", bytes: enc.encode("web\n") }] });
  await commit(host, { branch: "g", writes: [{ path: "b.tex", bytes: enc.encode("b3\n") }], index: third.index, check: true });
  check("a file another writer added stays", host.paths("g").includes("project/web.tex"));
}

console.log("\na head that moved before the GraphQL commit is a lost race, and the save replays");
{
  const host = new GraphqlHost();
  await seedMachine(host, "r");
  const first = await commit(host, { branch: "r", writes: [{ path: "a.tex", bytes: enc.encode("a\n") }, { path: "b.tex", bytes: enc.encode("b\n") }], index: new Map() });
  // Another tab edits b.tex between this save's read and its commit.
  host.beforeGraphql = () => host.commitOnBranch({ branch: "r", expectedHead: host.branches.get("r"), message: "other tab",
    files: [{ path: "project/b.tex", bytes: enc.encode("theirs\n") }] });
  const calls = host.graphqlCalls;
  const result = await commit(host, { branch: "r", writes: [{ path: "a.tex", bytes: enc.encode("mine\n") }], index: first.index, check: true });
  eq("the refused commit and its replay, plus the other tab's", host.graphqlCalls - calls, 3);
  same("this save's edit landed", host.bytesAt("r", "project/a.tex"), enc.encode("mine\n"));
  same("and the other tab's stayed", host.bytesAt("r", "project/b.tex"), enc.encode("theirs\n"));
  eq("no conflict: they changed different files", result.conflicts, []);

  // Both changed one file: held back, as on REST.
  const held = await commit(host, { branch: "r", writes: [{ path: "b.tex", bytes: enc.encode("mine too\n") }], index: result.index, check: true });
  eq("a file both changed is held back and named", held.conflicts.map((c) => c.path), ["b.tex"]);
  same("the branch keeps their copy", host.bytesAt("r", "project/b.tex"), enc.encode("theirs\n"));
}

console.log("\nGraphQL is used only where it was measured faster, and a refusal goes the REST way");
{
  const host = new GraphqlHost();
  const { objectId } = await seedMachine(host, "s");
  const first = await commit(host, { branch: "s", writes: [{ path: "a.tex", bytes: enc.encode("a\n") }], index: new Map() });

  // Over the cap: REST, whose blobs travel in parallel.
  check("the cap is the measured 4 MB", GRAPHQL_COMMIT_BYTES === 4 * 1024 * 1024, GRAPHQL_COMMIT_BYTES);
  const big = new Uint8Array(GRAPHQL_COMMIT_BYTES + 1);
  let calls = host.graphqlCalls;
  let before = host.requestCount;
  const second = await commit(host, { branch: "s", writes: [{ path: "fig.png", bytes: big }], index: first.index, check: true });
  eq("a save over the cap makes no GraphQL request", host.graphqlCalls - calls, 0);
  eq("and costs REST's N+6", host.requestCount - before, 7);
  same("its file landed", host.bytesAt("s", "project/fig.png"), big);
  const atCap = await commit(host, { branch: "s", writes: [{ path: "fig.png", bytes: new Uint8Array(GRAPHQL_COMMIT_BYTES) }], index: second.index });
  eq("one exactly at the cap goes the GraphQL way", host.graphqlCalls - calls, 1);

  // A deletion the head no longer has: GraphQL refuses it, REST does not care.
  calls = host.graphqlCalls;
  const gone = await commit(host, { branch: "s", writes: [{ path: "a.tex", bytes: enc.encode("a2\n") }],
    removes: ["ghost.tex"], index: new Map([...atCap.index, ["ghost.tex", "deadbeef"]]) });
  eq("a refused deletion is asked once, then committed by REST", host.graphqlCalls - calls, 1);
  check("the save landed", gone.commit && host.bytesAt("s", "project/a.tex") && new TextDecoder().decode(host.bytesAt("s", "project/a.tex")) === "a2\n");
  check("the machine's files are carried on that REST commit", host.paths("s").includes(MANIFEST) && host.paths("s").includes(objectPath(objectId)));
  check("and GraphQL stays on for the next save", host.graphqlCommits !== false);

  // A token or server without GraphQL: REST now and for the rest of the session.
  host.refuse = true;
  calls = host.graphqlCalls;
  before = host.requestCount;
  const refused = await commit(host, { branch: "s", writes: [{ path: "a.tex", bytes: enc.encode("a3\n") }], index: gone.index, check: true });
  check("a 403 falls back to REST and the save lands", !!refused.commit && new TextDecoder().decode(host.bytesAt("s", "project/a.tex")) === "a3\n");
  eq("the refusal cost one request over REST's own", host.requestCount - before, 8);
  eq("and GraphQL is off for this host", host.graphqlCommits, false);
  await commit(host, { branch: "s", writes: [{ path: "a.tex", bytes: enc.encode("a4\n") }], index: refused.index, check: true });
  eq("the next save does not ask it again", host.graphqlCalls - calls, 1);
  check("and the machine's files are still there", host.paths("s").includes(MANIFEST));

  // A host without the method (GitLab, Forgejo, the suites' fakes) never asks.
  const plain = new ReplacingHost();
  await seedMachine(plain, "p");
  const r = await commit(plain, { branch: "p", writes: [{ path: "a.tex", bytes: enc.encode("a\n") }], index: new Map() });
  eq("a host without it commits as ever", r.requests, 4);
}

// A machine sync says what it carries (an install, what the terminal wrote),
// and is still the machine lane's: the pull keeps the disk's copies under it,
// and the projects list takes its branch for a project.
{
  for (const message of ["autosave", "autosave: installed packages", "autosave: terminal changes",
    "sync 3: 12 chunks", "create machine on 22", "compaction: 40 chunks, history dropped"]) {
    check(`"${message}" is the machine lane's`, MACHINE_MESSAGE.test(message));
  }
  for (const message of ["autosaved my thesis", "project: main.tex", "Update main.tex"]) {
    check(`"${message}" is not`, !MACHINE_MESSAGE.test(message));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failures:\n  " + failures.join("\n  "));
  process.exitCode = 1;
}
