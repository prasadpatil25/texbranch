// Tests for the publish lane.
//
// The lane exists so a machine can put a website somewhere a static host will
// serve it, which means the thing under test is a tree: what paths it holds,
// what bytes are under them, and what happens on the second publish. None of
// that needs a guest, so none of it is mocked either -- the host is the same
// in-memory host the engine's own tests use.
//
// Run with: node src/test-publish.mjs

import { publish, prepare, missingIndex, escapeHtml, isProjectTree } from "./core/publish.js";
import { blobId } from "./core/objectid.js";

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

const enc = new TextEncoder();
const dec = new TextDecoder();
const file = (path, text) => ({ path, bytes: enc.encode(text) });

/** The same shape the engine's own tests use: git objects in a Map. */
class Host {
  static get capabilities() {
    return { orphanCommit: true, casRef: true, batchCommit: false, replaceTree: true, maxBodyBytes: 1 << 30 };
  }
  constructor() {
    this.objects = new Map();
    this.trees = new Map();
    this.commits = new Map();
    this.branches = new Map();
    this.calls = [];
    this._n = 0;
  }
  async resolveRef(branch) {
    const head = this.branches.get(branch);
    return head ? { commit: head, tree: this.commits.get(head).tree } : null;
  }
  async readTree(tree) { return this.trees.get(tree) || []; }
  async readObject(id) { return this.objects.get(id); }
  async commit({ branch, message, files, parent = null, orphan = false }) {
    this.calls.push({
      branch, message, parent, orphan,
      paths: files.map((f) => f.path),
      uploaded: files.filter((f) => !f.skipUpload).map((f) => f.path)
    });
    // Stored by the id the caller computed, exactly as the in-memory host the
    // engine's tests use does -- and as the batch-commit adapters do. A double
    // that invents its own ids would pass a caller that supplies none, and hide
    // the one bug that matters here: every file published as the same blob.
    // A skipUpload entry is a reference: it is in the tree, and its bytes are
    // not sent -- a double that stored them anyway would hide a caller that
    // re-uploaded a file it meant to carry.
    const entries = files.map((f) => {
      if (!f.id) throw new Error(`${f.path} was handed over with no object id`);
      if (!f.skipUpload) this.objects.set(f.id, f.bytes);
      return { path: f.path, id: f.id, size: f.bytes.length };
    });
    const tree = `t${++this._n}`;
    this.trees.set(tree, entries);
    const commit = `c${++this._n}`;
    this.commits.set(commit, { tree, parents: orphan || !parent ? [] : [parent] });
    this.branches.set(branch, commit);
    return { commit, requests: files.filter((f) => !f.skipUpload).length + 3 };
  }
}

/** Read a published site back the way a host serving it would. */
async function siteAt(host, branch) {
  const head = await host.resolveRef(branch);
  if (!head) return null;
  const entries = await host.readTree(head.tree);
  const out = {};
  for (const entry of entries) out[entry.path] = dec.decode(await host.readObject(entry.id));
  return out;
}

/**
 * A host shaped like GitLab/Forgejo: one batch commit per publish, a tree that
 * is inherited rather than replaced, and a file API that refuses a create over
 * an existing path (the lock every republish must respect). No parentless
 * commit.
 */
class BatchHost {
  static get capabilities() {
    return { orphanCommit: false, casRef: false, batchCommit: true,
             replaceTree: false, maxBodyBytes: 1e9 };
  }
  constructor() {
    this.objects = new Map();
    this.trees = new Map();
    this.commits = new Map();
    this.branches = new Map();
    this.calls = [];
    this.requestCount = 0;
    this._n = 0;
  }
  async resolveRef(branch) {
    this.requestCount++;
    const head = this.branches.get(branch);
    return head
      ? { commit: head, tree: this.commits.get(head).tree, message: this.commits.get(head).message }
      : null;
  }
  async readTree(tree) {
    this.requestCount++;
    return [...(this.trees.get(tree) || new Map())].map(([path, id]) => ({ path, id, size: 0 }));
  }
  async readObject(id) { this.requestCount++; return this.objects.get(id); }
  async commit({ branch, message, files, removed = [], parent = null, orphan = false }) {
    if (orphan) throw new Error("this host cannot create a parentless commit");
    const before = this.requestCount;
    this.requestCount++; // the one batch request
    const head = this.branches.get(branch);
    const tree = new Map(head ? this.trees.get(this.commits.get(head).tree) : []);
    const actions = [];
    for (const file of files) {
      if (file.skipUpload) continue;
      const exists = tree.has(file.path);
      // As GitLab and Forgejo answer: a create over an existing path and an
      // update of a missing one are both refused.
      if (exists && !file.replaces) throw new Error(`create over an existing path: ${file.path}`);
      if (!exists && file.replaces) throw new Error(`update of a missing path: ${file.path}`);
      this.objects.set(file.id, file.bytes);
      tree.set(file.path, file.id);
      actions.push({ path: file.path, action: exists ? "update" : "create" });
    }
    for (const entry of removed) {
      if (!tree.has(entry.path)) throw new Error(`delete of a missing path: ${entry.path}`);
      tree.delete(entry.path);
      actions.push({ path: entry.path, action: "delete" });
    }
    const treeId = `t${++this._n}`;
    this.trees.set(treeId, tree);
    const commitId = `c${++this._n}`;
    this.commits.set(commitId, { tree: treeId, parents: parent ? [parent] : [], message });
    this.branches.set(branch, commitId);
    this.calls.push({ branch, message, parent, actions });
    return { commit: commitId, requests: this.requestCount - before };
  }
  paths(branch) {
    const head = this.branches.get(branch);
    return head ? [...this.trees.get(this.commits.get(head).tree).keys()].sort() : [];
  }
}

