// The editor's 30-second check, and what it costs on GitHub.
//
// Every 30 s a shown editor tab looked for others' changes (app/tex.js
// takeIncoming()) and its Review looked for others' comments
// (app/review.js): the branch's head was two requests, the review record
// four, so a tab left open spent about 720 requests an hour of GitHub's
// 5,000 finding nothing. Now one listing names the branch and its helper
// refs (headsWithPrefix()), asked again with its ETag, and a 304 -- what
// almost every round gets -- is not counted against the rate limit
// (measured on github.com: authorized 304s left X-RateLimit-Used where it
// was). A head that moved is read as before, but the project folder's own
// tree id (projectTreeId()) says whether the project moved at all -- the
// machine lane's syncs move the head every two idle minutes without it --
// and Review does not read a record whose head it has read. Each is
// checked here against the in-memory GitHub the smoke tests drive, which
// answers matching-refs with ETags and one tree level as GitHub does.
//
// Run with: node src/test-tex-watch.mjs

import http from "node:http";
import { createHost } from "./host/index.js";
import { blobId } from "./core/objectid.js";
import { commit, projectIndexAt, projectTreeId, projectIndexOfTree } from "./tex/project.js";
import { readReview, updateReview, addThread, anchorAt } from "./tex/review.js";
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

const enc = (text) => new TextEncoder().encode(text);
const fake = createFakeGitHost({ owner: "ana", repo: "papers", login: "ana" });
const server = http.createServer((req, res) => fake.handle(req, res, req.url));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const host = createHost("github", { token: "t", owner: "ana", repo: "papers", endpoint: `http://127.0.0.1:${server.address().port}` });
const cost = async (fn) => { const before = host.requestCount; const value = await fn(); return { value, requests: host.requestCount - before }; };

/** A machine-lane commit: its manifest and an object, the project's files carried as they are. */
async function machineSync(branch, n) {
  const head = await host.resolveRef(branch);
  const tree = await host.readTree(head.tree);
  const manifest = enc(`{"sync":${n}}`), chunk = enc(`chunk ${n}`);
  const files = tree.filter((e) => e.path.startsWith("project/")).map((e) => ({ path: e.path, id: e.id, skipUpload: true }));
  files.push({ path: "manifest.json", bytes: manifest, id: await blobId(manifest) });
  files.push({ path: `objects/${n}`, bytes: chunk, id: await blobId(chunk) });
  await host.commit({ branch, message: `sync ${n}: 1 chunk`, files, parent: head.commit, branchExists: true });
}

try {
  console.log("one listing for the branch and its helpers");
  {
    const first = await commit(host, { branch: "thesis", index: new Map(), writes: [{ path: "main.tex", bytes: enc("one\n") }] });
    eq("a commit says the head it was made on: none for the first", first.parent, null);
    const second = await commit(host, { branch: "thesis", index: first.index, writes: [{ path: "main.tex", bytes: enc("two\n") }] });
    eq("and the one before for the next", second.parent, first.commit);
    await updateReview(host, "thesis", (r) => addThread(r, { id: "t1", file: "main.tex", anchor: anchorAt("two\n", 0, 3), text: "Hm.", author: "ana", when: "w" }));
    await commit(host, { branch: "thesis2", index: new Map(), writes: [{ path: "x.tex", bytes: enc("x\n") }] });

    const a = await cost(() => host.headsWithPrefix("thesis"));
    eq("one request names the branch and its review ref", [a.requests, a.value.heads.get("thesis"), a.value.heads.has("thesis-review"), a.value.changed],
       [1, second.commit, true, true]);
    check("a branch that only starts the same is listed too, and harmless", a.value.heads.has("thesis2"));
    const notModified = fake.notModified();
    const b = await cost(() => host.headsWithPrefix("thesis"));
    eq("asked again with nothing moved: a 304, the same heads", [b.requests, b.value.changed, b.value.heads.get("thesis"), fake.notModified() - notModified],
       [1, false, second.commit, 1]);
    await updateReview(host, "thesis", (r) => addThread(r, { id: "t2", file: "main.tex", anchor: anchorAt("two\n", 0, 3), text: "Hm?", author: "ben", when: "w" }));
    const c = await host.headsWithPrefix("thesis");
    check("a comment moves the review ref, and the listing says so", c.changed && c.heads.get("thesis-review") !== a.value.heads.get("thesis-review") &&
      c.heads.get("thesis") === second.commit);
    const reread = await host.headsWithPrefix("thesis");
    check("and is the new 304 after that", !reread.changed && reread.heads.get("thesis-review") === c.heads.get("thesis-review"));
    eq("the answer is a copy: changing it changes nothing kept", (reread.heads.delete("thesis"), (await host.headsWithPrefix("thesis")).heads.has("thesis")), true);
  }

  console.log("\nthe project folder's own id");
  {
    const ref = await host.resolveRef("thesis");
    const t1 = await cost(() => projectTreeId(host, ref));
    eq("one request, one level of the root", t1.requests, 1);
    const whole = await projectIndexAt(host, ref);
    const own = await projectIndexOfTree(host, t1.value);
    eq("the folder's files are the project's files, as the whole tree lists them", [...own], [...whole]);
    await machineSync("thesis", 1);
    const afterSync = await host.resolveRef("thesis");
    check("a machine sync moves the head", afterSync.commit !== ref.commit);
    eq("but not the project folder", await projectTreeId(host, afterSync), t1.value);
    const index = await projectIndexAt(host, afterSync);
    await commit(host, { branch: "thesis", index, writes: [{ path: "refs.bib", bytes: enc("@misc{a}\n") }] });
    const afterEdit = await host.resolveRef("thesis");
    const t2 = await projectTreeId(host, afterEdit);
    check("an edit moves it", t2 && t2 !== t1.value);
    eq("and its files are read from it", [...(await projectIndexOfTree(host, t2)).keys()].sort(), ["main.tex", "refs.bib"]);
    await commit(host, { branch: "bare", index: new Map(), writes: [{ path: "a.tex", bytes: enc("a\n") }] });
    const machineOnly = enc("{}");
    await host.commit({ branch: "machine-only", message: "create machine on x", files: [{ path: "manifest.json", bytes: machineOnly, id: await blobId(machineOnly) }],
      parent: null, branchExists: false });
    eq("a branch with no project folder: null, and an empty index", [await projectTreeId(host, await host.resolveRef("machine-only")), (await projectIndexOfTree(host, null)).size], [null, 0]);
    const noLevels = { readTree: host.readTree.bind(host) };
    eq("a host that cannot read one level cannot say", await projectTreeId(noLevels, afterEdit), undefined);
  }

  console.log("\nReview reads only a record whose head moved");
  {
    const first = await cost(() => readReview(host, "thesis"));
    eq("read whole: the head (two), the tree, the file", first.requests, 4);
    const again = await cost(() => readReview(host, "thesis", { since: first.value }));
    check("the same head: the record read last time, and only the head asked", again.requests === 2 && again.value === first.value, `${again.requests} requests`);
    await updateReview(host, "thesis", (r) => addThread(r, { id: "t3", file: "main.tex", anchor: anchorAt("two\n", 0, 3), text: "Ok.", author: "ana", when: "w" }));
    const moved = await cost(() => readReview(host, "thesis", { since: first.value }));
    check("a head that moved is read whole", moved.requests === 4 && moved.value.review.threads.length === 3);
  }
} finally {
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
