// The review record (src/tex/review.js): comments and suggested changes on a
// project, kept on `<branch>-review` and never on the project's branch.
// Checked here: that a thread finds its text again after the file moved
// under it (and says so when the text is gone, rather than pointing at the
// wrong place), that every change is by id so two writers' changes both
// land, that the record survives being read back, and that a write refused
// for a moved ref replays on the newer record -- against the in-memory
// GitHub the smoke tests drive (tools/fake-git-host.mjs).

import http from "node:http";
import {
  anchorAt, locate, addThread, reply, resolve, reopen, removeThread, renameFile, openThreads,
  emptyReview, normalizeReview, readReview, updateReview, ReviewReads, reviewRef, REVIEW_FILE
} from "./tex/review.js";
import { createHost } from "./host/index.js";
import { blobId } from "./core/objectid.js";
import { createFakeGitHost } from "../tools/fake-git-host.mjs";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want),
  `got ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`);

const text = [
  "\\section{Introduction}",
  "We study the method. The method is new.",
  "",
  "\\section{Results}",
  "The method is fast."
].join("\n") + "\n";

console.log("anchoring");
{
  const second = text.indexOf("The method is new");
  const anchor = anchorAt(text, second, second + "The method".length);
  eq("an anchor keeps the quote, its line, and what surrounds it",
     [anchor.quote, anchor.line, anchor.before.endsWith("We study the method. "), anchor.after.startsWith(" is new.")],
     ["The method", 2, true, true]);
  eq("found where it was", locate(text, anchor), { from: second, to: second + 10 });
  const edited = "% a new first line\n" + text.replace("We study", "Here we study");
  const moved = edited.indexOf("The method is new");
  eq("found again after lines were added above it and its line edited", locate(edited, anchor), { from: moved, to: moved + 10 });
  const third = text.indexOf("The method is fast");
  eq("of three occurrences, the one whose surroundings fit",
     locate(text, anchorAt(text, third, third + 10)), { from: third, to: third + 10 });
  eq("text that is gone leaves the thread detached, pointing nowhere",
     locate(text.replace("The method is new", "It is new"), anchorAt(text, second, second + "The method is new".length)), null);
  const at = text.indexOf("\\section{Results}");
  const insertion = anchorAt(text, at, at);
  eq("an empty quote (a suggestion to insert) is the place between its surroundings", locate("% top\n" + text, insertion),
     { from: at + 6, to: at + 6 });
  eq("an empty file", locate("", anchorAt("", 0, 0)), { from: 0, to: 0 });
}

console.log("\nthreads, changed by id");
{
  const a = anchorAt(text, 0, 10);
  let r = addThread(emptyReview(), { id: "t1", file: "main.tex", anchor: a, text: "Shorter title?", author: "ana", when: "2026-12-02T10:00:00Z" });
  r = addThread(r, { id: "t2", kind: "suggestion", file: "main.tex", anchor: a, replacement: "\\section{Intro}", text: "", author: "ben", when: "2026-12-02T10:01:00Z" });
  eq("a comment with its first message; a suggestion with its replacement", r.threads.map((t) => [t.id, t.kind, t.messages.length, t.replacement ?? null]),
     [["t1", "comment", 1, null], ["t2", "suggestion", 0, "\\section{Intro}"]]);
  eq("adding a thread twice (a replay) keeps one", addThread(r, { id: "t1", file: "x", anchor: a, author: "x", when: "" }).threads.length, 2);
  r = reply(r, "t1", { id: "m2", author: "ben", when: "2026-12-02T10:02:00Z", text: "Agreed." });
  eq("a reply", r.threads[0].messages.map((m) => m.author), ["ana", "ben"]);
  eq("a replayed reply is kept once", reply(r, "t1", { id: "m2", author: "ben", when: "", text: "Agreed." }).threads[0].messages.length, 2);
  r = resolve(r, "t2", { by: "ana", when: "2026-12-02T10:03:00Z", outcome: "accepted" });
  eq("a suggestion accepted", r.threads[1].resolved, { by: "ana", when: "2026-12-02T10:03:00Z", outcome: "accepted" });
  eq("open threads", openThreads(r).map((t) => t.id), ["t1"]);
  eq("reopened", openThreads(reopen(r, "t2")).length, 2);
  eq("removed", removeThread(r, "t1").threads.map((t) => t.id), ["t2"]);
  eq("a renamed file's threads follow it", renameFile(r, "main.tex", "thesis.tex").threads.map((t) => t.file), ["thesis.tex", "thesis.tex"]);
  eq("a renamed folder's too", renameFile(addThread(r, { id: "t3", file: "ch/one.tex", anchor: a, author: "a", when: "" }), "ch", "chapters").threads[2].file, "chapters/one.tex");
  const broken = normalizeReview({ threads: [{ id: "x" }, null, { id: "ok", file: "a.tex", anchor: { quote: "q" }, kind: "weird", resolved: { outcome: "nonsense" } }] });
  eq("a damaged record keeps what is whole, made safe", broken.threads.map((t) => [t.id, t.kind, t.resolved && t.resolved.outcome]), [["ok", "comment", "resolved"]]);
  eq("and nonsense is an empty record", normalizeReview("nonsense"), emptyReview());
}