// ------------------------------------------------------------------ preparing

console.log("\nputting a collected site in order");
{
  eq("a leading slash is not a difference worth failing over",
     prepare([file("/index.html", "x")]).map((f) => f.path), ["index.html"]);
  eq("nor is a dot segment",
     prepare([file("./css/site.css", "x")]).map((f) => f.path), ["css/site.css"]);
  eq("nor a doubled separator",
     prepare([file("css//site.css", "x")]).map((f) => f.path), ["css/site.css"]);
  eq("a windows separator is still a separator",
     prepare([file("css\\site.css", "x")]).map((f) => f.path), ["css/site.css"]);

  eq("what comes out is sorted, so the same site is the same tree",
     prepare([file("b.html", "x"), file("a.html", "x"), file("a/b.html", "x")]).map((f) => f.path),
     ["a.html", "a/b.html", "b.html"]);

  let refused = 0;
  for (const bad of [
    [file("../secrets", "x")],
    [file("a/../../b", "x")],
    [file("", "x")],
    [file("index.html", "x"), file("./index.html", "y")],
    [file(".git/config", "x")]
  ]) {
    try { prepare(bad); } catch { refused++; }
  }
  eq("climbing out, empty names and duplicates are all refused", refused, 5);
  let gitRefused = false;
  try { prepare([file(".git/config", "x")]); } catch { gitRefused = true; }
  check("and a .git path is refused", gitRefused);

  const same = prepare([file("a", "x")])[0].bytes;
  check("bytes come through untouched", dec.decode(same) === "x");
}
{
  check("a site with an index at the root has nothing to say",
        missingIndex([file("index.html", "x"), file("a.css", "y")]) === null);
  check("one without says so",
        /no index\.html/.test(missingIndex([file("a.html", "x")])));
  check("and points at the one further down when there is one",
        /one directory further down/.test(missingIndex([file("www/index.html", "x")])),
        missingIndex([file("www/index.html", "x")]));
}

// ----------------------------------------------------------------- publishing

