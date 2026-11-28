// Tests for what the projects page keeps beside the branches: the record of
// titles, tags and bins (src/tex/meta.js), the templates a project can start
// from (src/tex/templates.js), and the hand-off of a new project's files to
// the editor (src/tex/seed.js).
//
// The record is one file on a branch of its own, written by every tab that
// renames or tags. Two tabs writing at once is the case that loses data: the
// second commit is built on the first's parent and refused, and unless the
// change is replayed on the new head one tab's tag silently vanishes. The
// host double below refuses a stale parent as GitHub's fast-forward check
// does, and one write is raced in on purpose. The same writes then go
// through the real GitHub adapter against the in-memory host.
//
// Run with: node src/test-tex-meta.mjs

import http from "node:http";
import {
  META_REF, META_FILE, emptyMeta, normalizeMeta, tagName, setTitle, setArchived, setTrashed,
  addTag, renameTag, deleteTag, setTagged, setTagColor, forget, withMeta, tagCounts, readMeta, updateMeta,
  setSettings, copySettings
} from "./tex/meta.js";
import { projectsOf, branchProblem } from "./tex/projects.js";
import { TEMPLATES, templateFiles } from "./tex/templates.js";
import { memorySeedStore, putSeed, takeSeed, dropSeed, SEED_TTL_MS } from "./tex/seed.js";
import { isTreePath } from "./tex/project.js";
import { createHost } from "./host/index.js";
import { createFakeGitHost } from "../tools/fake-git-host.mjs";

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
async function throws(name, fn, pattern) {
  try { await fn(); check(name, false, "did not throw"); }
  catch (err) { check(name, pattern.test(err.message), err.message); }
}

// ------------------------------------------------------------ the record