console.log("\nthe record on <branch>-review");
{
  const fake = createFakeGitHost({ owner: "ana", repo: "papers", login: "ana" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const host = createHost("github", { token: "t", owner: "ana", repo: "papers", endpoint: `http://127.0.0.1:${server.address().port}` });
    eq("no record yet reads as empty", (await readReview(host, "thesis")).review, emptyReview());
    const a = anchorAt(text, 0, 10);
    await updateReview(host, "thesis", (r) => addThread(r, { id: "t1", file: "main.tex", anchor: a, text: "First.", author: "ana", when: "w" }),
      { message: "comment on main.tex" });
    const snap = fake.snapshot(reviewRef("thesis"));
    eq("written to the branch's -review ref, review.json alone, in the record's words",
       [snap.paths, /^review: comment on main\.tex/.test(snap.messages[0])], [[REVIEW_FILE], true]);
    check("and nothing on the project's own branch", fake.snapshot("thesis") === null);
    eq("read back", (await readReview(host, "thesis")).review.threads.map((t) => t.messages[0].text), ["First."]);

    // Another writer lands first: the refused write is replayed on theirs.
    const real = host.commit.bind(host);
    let raced = false;
    host.commit = async (options) => {
      if (!raced) {
        raced = true;
        const other = createHost("github", { token: "t", owner: "ana", repo: "papers", endpoint: host.endpoint });
        await updateReview(other, "thesis", (r) => reply(r, "t1", { id: "theirs", author: "ben", when: "w", text: "Theirs." }));
      }
      return real(options);
    };
    const after = await updateReview(host, "thesis", (r) => reply(r, "t1", { id: "mine", author: "ana", when: "w", text: "Mine." }), { retryDelayMs: 0 });
    eq("two people replying at once: both replies land", after.threads[0].messages.map((m) => m.text), ["First.", "Theirs.", "Mine."]);
    eq("on the branch too", (await readReview(host, "thesis")).review.threads[0].messages.map((m) => m.id), ["t1.0", "theirs", "mine"]);
    const before = fake.snapshot(reviewRef("thesis")).head;
    await updateReview(host, "thesis", (r) => r);
    eq("a change that changes nothing makes no commit", fake.snapshot(reviewRef("thesis")).head, before);

    // The page's check read the record while a comment was being resolved,
    // came back last, and the comment was open again until the next check.
    const reads = new ReviewReads();
    const early = reads.begin();
    const old = await readReview(host, "thesis");
    let made = null;
    await updateReview(host, "thesis", (r) => resolve(r, "t1", { by: "ana", when: "w", outcome: "resolved" }),
      { onCommit: (m) => { made = m; reads.wrote(m); } });
    const landed = fake.snapshot(reviewRef("thesis"));
    eq("a write says the commit it made and the one it stands on", [made.commit, made.parent], [landed.head, old.commit]);
    check("a read sent before a write landed is not taken after it", !early(old.commit) && !early(made.commit));
    check("nor one sent after that still answers the head written over", !reads.begin()(old.commit));
    check("and the head it wrote, or a newer one, is", reads.begin()(made.commit) && reads.begin()("f".repeat(40)));
    const kept = { review: (await readReview(host, "thesis")).review, commit: made.commit, blob: made.blob };
    check("what a write tells is what a read of it says", (await readReview(host, "thesis", { since: kept })) === kept &&
      (await readReview(host, "thesis")).blob === made.blob);
    let told = false;
    await updateReview(host, "thesis", (r) => r, { onCommit: () => { told = true; } });
    check("a change that changes nothing tells of no commit", !told);

    // A project named "notes-review" beside a project "notes": the review
    // read it as a record with no comments yet, and the first comment on
    // notes replaced its whole tree with review.json (GitHub's commit).
    const page = new TextEncoder().encode("a project's main.tex");
    await host.commit({ branch: "notes-review", message: "project: a new project",
      files: [{ path: "project/main.tex", bytes: page, id: await blobId(page) }], parent: null, branchExists: false });
    const project = fake.snapshot("notes-review");
    let refused = null;
    try { await readReview(host, "notes"); } catch (err) { refused = err; }
    check("a branch of that name holding anything else is not read as the record",
      refused && /notes-review is a branch of its own, not the comments of notes/.test(refused.message), refused && refused.message);
    refused = null;
    try {
      await updateReview(host, "notes", (r) => addThread(r, { id: "n1", file: "main.tex", anchor: a, text: "Hi.", author: "ana", when: "w" }),
        { retryDelayMs: 0 });
    } catch (err) { refused = err; }
    check("nor written over", !!refused);
    eq("the project is as it was", [fake.snapshot("notes-review").head, fake.snapshot("notes-review").paths], [project.head, ["project/main.tex"]]);
  } finally {
    server.close();
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