console.log("\npublishing");
{
  const host = new Host();
  const result = await publish({
    host, branch: "site", message: "first",
    files: [file("index.html", "<h1>hello</h1>"), file("style.css", "body{}")]
  });
  eq("it reports what it wrote", [result.files, result.branch], [2, "site"]);
  eq("and how much", result.bytes, "<h1>hello</h1>".length + "body{}".length);
  check("with a commit", !!result.commit);

  const site = await siteAt(host, "site");
  eq("the tree holds the site, by path", Object.keys(site).sort(), ["index.html", "style.css"]);
  eq("with the bytes under them", site["index.html"], "<h1>hello</h1>");
  eq("each path its own, not whichever was written last", site["style.css"], "body{}");

  eq("the first publish has no parent", host.calls[0].parent, null);
  eq("and carries the message", host.calls[0].message, "first");

  // The bug this guards: files handed over without ids, every one of them
  // stored under the same key, every path in the tree resolving to whichever
  // was written last.
  const entries = await host.readTree((await host.resolveRef("site")).tree);
  eq("every file has an object id", entries.filter((e) => !!e.id).length, 2);
  check("and they are not the same id", entries[0].id !== entries[1].id);
  eq("which is the git blob id of its own contents",
     entries.find((e) => e.path === "style.css").id, await blobId(enc.encode("body{}")));
}
{
  const host = new Host();
  await publish({ host, branch: "site", files: [file("index.html", "one")] });
  const first = (await host.resolveRef("site")).commit;
  const second = await publish({ host, branch: "site", files: [file("index.html", "two")] });
  eq("a second publish builds on the first", host.calls[1].parent, first);
  eq("so the history is a chain", host.commits.get(second.commit).parents, [first]);
  eq("and the site is the new one", (await siteAt(host, "site"))["index.html"], "two");

  const orphaned = await publish({
    host, branch: "site", files: [file("index.html", "three")], orphan: true
  });
  eq("publishing as an orphan drops what came before",
     host.commits.get(orphaned.commit).parents.length, 0);
  eq("and still serves", (await siteAt(host, "site"))["index.html"], "three");
}
{
  // Republishing. A replacing host's tree is what the branch holds, so reading
  // it says which paths are unchanged; those travel as references, and a
  // publish that changes nothing at all should cost the reads and no commit.
  const host = new Host();
  const original = [file("index.html", "one"), file("style.css", "body{}")];
  await publish({ host, branch: "site", files: original });
  const head = (await host.resolveRef("site")).commit;
  const commits = host.calls.length;

  const again = await publish({ host, branch: "site", files: original });
  eq("an identical republish is not a commit", host.calls.length, commits);
  eq("and says so", again.unchanged, true);
  eq("still naming the branch's state", again.commit, head);
  eq("with the site reported as it stands", [again.files, again.bytes],
     [2, "one".length + "body{}".length]);

  const edited = await publish({
    host, branch: "site", files: [file("index.html", "one"), file("style.css", "body{color:red}")]
  });
  eq("an edit commits again", host.calls.length, commits + 1);
  eq("with only the changed file uploaded", host.calls[commits].uploaded, ["style.css"]);
  eq("the unchanged file travelling by reference",
     [...host.calls[commits].paths].sort(), ["index.html", "style.css"]);
  eq("so a one-file edit costs one blob plus the commit's three", edited.requests, 4);
  const site = await siteAt(host, "site");
  eq("and the site keeps what did not change", site["index.html"], "one");
  eq("while serving the edit", site["style.css"], "body{color:red}");

  // A request for a new history is not a request for no history.
  const orphaned = await publish({
    host, branch: "site", files: [file("index.html", "one"), file("style.css", "body{color:red}")],
    orphan: true
  });
  eq("an orphan publish commits even when nothing changed", host.calls.length, commits + 2);
  eq("and is an orphan around the same bytes", host.commits.get(orphaned.commit).parents, []);
}
{
  // A batch host: one commit, but its file API must be told update from
  // create, and a dropped path must be deleted explicitly. Without a tree
  // read every republish was refused as a create over an existing path, and a
  // dropped file stayed on the branch.
  const host = new BatchHost();
  const original = [file("index.html", "one"), file("style.css", "body{}")];
  const first = await publish({ host, branch: "site", files: original });
  check("a first publish creates the site", !!first.commit);
  eq("both files are creates", host.calls[0].actions,
     [{ path: "index.html", action: "create" }, { path: "style.css", action: "create" }]);

  const calls = host.calls.length;
  const again = await publish({ host, branch: "site", files: original });
  eq("an identical republish makes no commit", host.calls.length, calls);
  check("and says so", again.unchanged === true);
  eq("it still pays the ref and tree reads", again.requests, 2);

  const edited = await publish({
    host, branch: "site",
    files: [file("index.html", "one"), file("style.css", "body{color:red}")]
  });
  eq("an edit is an update, not a create", host.calls[calls].actions,
     [{ path: "style.css", action: "update" }]);
  eq("and the unchanged file is not sent",
     host.calls[calls].actions.some((action) => action.path === "index.html"), false);
  eq("the branch holds the edit",
     (await siteAt(host, "site"))["style.css"], "body{color:red}");

  const grown = await publish({
    host, branch: "site",
    files: [file("index.html", "one"), file("style.css", "body{color:red}"), file("new.html", "new")]
  });
  eq("a new path is a create", host.calls.at(-1).actions,
     [{ path: "new.html", action: "create" }]);
  eq("the commit is the one batch request", grown.requests, 1);

  await publish({ host, branch: "site", files: [file("index.html", "one")] });
  eq("a dropped path is deleted explicitly", host.calls.at(-1).actions,
     [{ path: "style.css", action: "delete" }, { path: "new.html", action: "delete" }]);
  eq("and gone from the branch", Object.keys(await siteAt(host, "site")), ["index.html"]);

  let refused = null;
  try {
    await publish({ host, branch: "site", files: original, orphan: true });
  } catch (err) { refused = err; }
  check("an orphan publish is refused where the host cannot replace history",
        !!refused && /cannot replace/.test(refused.message), refused && refused.message);
}
{
  const host = new Host();
  await publish({ host, branch: "site", files: [file("index.html", "x"), file("old.html", "y")] });
  await publish({ host, branch: "site", files: [file("index.html", "x")] });
  const site = await siteAt(host, "site");
  eq("a file that is gone from the site is gone from the tree",
     Object.keys(site), ["index.html"]);
}
{
  // The lane's whole point: a machine's disk and its site never share a ref.
  const host = new Host();
  const chunk = enc.encode("not html");
  await host.commit({ branch: "machine-1", message: "chunks", files: [
    { path: "chunks/0000", bytes: chunk, id: await blobId(chunk) }
  ] });
  await publish({ host, branch: "machine-1-site", files: [file("index.html", "html")] });

  const disk = await siteAt(host, "machine-1");
  const site = await siteAt(host, "machine-1-site");
  eq("the disk lane is untouched", Object.keys(disk), ["chunks/0000"]);
  eq("and the site lane holds only the site", Object.keys(site), ["index.html"]);
  check("they are different commits",
        (await host.resolveRef("machine-1")).commit !== (await host.resolveRef("machine-1-site")).commit);
}
{
  const host = new Host();
  let refused = null;
  try { await publish({ host, branch: "site", files: [] }); } catch (err) { refused = err.message; }
  check("publishing nothing is refused rather than committed", refused !== null);
  check("with a reason a person can act on", /nothing to publish/.test(refused || ""), refused);

  let noBranch = null;
  try { await publish({ host, files: [file("a", "b")] }); } catch (err) { noBranch = err.message; }
  check("and so is publishing to no branch in particular", noBranch !== null);
}
{
  const host = new Host();
  const many = Array.from({ length: 40 }, (_, i) => file(`page-${i}.html`, `page ${i}`));
  const result = await publish({ host, branch: "site", files: many });
  eq("a site of forty files is one commit", host.calls.length, 1);
  eq("holding all of them", result.files, 40);
  const site = await siteAt(host, "site");
  eq("and they are all there", Object.keys(site).length, 40);
  eq("in order", Object.keys(site)[0], "page-0.html");
}
{
  const events = [];
  const host = new Host();
  await publish({
    host, branch: "site", files: [file("index.html", "x")],
    onEvent: (event) => events.push(event.type)
  });
  eq("it says what it is doing", events, ["publishing", "published"]);
}