console.log("normalizeMeta");
{
  eq("nothing is an empty record", normalizeMeta(null), emptyMeta());
  const m = normalizeMeta({
    version: 7, extra: 1,
    tags: { " Thesis  work ": { color: "#123456" }, bad: { color: "red" }, "": {} },
    projects: {
      a: { title: "  A paper ", tags: ["Thesis work", "new", "new", ""], archived: true, junk: 1 },
      b: { title: "", archived: "yes", trashed: -1 },
      c: "nonsense"
    }
  });
  eq("tags trimmed, bad colours replaced, a project's undefined tag defined",
     Object.keys(m.tags), ["Thesis work", "bad", "new"]);
  eq("a valid colour kept", m.tags["Thesis work"].color, "#123456");
  check("an invalid colour replaced", /^#[0-9A-F]{6}$/i.test(m.tags.bad.color));
  eq("an entry keeps what it says", m.projects.a, { title: "A paper", tags: ["Thesis work", "new"], archived: true });
  check("an entry that says nothing is dropped", !("b" in m.projects) && !("c" in m.projects));
  eq("tagName", [tagName("  a   b "), tagName(""), tagName("x".repeat(60)).length], ["a b", "", 40]);
}

console.log("changes");
{
  let m = emptyMeta();
  m = setTitle(m, "paper", "My Paper", "paper");
  eq("a title", m.projects.paper, { title: "My Paper" });
  eq("the branch's own title removes the entry", setTitle(m, "paper", "paper", "paper").projects, {});
  eq("an empty title too", setTitle(m, "paper", "  ", "paper").projects, {});
  const archived = setArchived(m, "paper", true);
  eq("archive", archived.projects.paper, { title: "My Paper", archived: true });
  const trashed = setTrashed(archived, "paper", 1000);
  eq("the bin takes it out of the archive", trashed.projects.paper, { title: "My Paper", trashed: 1000 });
  eq("and archiving takes it out of the bin", setArchived(trashed, "paper", true).projects.paper, { title: "My Paper", archived: true });
  eq("restore", setTrashed(trashed, "paper", null).projects.paper, { title: "My Paper" });
  check("changes do not touch their input", !m.projects.paper.archived && !archived.projects.paper.trashed);

  let t = setTagged(emptyMeta(), "paper", "thesis", true);
  t = setTagged(t, "other", "thesis", true);
  t = setTagged(t, "paper", "draft", true);
  eq("tagging defines the tag", Object.keys(t.tags).sort(), ["draft", "thesis"]);
  eq("tags sorted on the entry", t.projects.paper.tags, ["draft", "thesis"]);
  eq("untag", setTagged(t, "paper", "draft", false).projects.paper.tags, ["thesis"]);
  const renamed = renameTag(t, "thesis", "PhD");
  eq("rename moves every use", [renamed.projects.paper.tags, renamed.projects.other.tags], [["PhD", "draft"], ["PhD"]]);
  check("and keeps the colour", renamed.tags.PhD.color === t.tags.thesis.color && !renamed.tags.thesis);
  const merged = renameTag(t, "draft", "thesis");
  eq("renaming onto an existing tag merges", merged.projects.paper.tags, ["thesis"]);
  const gone = deleteTag(t, "thesis");
  eq("delete takes it off every project, and an entry left empty goes",
     [gone.projects.paper.tags, "other" in gone.projects, "thesis" in gone.tags], [["draft"], false, false]);
  eq("addTag is a no-op for an existing tag", addTag(t, "draft"), t);
  eq("a tag's colour", setTagColor(t, "draft", "#abcdef").tags.draft.color, "#abcdef");
  eq("not a colour, no change", setTagColor(t, "draft", "blue"), t);
  eq("forget", Object.keys(forget(t, "paper").projects), ["other"]);
  check("a tag needs a name", (() => { try { addTag(t, " "); return false; } catch { return true; } })());
}

console.log("withMeta");
{
  const rows = projectsOf({ defaultBranch: "main", branches: [
    { name: "main" }, { name: META_REF, message: "projects: update" },
    { name: "a", when: "2026-11-20T00:00:00Z" }, { name: "b-c", when: "2026-11-21T00:00:00Z" }
  ] });
  eq("the record's own branch is not a project", rows.map((r) => r.branch), ["b-c", "a"]);
  let m = setTitle(emptyMeta(), "a", "Alpha", "a");
  m = setTagged(m, "a", "x", true);
  m = setTrashed(m, "b-c", 5);
  const out = withMeta(rows, m);
  eq("a title from the record", out.find((r) => r.branch === "a").title, "Alpha");
  eq("a title from the branch otherwise", out.find((r) => r.branch === "b-c").title, "b c");
  eq("tags and bins", out.map((r) => [r.branch, r.tags, r.archived, r.trashed]), [["b-c", [], false, 5], ["a", ["x"], false, null]]);
  eq("tag counts", tagCounts(out), { x: 1 });
  check("the record's branch name cannot be a project's", /keeps titles/.test(branchProblem(META_REF, new Set())));
}

// ------------------------------------------------------------ writing it

/** Fast-forward-only, like GitHub; `raceOnce` lands another writer's commit just before ours. */
class Host {
  constructor() { this.refs = new Map(); this.commits = new Map(); this.objects = new Map(); this.n = 0; this.writes = 0; this.raceOnce = null; }
  async resolveRef(b) { const c = this.refs.get(b); return c ? { commit: c, tree: this.commits.get(c).tree } : null; }
  async readTree(t) { for (const c of this.commits.values()) if (c.tree === t) return c.files; return []; }
  async readObject(id) { return this.objects.get(id); }
  async commit({ branch, files, parent, message }) {
    if (this.raceOnce) { const r = this.raceOnce; this.raceOnce = null; await r(); }
    this.writes++;
    if ((this.refs.get(branch) || null) !== parent) { const e = new Error("Update is not a fast forward"); e.status = 422; throw e; }
    for (const f of files) this.objects.set(f.id, f.bytes);
    const id = `c${++this.n}`;
    this.commits.set(id, { tree: `t${this.n}`, files: files.map((f) => ({ path: f.path, id: f.id })), message });
    this.refs.set(branch, id);
    return { commit: id };
  }
}

console.log("updateMeta");
{
  const host = new Host();
  eq("an absent record reads empty", (await readMeta(host)).meta, emptyMeta());
  await updateMeta(host, (m) => m);
  eq("a change that changes nothing makes no commit, even the first", host.writes, 0);
  await updateMeta(host, (m) => setTitle(m, "paper", "Paper", "paper"), { message: "projects: rename paper" });
  const read = await readMeta(host);
  eq("the first write creates the branch with the one file", [host.refs.has(META_REF), host.commits.get(read.commit).files.map((f) => f.path)], [true, [META_FILE]]);
  eq("and reads back", read.meta.projects.paper, { title: "Paper" });
  const before = host.writes;
  await updateMeta(host, (m) => setTitle(m, "paper", "Paper", "paper"));
  eq("the same title again commits nothing", host.writes, before);

  // Another tab tags `paper` between this tab's read and its write.
  host.raceOnce = () => updateMeta(host, (m) => setTagged(m, "paper", "theirs", true), { retryDelayMs: 0 });
  const after = await updateMeta(host, (m) => setTagged(m, "paper", "mine", true), { retryDelayMs: 0 });
  eq("a raced write is replayed on the new head: both tags survive", after.projects.paper.tags, ["mine", "theirs"]);
  eq("as the branch says", (await readMeta(host)).meta.projects.paper.tags, ["mine", "theirs"]);

  const stuck = new Host();
  stuck.commit = async () => { stuck.writes++; const e = new Error("Update is not a fast forward"); e.status = 422; throw e; };
  await throws("a write refused every time gives up after its tries", () => updateMeta(stuck, (m) => setArchived(m, "x", true), { tries: 3, retryDelayMs: 0 }), /fast forward/);
  eq("three tries", stuck.writes, 3);
  const broken = new Host();
  broken.commit = async () => { broken.writes++; const e = new Error("Bad credentials"); e.status = 401; throw e; };
  await throws("another error is not retried", () => updateMeta(broken, (m) => setArchived(m, "x", true)), /credentials/);
  eq("one try", broken.writes, 1);
  // A replay waits, longer each time, for GitHub's ref reads to catch up.
  const slow = new Host();
  slow.commit = async () => { slow.writes++; const e = new Error("Update is not a fast forward"); e.status = 422; throw e; };
  const began = Date.now();
  await throws("replays wait between tries", () => updateMeta(slow, (m) => setArchived(m, "x", true), { tries: 3, retryDelayMs: 40 }), /fast forward/);
  check("40 ms, then 80 ms", Date.now() - began >= 110, String(Date.now() - began));
}

console.log("through the GitHub adapter and tools/fake-git-host.mjs");
{
  const fake = createFakeGitHost({ owner: "me", repo: "papers" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const host = createHost("github", { token: "t", owner: "me", repo: "papers", endpoint: `http://127.0.0.1:${server.address().port}` });
    await updateMeta(host, (m) => setTitle(setTagged(m, "paper", "draft", true), "paper", "论文", "paper"));
    await updateMeta(host, (m) => setArchived(m, "paper", true));
    const snap = fake.snapshot(META_REF);
    eq("the branch holds projects.json alone", snap.paths, [META_FILE]);
    eq("two commits", snap.messages.length, 2);
    eq("a title any script can hold", JSON.parse(snap.read(META_FILE).toString("utf8")).projects.paper,
       { title: "论文", tags: ["draft"], archived: true });
  } finally {
    server.close();
  }
}

// ------------------------------------------------------------ templates

console.log("templates");
{
  eq("five of them", TEMPLATES.map((t) => t.id), ["article", "report", "presentation", "letter", "cv"]);
  for (const t of TEMPLATES) {
    const { main, files } = templateFiles(t.id);
    const text = new TextDecoder().decode(files.find((f) => f.path === main).bytes);
    check(`${t.id}: its main file is a document`, /\\documentclass/.test(text) && /\\begin\{document\}/.test(text) && /\\end\{document\}\s*$/.test(text));
    check(`${t.id}: every path can be on a branch`, files.every((f) => isTreePath(f.path)));
    check(`${t.id}: no image or file outside its own text`, !/\\includegraphics/.test(files.map((f) => new TextDecoder().decode(f.bytes)).join("")));
    check(`${t.id}: a title and a description`, t.title && t.description && !/—/.test(t.description));
  }
  const report = templateFiles("report");
  const mainText = new TextDecoder().decode(report.files[0].bytes);
  for (const [, chapter] of mainText.matchAll(/\\include\{([^}]+)\}/g)) {
    check(`report: \\include{${chapter}} is a file of the template`, report.files.some((f) => f.path === `${chapter}.tex`));
  }
  const article = templateFiles("article");
  check("article: its \\bibliography is a file of the template", article.files.some((f) => f.path === "references.bib"));
  check("an unknown template is an error", (() => { try { templateFiles("nope"); return false; } catch { return true; } })());
}

// ------------------------------------------------------------ seeds

console.log("seeds");
{
  const store = memorySeedStore();
  const files = [{ path: "main.tex", bytes: new Uint8Array([1, 2]) }, { path: "fig/a.png", bytes: new Uint8Array([3]) }];
  const id = await putSeed(store, { branch: "paper", files, main: "main.tex" }, { now: 1000 });
  check("an id nobody guesses", /^[0-9a-f]{24}$/.test(id));
  eq("another branch's editor finds nothing", await takeSeed(store, id, "other", { now: 2000 }), null);
  const got = await takeSeed(store, id, "paper", { now: 2000 });
  eq("this branch's finds its files and main", [got.main, got.files.map((f) => f.path)], ["main.tex", ["main.tex", "fig/a.png"]]);
  await dropSeed(store, id);
  eq("used once", await takeSeed(store, id, "paper", { now: 2000 }), null);
  const old = await putSeed(store, { branch: "paper", files }, { now: 1000 });
  eq("a day old is too old", await takeSeed(store, old, "paper", { now: 1000 + SEED_TTL_MS }), null);
  eq("and cleared", (await store.keys()).includes(old), false);
  const stale = await putSeed(store, { branch: "x", files }, { now: 1000 });
  await putSeed(store, { branch: "y", files }, { now: 1000 + SEED_TTL_MS + 1 });
  eq("a new seed clears the old ones", (await store.keys()).includes(stale), false);
  await throws("a path no tree holds is refused", () => putSeed(store, { branch: "p", files: [{ path: ".git/config", bytes: new Uint8Array() }] }), /cannot be a project file/);
  await throws("a seed without files is refused", () => putSeed(store, { branch: "p", files: [] }), /needs files/);
  eq("no id, no seed", await takeSeed(store, null, "paper"), null);
}

console.log("where a project compiles");
{
  // A project remembers the engine and compiler it was last compiled with,
  // so it opens that way on any device (the editor's keepSettings()).
  let meta = setSettings(emptyMeta(), "paper", { engine: "github", compiler: "xelatex" });
  eq("an engine and a compiler are kept", meta.projects.paper, { engine: "github", compiler: "xelatex" });
  meta = setSettings(meta, "paper", { engine: "wasm" });
  eq("one changed, the other left as it was", meta.projects.paper, { engine: "wasm", compiler: "xelatex" });
  eq("a name the editor does not know changes nothing",
     setSettings(meta, "paper", { engine: "cloud", compiler: "context" }).projects.paper, { engine: "wasm", compiler: "xelatex" });
  eq("null removes, and an entry left empty goes", setSettings(meta, "paper", { engine: null, compiler: null }).projects.paper, undefined);
  eq("a record read back keeps them, and drops what it does not know",
     normalizeMeta({ projects: { a: { engine: "machine", compiler: "latex" }, b: { engine: "cloud", compiler: 3, title: "B" } } }).projects,
     { a: { engine: "machine", compiler: "latex" }, b: { title: "B" } });
  const titled = setTitle(meta, "paper", "My paper", "paper");
  eq("beside the title", titled.projects.paper, { engine: "wasm", compiler: "xelatex", title: "My paper" });
  eq("a copy compiles where its original does", copySettings(titled, "paper", "paper-2").projects["paper-2"],
     { engine: "wasm", compiler: "xelatex" });
  eq("a copy of a project with none has none", copySettings(titled, "other", "other-2").projects["other-2"], undefined);
  const [row, bare] = withMeta([{ branch: "paper", title: "paper" }, { branch: "x", title: "x" }], titled);
  eq("the projects page's rows carry them", [row.engine, row.compiler, bare.engine, bare.compiler], ["wasm", "xelatex", null, null]);

  // The main document too: a .tex at the project's root, as the editor's menu offers.
  const mained = setSettings(titled, "paper", { main: "supplement.tex" });
  eq("the main document is kept beside them", mained.projects.paper.main, "supplement.tex");
  eq("one in a folder, not a .tex, or a dot file is not",
     ["ch/one.tex", "refs.bib", ".tex", "../x.tex"].map((main) => setSettings(mained, "paper", { main }).projects.paper.main),
     ["supplement.tex", "supplement.tex", "supplement.tex", "supplement.tex"]);
  eq("a name with spaces and accents is", setSettings(mained, "paper", { main: "Résumé v2.tex" }).projects.paper.main, "Résumé v2.tex");
  eq("read back, kept; and dropped when it is no main document",
     [normalizeMeta({ projects: { a: { main: "main.tex" } } }).projects.a, normalizeMeta({ projects: { a: { main: "x/y.tex" } } }).projects.a],
     [{ main: "main.tex" }, undefined]);
  eq("a copy takes it", copySettings(mained, "paper", "paper-3").projects["paper-3"].main, "supplement.tex");
  eq("and the row has it", withMeta([{ branch: "paper", title: "paper" }], mained)[0].main, "supplement.tex");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
