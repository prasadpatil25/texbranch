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

import { commit, pull, isBuildOutput } from "./tex/project.js";
import { Machine } from "./core/machine.js";
import { MemoryDevice } from "./device/memory.js";
import { blobId, objectPath } from "./core/objectid.js";
import { Governor } from "./core/governor.js";
import * as manifestModule from "./core/manifest.js";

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
    return head ? { commit: head, tree: this.commits.get(head).tree } : null;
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
  const run = async (command) => {
    const bare = command.replace(/; echo rc=\$\?$/, "");
    // The file helpers quote every path -- project file names carry spaces --
    // and the guest's shell strips those quotes before cp or rm sees a word.
    // No name in these fixtures contains a literal quote, so removing them is
    // exactly what the real shell does.
    const plain = bare.replace(/'/g, "");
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
  eq("the index took their file as its own base", result.index.get("refs.bib"), bibId);
  eq("with our change recorded too", result.index.get("main.tex"), await blobId(v2));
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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failures:\n  " + failures.join("\n  "));
  process.exitCode = 1;
}