{
  // Two things a real host taught this lane, both of which an in-memory double
  // is constitutionally unable to teach: a repository that has never had a
  // commit is not a repository with a missing branch, and it refuses every write
  // to the git data API until it has one.
  const empty = new Host();
  empty.emptyUntilSeeded = true;
  const original = empty.commit.bind(empty);
  let refusals = 0;
  empty.commit = async (options) => {
    if (empty.emptyUntilSeeded) {
      refusals++;
      empty.emptyUntilSeeded = false;
      const err = new Error("POST /git/blobs -> 409 Git Repository is empty.");
      err.status = 409;
      throw err;
    }
    return original(options);
  };

  let failed = null;
  try {
    await publish({ host: empty, branch: "site", files: [file("index.html", "x")] });
  } catch (err) { failed = err.message; }
  eq("a host that refuses an empty repository is met once", refusals, 1);
  check("and the refusal reaches the caller rather than being swallowed",
        /empty/i.test(failed || ""), failed);
  check("with the status it came with", /409/.test(failed || ""), failed);
}

console.log("\nescaping what goes into a published page");
{
  eq("markup characters are escaped", escapeHtml(`<script>alert("x")</script> & 'y'`),
     "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;");
  eq("an ordinary job name is unchanged", escapeHtml("Resume v0.2"), "Resume v0.2");
  eq("numbers become text", escapeHtml(42), "42");
}

// A project named like a site, beside the project its name points at:
// publishing replaced its whole tree with the site.
console.log("a project named like a site");
{
  eq("a machine is a project's branch", isProjectTree(["manifest.json", "objects/ab/cd", "project/main.tex"]), true);
  eq("so is a machine that has written no chunk yet", isProjectTree(["manifest.json", "project/main.tex"]), true);
  eq("and a project made without its machine", isProjectTree(["project/main.tex", "project/refs.bib"]), true);
  eq("a site is not, even with a manifest.json of its own", isProjectTree(["index.html", "manifest.json", "app.js"]), false);
  eq("nor is an empty tree", isProjectTree([]), false);
  const host = new Host();
  const page = enc.encode("a project's main.tex");
  await host.commit({ branch: "notes-site", message: "project: a new project",
    files: [{ path: "project/main.tex", bytes: page, id: await blobId(page) }] });
  const head = host.branches.get("notes-site");
  let refused = null;
  try { await publish({ host, branch: "notes-site", files: [file("index.html", "<h1>notes</h1>")] }); } catch (err) { refused = err; }
  check("publishing over a project is refused, by name", !!refused && /notes-site holds a project/.test(refused.message), refused && refused.message);
  check("and writes nothing", host.branches.get("notes-site") === head && host.calls.length === 1);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
process.exit(0);
