// Tests for the GitHub engine: src/tex/actions.js and the workflow it starts
// (tools/actions/tex-compile.yml).
//
// A build is a conversation with three parts of GitHub's API -- the workflow
// file on the default branch, the dispatch and its run, and the build's
// `<branch>-pdf` ref -- and each part has an unpleasant answer the page must
// read right: a 404 that means "no workflow" or "no right to write one", a
// dispatch that does not say which run it started, a run cancelled by a
// newer build of the same branch, and a ref read just after the run that
// still answers the build before (GitHub's reads lag its writes). Each is
// played here by a fake shaped like those answers. The workflow file is read
// as well: the inputs the page sends must be the ones it declares, and its
// commit message the one the projects page hides `-pdf` refs by.
//
// Run with: node src/test-tex-actions.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ActionsBuilder, BuildError, pdfRef, supportsActions, buildId, WORKFLOW_PATH, WORKFLOW_FILE, LEGACY_WORKFLOW_PATH, LEGACY_WORKFLOW_FILE,
  BUILD_COMPILERS, IMAGE, SOURCE, pdfRefProblem, latexmkRuns
} from "./tex/actions.js";
import http from "node:http";
import { createHost } from "./host/index.js";
import { toBase64 } from "./host/adapter.js";
import { projectsOf } from "./tex/projects.js";
import { commit as projectCommit, projectIndexAt } from "./tex/project.js";
import { blobId } from "./core/objectid.js";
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
async function rejects(name, fn, test) {
  try { await fn(); check(name, false, "did not throw"); }
  catch (err) { check(name, test(err), `${err.kind}: ${err.message}`); }
}

// As the repository holds it: a Windows checkout (core.autocrlf) writes CRLF,
// and the checks that read the workflow's lines and run its scripts in a
// shell then failed or stopped with no summary.
const WORKFLOW = readFileSync(fileURLToPath(new URL("../tools/actions/tex-compile.yml", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const encode = (text) => new TextEncoder().encode(text);

function httpError(status, message = "") {
  const err = new Error(`${status} ${message}`);
  err.status = status;
  return err;
}

/**
 * GitHub as the builder meets it: a repository with a default branch, a
 * workflow file or none, runs that move through queued, in_progress and
 * completed one poll at a time, and refs read through the adapter's calls.
 */
// `publishedFirst`: the job reports its Publish step done one poll before
// the job itself completes, as GitHub does (the steps after it, then the
// job's own close, took 1-2 s on github.com).
// `actionsLag`: the runner has pushed <branch>-pdf, and the jobs API goes on
// saying the job is in progress, its Publish step queued, for that many
// polls more (measured on github.com: about a minute, twice).
// `watchable`: the host lists heads (headsWithPrefix(), GitHubHost's).
// `jobsFail`, `listingFail`: errors thrown by the next jobs requests and
// contents listings, in order (GitHub's 502s and 504s).
function fakeGitHub({ workflow = null, writable = true, runDetails = true, conclusion = "success",
                      staleReads = 0, polls = 2, wrongBuild = false, jobs404 = 0, publishedFirst = false,
                      actionsLag = 0, watchable = true, jobsFail = [], listingFail = [], legacy = null, refRace = 0 } = {}) {
  const calls = [];
  // Each contents listing's ref, as asked: a branch's name or a commit id.
  const listed = [];
  const files = new Map();
  if (workflow !== null) files.set(WORKFLOW_PATH, { text: workflow, sha: "wf1" });
  // The workflow under its old name (rrd-compile.yml).
  if (legacy !== null) files.set(LEGACY_WORKFLOW_PATH, { text: legacy, sha: "old1" });
  // The default branch's head (trunk), moved by each ref update, and what
  // the git data API was asked to make on it.
  let trunk = 1;
  const made = { trees: [], commits: [], updates: [] };
  const refs = new Map();
  const objects = new Map();
  let runs = [];
  let nextObject = 1;
  const put = (bytes) => { const id = `o${nextObject++}`; objects.set(id, bytes); return id; };

  // The runner, done: the build's files on <branch>-pdf as one commit.
  function land(run) {
    const job = run.inputs.main.replace(/\.tex$/, "");
    const record = { build: wrongBuild ? "someone-else" : run.inputs.build, branch: run.inputs.branch,
                     main: run.inputs.main, compiler: run.inputs.compiler, latexmk: 0, pdf: true };
    const tree = [
      { path: "build.json", id: put(encode(JSON.stringify(record))) },
      { path: `${job}.pdf`, id: put(encode("%PDF-1.5 fake")) },
      { path: `${job}.log`, id: put(encode("This is pdfTeX\nOutput written on main.pdf (1 page, 9 bytes).\n")) },
      { path: `${job}.synctex.gz`, id: put(new Uint8Array([31, 139])) },
      { path: "latexmk.txt", id: put(encode("Latexmk: All targets are up-to-date\n")) }
    ];
    const name = pdfRef(run.inputs.branch);
    const previous = refs.get(name);
    refs.set(name, { commit: `c${run.id}`, tree, stale: previous ? staleReads : 0, previous });
  }

  const host = {
    owner: "me", repo: "papers",
    base: (suffix = "") => `/repos/me/papers${suffix}`,
    async request(method, path, { body } = {}) {
      calls.push(`${method} ${path.replace(/\?.*$/, "")}`);
      if (method === "GET" && path === "/repos/me/papers") return { default_branch: "trunk" };
      if (method === "GET" && path.startsWith(`/repos/me/papers/contents/${LEGACY_WORKFLOW_PATH}`)) {
        if (!path.includes("ref=trunk")) throw httpError(400, "wrong ref");
        const file = files.get(LEGACY_WORKFLOW_PATH);
        if (!file) throw httpError(404, "Not Found");
        return { content: toBase64(encode(file.text)), sha: file.sha };
      }
      if (path.startsWith(`/repos/me/papers/contents/${WORKFLOW_PATH}`)) {
        if (method === "GET") {
          if (!path.includes("ref=trunk")) throw httpError(400, "wrong ref");
          const file = files.get(WORKFLOW_PATH);
          if (!file) throw httpError(404, "Not Found");
          return { content: toBase64(encode(file.text)), sha: file.sha };
        }
        if (method === "PUT") {
          if (!writable) throw httpError(404, "Not Found");
          if (files.has(WORKFLOW_PATH) && body.sha !== files.get(WORKFLOW_PATH).sha) throw httpError(409, "sha");
          files.set(WORKFLOW_PATH, { text: new TextDecoder().decode(Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0))), sha: "wf2" });
          host.put = body;
          return { content: {} };
        }
      }
      // The git data API on the default branch: the workflow moved to its new name.
      if (method === "POST" && path === "/repos/me/papers/git/trees") {
        if (!writable) throw httpError(404, "Not Found");
        made.trees.push(body);
        return { sha: `tree${made.trees.length}` };
      }
      if (method === "POST" && path === "/repos/me/papers/git/commits") {
        made.commits.push(body);
        return { sha: `move${made.commits.length}` };
      }
      if (method === "PATCH" && path === "/repos/me/papers/git/refs/heads/trunk") {
        made.updates.push(body);
        if (refRace > 0) { refRace--; trunk++; throw httpError(422, "Update is not a fast forward"); }
        for (const e of made.trees[made.trees.length - 1].tree) {
          if (e.sha === null) files.delete(e.path);
          else files.set(e.path, { text: e.content, sha: "moved" });
        }
        trunk++;
        return { object: { sha: body.sha } };
      }
      const dispatchOf = /\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
      if (method === "POST" && dispatchOf) {
        const named = `.github/workflows/${dispatchOf[1]}`;
        if (!files.has(named)) throw httpError(404, "Not Found");
        if (body.return_run_details && !runDetails) throw httpError(422, "Invalid request: return_run_details is not a permitted key");
        // GitHub refuses an input the default branch's workflow does not declare.
        const declared = new Set([...files.get(named).text.matchAll(/^ {6}([a-z]+):\n {8}description:/gm)].map((m) => m[1]));
        const unexpected = Object.keys(body.inputs).filter((name) => !declared.has(name));
        if (unexpected.length) throw httpError(422, `Unexpected inputs provided: ${JSON.stringify(unexpected)}`);
        for (const run of runs) if (run.inputs.branch === body.inputs.branch && run.status !== "completed") {
          // The workflow's concurrency group: a newer build cancels an older one.
          run.status = "completed"; run.conclusion = "cancelled";
        }
        const run = { id: 100 + runs.length, inputs: body.inputs, ref: body.ref, status: "queued", polls: 0, file: dispatchOf[1],
                      html_url: `https://github.com/me/papers/actions/runs/${100 + runs.length}` };
        runs.push(run);
        host.dispatched = body;
        return body.return_run_details ? { workflow_run_id: run.id, html_url: run.html_url } : null;
      }
      const runsOf = /\/actions\/workflows\/([^/?]+)\/runs/.exec(path);
      if (method === "GET" && runsOf) {
        // Each workflow's own runs, titled by its run-name: the old file's is "rrd compile".
        return { workflow_runs: runs.filter((r) => r.file === runsOf[1])
          .map((r) => ({ id: r.id, display_title: `${r.file === LEGACY_WORKFLOW_FILE ? "rrd" : "tex"} compile ${r.inputs.build}` })) };
      }
      const runMatch = /\/actions\/runs\/(\d+)\/(cancel|jobs)$/.exec(path);
      if (runMatch) {
        const run = runs.find((r) => r.id === Number(runMatch[1]));
        if (runMatch[2] === "jobs" && jobsFail.length) throw jobsFail.shift();
        // A run just named: GitHub can answer 404 for its jobs for a while.
        if (runMatch[2] === "jobs" && jobs404 > 0) { jobs404--; throw httpError(404, "Not Found"); }
        if (runMatch[2] === "cancel") { if (run.status !== "completed") { run.status = "completed"; run.conclusion = "cancelled"; } host.cancelled = run.id; return null; }
        // The run's compile job; the first poll finds none yet (no runner),
        // and a second job after it -- the repository's own TeX Live --
        // stays in progress, which the page must not wait for.
        if (run.polls++ === 0) return { jobs: [] };
        let steps = [{ name: "Compile", status: "completed", conclusion: "success" },
                     { name: `Publish to ${run.inputs.branch}-pdf`, status: "queued", conclusion: null }];
        if (run.status !== "completed") {
          if (publishedFirst && run.polls === polls + 1 && conclusion === "success") {
            land(run);
            run.status = "in_progress";
            steps = [steps[0], { ...steps[1], status: "completed", conclusion: "success" }];
          } else if (run.polls > polls + (publishedFirst ? 1 : 0)) {
            // The runner is done; with actionsLag the API says so later.
            if (actionsLag && conclusion === "success" && !run.landed) { land(run); run.landed = run.polls; }
            if (!actionsLag || run.polls > run.landed + actionsLag) {
              run.status = "completed"; run.conclusion = conclusion;
              if (conclusion === "success" && !publishedFirst && !actionsLag) land(run);
            } else run.status = "in_progress";
          } else run.status = "in_progress";
        }
        const jobs = [{ name: "compile", status: run.status, conclusion: run.conclusion || null, html_url: `${run.html_url}/job/1`, steps }];
        if (run.status === "completed" && run.conclusion === "success") jobs.push({ name: "the repository's TeX Live", status: "in_progress", conclusion: null });
        return { jobs };
      }
      // A branch's top folder (the contents API), lagging as ref reads do.
      const listing = /^\/repos\/me\/papers\/contents\?ref=([^&]+)$/.exec(path);
      if (method === "GET" && listing) {
        const asked = decodeURIComponent(listing[1]);
        listed.push(asked);
        if (listingFail.length) throw listingFail.shift();
        let ref = refs.get(asked);
        if (ref && ref.stale > 0) { ref.stale--; ref = ref.previous; }
        // A commit id, as GitHub's contents API takes one: never stale.
        if (!ref) {
          for (const r of refs.values()) {
            if (r.commit === asked) ref = r;
            else if (r.previous && r.previous.commit === asked) ref = r.previous;
          }
        }
        if (!ref) throw httpError(404, "No commit found for the ref");
        return ref.tree.map((e) => ({ type: "file", name: e.path, path: e.path, sha: e.id }))
          .concat([{ type: "dir", name: "state", path: "state", sha: "d1" }]);
      }
      throw httpError(500, `fake has no ${method} ${path}`);
    },
    async resolveRef(name) {
      calls.push(`ref ${name}`);
      if (name === "trunk") return { commit: `trunk${trunk}`, tree: `trunktree${trunk}` };
      const ref = refs.get(name);
      if (!ref) return null;
      if (ref.stale > 0) { ref.stale--; return ref.previous ? { commit: ref.previous.commit, tree: ref.previous.commit } : null; }
      return { commit: ref.commit, tree: ref.commit };
    },
    async readTree(id) {
      for (const ref of refs.values()) {
        if (ref.commit === id) return ref.tree.map((e) => ({ path: e.path, id: e.id, size: 0 }));
        if (ref.previous && ref.previous.commit === id) return ref.previous.tree.map((e) => ({ path: e.path, id: e.id, size: 0 }));
      }
      throw httpError(404, "tree");
    },
    async readObject(id) { return objects.get(id); },
    // GitHubHost's, minus the ETag: the heads whose names start with prefix.
    async headsWithPrefix(prefix) {
      calls.push(`heads ${prefix}`);
      const heads = new Map();
      for (const [name, ref] of refs) if (name.startsWith(prefix)) heads.set(name, ref.commit);
      return { heads, changed: true };
    },
    calls, files, runs, listed, made
  };
  if (!watchable) delete host.headsWithPrefix;
  return host;
}

const quick = (host, extra = {}) => new ActionsBuilder(host, {
  workflow: WORKFLOW, workflowUrl: "https://example.test/tex-compile.yml",
  pollMs: 1, sleep: async () => {}, ...extra
});

console.log("the workflow file and what the page sends");
{
  const declared = [...WORKFLOW.matchAll(/^ {6}([a-z]+):\n {8}description:/gm)].map((m) => m[1]);
  eq("the workflow declares the inputs the dispatch sends",
     declared.filter((n) => n !== "debug"), ["branch", "main", "compiler", "image", "build", "source", "clean", "xref", "halt"]);
  check("its run name carries the build id, which findRun() matches", /run-name: tex compile \$\{\{ inputs\.build \}\}/.test(WORKFLOW));
  check("its commit message is the one projects.js hides -pdf refs by", /commit -q -m "build: /.test(WORKFLOW));
  check("it pushes to <branch>-pdf and nowhere else",
        [...WORKFLOW.matchAll(/HEAD:refs\/heads\/([^"]+)"/g)].map((m) => m[1]).join() === "$BRANCH-pdf");
  // A branch or path is text the dispatcher chose; spliced into a script it
  // would be run as shell. Inputs reach scripts through env: only.
  const scripts = [];
  let block = null;
  for (const line of WORKFLOW.split(/\r?\n/)) {
    const indent = line.match(/^ */)[0].length;
    if (block && line.trim() && indent <= block.indent) block = null;
    if (block) { block.lines.push(line); continue; }
    const run = /^( *)(?:- )?run: (.*)$/.exec(line);
    if (run) {
      if (run[2].trim() === "|") scripts.push(block = { indent: run[1].length, lines: [] });
      else scripts.push({ lines: [run[2]] });
    }
  }
  eq("the workflow's seventeen scripts were found", scripts.length, 17);
  // A script handed to node in single quotes ends at its first quote: a
  // comment's "project/'s" cut the build record's script short on the
  // runner, and the suite, which runs that script itself, never saw it.
  const quoted = [...WORKFLOW.matchAll(/node -e '\r?\n([\s\S]*?)\r?\n *'/g)].map((m) => m[1]);
  eq("each of the three scripts quoted for node holds no quote of its own",
     [quoted.length, quoted.filter((body) => body.includes("'")).length], [3, 0]);
  check("no script has an expression spliced into it", scripts.every((s) => !s.lines.join("\n").includes("${{")));
  for (const compiler of BUILD_COMPILERS) {
    check(`it knows ${compiler}`, new RegExp(`${compiler}\\)\\s+echo "LATEXMK_ENGINE=`).test(WORKFLOW));
  }
  // What every later build restores must be out of a document's reach: TeX
  // runs as nobody, and the whole tree is cached before anything compiles;
  // the repository's own copy is rebuilt from the whole tree, after the PDF.
  check("TeX runs as nobody, with no network", /unshare --net -- setpriv --reuid=65534 --regid=65534/.test(WORKFLOW));
  const stepNames = [...WORKFLOW.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
  const at = (name) => stepNames.indexOf(name);
  check("the whole tree is kept in the cache before the compile",
        at("Keep the whole of TeX Live in the cache") >= 0 && at("Keep the whole of TeX Live in the cache") < at("Compile"));
  check("the repository's own copy is rebuilt after the PDF is published",
        at("Publish to <branch>-pdf") < at("Rebuild the repository's TeX Live") &&
        at("Rebuild the repository's TeX Live") < at("Keep the repository's TeX Live in the cache"));
  check("what a compile wrote is published under state/ for the next build", /out\/state\//.test(WORKFLOW) &&
        /git -C "\$prev" archive FETCH_HEAD state/.test(WORKFLOW));
  // latexmk keeps a record of the failed run and, with the sources unchanged, answered a
  // retry "Nothing to do" (measured on github.com: every retry on the whole tree failed).
  check("a retry forces latexmk past its record of the failed run",
        WORKFLOW.split("compile_once again").length === 4 && WORKFLOW.includes('force="-g"') &&
        WORKFLOW.includes('rm -f "work/project/$JOB_DIR/$JOB.fdb_latexmk"'));
  check("a carried file never replaces one the branch holds", /if \[ ! -e "work\/project\/\$f" \]/.test(WORKFLOW));
  // GitHub keeps one job waiting and cancels the one it replaces: a rebuild
  // reading its own run's trace alone lost the files of builds that
  // finished together (measured: fqdoa fell back to the whole tree twice).
  check("the rebuild reads every kept build's trace, not its run's alone",
        /actions\/artifacts\?name=rrd-trace/.test(WORKFLOW) && !/download-artifact/.test(WORKFLOW));
  check("and runs in a queue of its own, never cancelled by a newer build",
        /group: rrd-own-texlive-[^\n]+\n\s+cancel-in-progress: false/.test(WORKFLOW));
  eq("the page asks for the full image, from the Actions cache", [IMAGE.split("@")[0], SOURCE], ["latest", "cache"]);
  // latest becomes TeX Live 2027 in a few months; the machine and the tab are 2026.
  check("pinned by digest, so a release does not move it", /^latest@sha256:[0-9a-f]{64}$/.test(IMAGE), IMAGE);
  const tagCheck = new RegExp(WORKFLOW.match(/grep -Eq '(\^\[A-Za-z0-9\._-\][^']*)'/)[1]);
  check("which the workflow accepts", tagCheck.test(IMAGE) && tagCheck.test("latest") && tagCheck.test("TL2026-historic"));
  check("and nothing else", !tagCheck.test("latest@sha256:abc") && !tagCheck.test("x;rm -rf") && !tagCheck.test("a/b"));
  check("a build id is URL- and name-safe", /^[a-z0-9]+-[a-z0-9]{4}$/.test(buildId(Date.UTC(2026, 10, 27), () => 0.5)));
  eq("pdfRef", pdfRef("My-CV"), "My-CV-pdf");
  check("GitHub runs workflows", supportsActions(createHost("github", { token: "t", owner: "o", repo: "r" })));
  check("GitLab does not, this way", !supportsActions(createHost("gitlab", { token: "t", owner: "o", repo: "r" })));
  const rows = projectsOf({ defaultBranch: "trunk", branches: [
    { name: "paper", when: null }, { name: "paper-pdf", when: null, message: "build: main.tex (pdflatex) from abc" }] });
  eq("a build's ref is not a project", rows.map((r) => [r.branch, r.pdf]), [["paper", "paper-pdf"]]);
}

console.log("setting up the workflow");
{
  const none = quick(fakeGitHub());
  eq("no workflow on the default branch", await none.status(),
     { installed: false, current: false, defaultBranch: "trunk", sha: null, legacy: null });
  const host = fakeGitHub();
  const builder = quick(host);
  await builder.install();
  eq("installed on the default branch", host.put.branch, "trunk");
  check("as a new file (no sha)", !("sha" in host.put));
  eq("and then it is there and current", await builder.status(),
     { installed: true, current: true, defaultBranch: "trunk", sha: "wf2", legacy: null });

  const old = fakeGitHub({ workflow: "name: rrd compile\n# an older copy\n" });
  const stale = await quick(old).status();
  check("an older copy is installed but not current", stale.installed && !stale.current);
  await quick(old).install(stale);
  eq("an update names the copy it replaces", old.put.sha, "wf1");
  check("a copy with CRLF line endings is still current",
        (await quick(fakeGitHub({ workflow: WORKFLOW.replace(/\n/g, "\r\n") })).status()).current);

  await rejects("a sign-in that may not write workflows is told what it needs",
    () => quick(fakeGitHub({ writable: false })).install(),
    (err) => err instanceof BuildError && err.kind === "setup" && /workflow scope/.test(err.message) &&
             /example\.test/.test(err.message));
}

// The workflow was rrd-compile.yml until 2026-12. A repository that has it
// is offered the move: one commit, the new file added and the old one
// deleted, never two workflows or none. One that declines builds with the
// old file, as an older copy declined is built with.
console.log("the workflow's old name, rrd-compile.yml");
{
  const older = "name: rrd compile\n# an older copy\n";
  const host = fakeGitHub({ legacy: older });
  const builder = quick(host);
  const status = await builder.status();
  eq("a repository with the old file alone: not installed, the old one named",
     [status.installed, status.current, status.legacy], [false, false, { sha: "old1" }]);
  const asked = host.calls.length;
  await builder.install(status);
  eq("the move is one commit on the default branch's head, its own tree as the base",
     [host.made.trees.length, host.made.trees[0].base_tree, host.made.commits.length, host.made.commits[0].parents, host.made.updates.length],
     [1, "trunktree1", 1, ["trunk1"], 1]);
  eq("adding tex-compile.yml (the app's text) and deleting rrd-compile.yml, nothing else",
     host.made.trees[0].tree.map((e) => [e.path, e.sha === null ? "deleted" : e.content === WORKFLOW ? "the app's" : "other"]),
     [[WORKFLOW_PATH, "the app's"], [LEGACY_WORKFLOW_PATH, "deleted"]]);
  check("said in its message", /move the GitHub build workflow to tex-compile\.yml/.test(host.made.commits[0].message), host.made.commits[0].message);
  // On GitHub the head is two reads (GitHubHost.resolveRef()): five requests.
  eq("the head, the tree, the commit, the ref, nothing more", host.calls.slice(asked),
     ["ref trunk", "POST /repos/me/papers/git/trees", "POST /repos/me/papers/git/commits", "PATCH /repos/me/papers/git/refs/heads/trunk"]);
  eq("after it the new file is there, current, and the old one gone",
     [(await builder.status()).current, host.files.has(LEGACY_WORKFLOW_PATH)], [true, false]);
  const out = await builder.build({ branch: "paper", main: "main.tex", compiler: "pdflatex" });
  check("and builds dispatch tex-compile.yml", !!out && host.runs.length === 1 && host.runs[0].file === WORKFLOW_FILE);

  const racing = fakeGitHub({ legacy: older, refRace: 1 });
  await quick(racing).install();
  eq("a branch that moved meanwhile is read again and the move made on its new head",
     [racing.made.updates.length, racing.made.commits.map((c) => c.parents[0]), racing.files.has(LEGACY_WORKFLOW_PATH)],
     [2, ["trunk1", "trunk2"], false]);

  const both = fakeGitHub({ workflow: older, legacy: older });
  const stale = await quick(both).status();
  eq("an old copy under each name: the move updates the new one and deletes the old, still one commit",
     [stale.installed, stale.current, !!stale.legacy], [true, false, true]);
  await quick(both).install(stale);
  eq("so neither old copy is left", [both.made.commits.length, both.files.get(WORKFLOW_PATH).text === WORKFLOW, both.files.has(LEGACY_WORKFLOW_PATH)],
     [1, true, false]);

  const current = fakeGitHub({ workflow: WORKFLOW, legacy: older });
  await quick(current).status();
  check("a current workflow costs no look for the old one", !current.calls.some((c) => c.includes(LEGACY_WORKFLOW_PATH)), current.calls.join(" | "));

  await rejects("a sign-in that may not write workflows is told so for the move too",
    () => quick(fakeGitHub({ legacy: older, writable: false })).install(),
    (err) => err instanceof BuildError && err.kind === "setup" && /workflow scope/.test(err.message));

  // Declined: the old file's builds, found by the old run title.
  const kept = fakeGitHub({ legacy: WORKFLOW.replace("run-name: tex compile", "run-name: rrd compile") });
  const keeper = quick(kept);
  keeper.keepLegacy();
  const built = await keeper.build({ branch: "paper", main: "main.tex", compiler: "pdflatex" });
  check("one that declines builds with rrd-compile.yml, its run found by its old title",
    !!built && kept.runs.length === 1 && kept.runs[0].file === LEGACY_WORKFLOW_FILE && kept.made.commits.length === 0);
}

console.log("the repository's TeX Live stays under its limit");
{
  // The own-copy rebuild's script, run as the runner runs it, on a small
  // tree: units unused longest go first past the limit; a unit this
  // rebuild's traces opened, and the configuration, never go.
  const dedent = (text) => text.split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const script = dedent(WORKFLOW.match(/<<'NODE'\n([\s\S]*?)\n {10}NODE\n/)[1]);
  const { mkdtempSync, mkdirSync, writeFileSync: write, readFileSync: read, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const temp = mkdtempSync(join(tmpdir(), "rrd-own-"));
  try {
    const whole = join(temp, "texlive");
    const put = (rel, size) => { mkdirSync(dirname(join(whole, rel)), { recursive: true }); write(join(whole, rel), Buffer.alloc(size)); };
    put("texmf.cnf", 10);
    put("texmf-dist/web2c/texmf.cnf", 10);
    put("texmf-dist/tex/latex/fresh/fresh.sty", 400);      // opened by this rebuild's trace
    put("texmf-dist/tex/latex/stale/stale.sty", 400);      // last used on day 100
    put("texmf-dist/tex/latex/stale/stale2.sty", 100);
    put("texmf-dist/fonts/type1/public/older/older.pfb", 400);  // last used on day 200
    put("texmf-dist/fonts/tfm/public/older/older.tfm", 50);
    put("bin/x86_64-linux/pdftex", 300);                  // a program: reached through a link, never dropped
    const ROOT = "/usr/local/texlive/2026";
    mkdirSync(join(temp, "traces", "1"), { recursive: true });
    write(join(temp, "traces", "1", "trace.txt"),
      `openat(AT_FDCWD, "${ROOT}/texmf-dist/tex/latex/fresh/fresh.sty", O_RDONLY) = 3\n`);
    const old = join(temp, "files.txt");
    write(old, ["texmf-dist/tex/latex/stale/stale.sty", "texmf-dist/tex/latex/stale/stale2.sty",
      "texmf-dist/fonts/type1/public/older/older.pfb", "texmf-dist/fonts/tfm/public/older/older.tfm", "bin/x86_64-linux/pdftex"].join("\n") + "\n");
    const oldUsed = join(temp, "used.old.tsv");
    write(oldUsed, "50\tbin/x86_64-linux/pdftex\n100\ttexmf-dist/tex/latex/stale\n200\tfont:older\n");
    const run = (limitBytes) => spawnSync(process.execPath, ["-", ROOT, whole, join(temp, "traces"), old, oldUsed], {
      input: script, cwd: temp, encoding: "utf8", env: { ...process.env, OWN_LIMIT_MB: String(limitBytes / 1048576) }
    });
    const roomy = run(10 * 1048576);
    check("under the limit, the copy keeps everything", roomy.status === 0 &&
      roomy.stdout.includes("stale/stale.sty") && roomy.stdout.includes("older/older.pfb") && roomy.stdout.includes("fresh/fresh.sty"),
      roomy.stderr);
    const days = Object.fromEntries(read(join(temp, "used.tsv"), "utf8").trim().split("\n").map((l) => l.split("\t").reverse()));
    const today = Math.floor(Date.now() / 86400000);
    eq("and records the day each unit was last opened", [days["texmf-dist/tex/latex/fresh"], days["texmf-dist/tex/latex/stale"], days["font:older"]],
       [String(today), "100", "200"]);
    const tight = run(900);
    const kept = tight.stdout.trim().split("\n");
    eq("past it, the unit unused longest goes, a package whole", kept.filter((r) => r.includes("/stale/")), []);
    check("then the next oldest, a font family in every form", !kept.some((r) => r.includes("/older/")), tight.stdout);
    check("never what this rebuild's trace opened, nor the configuration",
      kept.includes("texmf-dist/tex/latex/fresh/fresh.sty") && kept.includes("texmf.cnf") && kept.includes("texmf-dist/web2c/texmf.cnf"), tight.stdout);
    // pdftex, xetex and latexmk.pl went once: reached only through links the trace named.
    check("nor a program, however long unused", kept.includes("bin/x86_64-linux/pdftex"), tight.stdout);
    check("and it says what went", /2 unused longest went \(texmf-dist\/tex\/latex\/stale, font:older\)/.test(tight.stderr), tight.stderr);

    // A font scan, shaped like the XeLaTeX thesis build that opened every
    // font of the tree (866 families, each file twice in a row) and made a
    // real repository's copy 2.86 GB.
    const scanTemp = join(temp, "scan");
    const tree = join(scanTemp, "texlive");
    const put2 = (rel, size = 100) => { mkdirSync(dirname(join(tree, rel)), { recursive: true }); write(join(tree, rel), Buffer.alloc(size)); };
    put2("texmf.cnf", 10);
    put2("texmf-dist/web2c/texmf.cnf", 10);
    const families = Array.from({ length: 70 }, (_, i) => `fam${i}`);
    for (const f of families) { put2(`texmf-dist/fonts/type1/public/${f}/${f}.pfb`); put2(`texmf-dist/fonts/afm/public/${f}/${f}.afm`); }
    put2("texmf-dist/fonts/opentype/public/lm/lmroman10-regular.otf");      // loaded before the scan, by the scanner
    put2("texmf-dist/fonts/opentype/public/lm/lmmono10-regular.otf");       // scanned, then loaded after it
    put2("texmf-dist/fonts/opentype/public/embedded/embedded.otf");         // scanned; xdvipdfmx embeds it
    put2("texmf-dist/fonts/tfm/public/cm/cmr10.tfm");                       // a metric the scanner reads once: not a scan's type
    put2("texmf-dist/fonts/type1/public/oldscan/oldscan.pfb", 5000);        // the old copy's, from an earlier scan
    put2("texmf-dist/fonts/type1/public/fewfam/fewfam.pfb");                // one open by a process that scans nothing
    put2("texmf-dist/tex/latex/kept/kept.sty");
    const at = (pid, rel) => `${pid}  openat(AT_FDCWD, "${ROOT}/${rel}", O_RDONLY) = 8`;
    const scanLines = [at(10, "texmf-dist/fonts/opentype/public/lm/lmroman10-regular.otf"), at(10, "texmf-dist/tex/latex/kept/kept.sty")];
    const scanFiles = [...families.flatMap((f) => [`texmf-dist/fonts/type1/public/${f}/${f}.pfb`, `texmf-dist/fonts/afm/public/${f}/${f}.afm`]),
      "texmf-dist/fonts/opentype/public/lm/lmroman10-regular.otf", "texmf-dist/fonts/opentype/public/lm/lmmono10-regular.otf",
      "texmf-dist/fonts/opentype/public/embedded/embedded.otf", "texmf-dist/fonts/type1/public/oldscan/oldscan.pfb"];
    for (const rel of scanFiles) scanLines.push(at(10, rel), at(10, rel), `10  openat(AT_FDCWD, ".", O_RDONLY|O_DIRECTORY) = 8`);
    // The second pass scans again: counted across processes, every file had two opens and none was left out.
    for (const rel of scanFiles) scanLines.push(at(20, rel), at(20, rel));
    scanLines.push(at(10, "texmf-dist/fonts/tfm/public/cm/cmr10.tfm"), at(10, "texmf-dist/fonts/opentype/public/lm/lmmono10-regular.otf"));
    scanLines.push(at(11, "texmf-dist/fonts/opentype/public/embedded/embedded.otf"), at(12, "texmf-dist/fonts/type1/public/fewfam/fewfam.pfb"));
    mkdirSync(join(scanTemp, "traces", "1"), { recursive: true });
    write(join(scanTemp, "traces", "1", "trace.txt"), scanLines.join("\n") + "\n");
    const scanOld = join(scanTemp, "files.txt");
    write(scanOld, "texmf-dist/fonts/type1/public/oldscan/oldscan.pfb\n");
    const scanUsed = join(scanTemp, "used.old.tsv");
    write(scanUsed, `${today}\tfont:oldscan\n`);    // stamped today by a rebuild that took the scan for use
    const scan = spawnSync(process.execPath, ["-", ROOT, tree, join(scanTemp, "traces"), scanOld, scanUsed], {
      input: script, cwd: scanTemp, encoding: "utf8", env: { ...process.env, OWN_LIMIT_MB: "10" }
    });
    const got = scan.stdout.trim().split("\n");
    check("a font scan's files are not the copy's", scan.status === 0 && !got.some((r) => /\/fam\d+\//.test(r)), scan.stderr + scan.stdout);
    check("a font the scanner opened again apart from the scan is", got.includes("texmf-dist/fonts/opentype/public/lm/lmmono10-regular.otf") &&
          got.includes("texmf-dist/fonts/opentype/public/lm/lmroman10-regular.otf"), scan.stdout);
    check("and one another process opened (xdvipdfmx embedding it)", got.includes("texmf-dist/fonts/opentype/public/embedded/embedded.otf"), scan.stdout);
    check("the scanner's other opens count as ever: a metric, a package",
          got.includes("texmf-dist/fonts/tfm/public/cm/cmr10.tfm") && got.includes("texmf-dist/tex/latex/kept/kept.sty"), scan.stdout);
    check("a process that scans nothing keeps a font opened once", got.includes("texmf-dist/fonts/type1/public/fewfam/fewfam.pfb"), scan.stdout);
    check("an old copy's family only a scan reached goes, though it is under the limit and dated today",
          !got.includes("texmf-dist/fonts/type1/public/oldscan/oldscan.pfb"), scan.stdout);
    check("and it says so", /2 font scans: 141 font files only they opened are left out/.test(scan.stderr) &&
          /1 only a font scan reached went \(font:oldscan\)/.test(scan.stderr), scan.stderr);
    check("past the limit, of units last used the same day, the largest goes first",
          /\.sort\(\(a, b\) => used\.get\(a\) - used\.get\(b\) \|\| units\.get\(b\)\.bytes - units\.get\(a\)\.bytes\)/.test(WORKFLOW));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  check("the copy is kept again when only the days or the limit moved, under a key that names them",
    WORKFLOW.includes("cmp -s used.tsv ~/texlive-own/rrd/used.tsv") && WORKFLOW.includes("cmp -s limit ~/texlive-own/rrd/limit") &&
    WORKFLOW.includes("cat files.txt known.txt used.tsv limit | sha256sum") && WORKFLOW.includes("cp files.txt known.txt used.tsv limit packages.tsv ~/texlive-own/rrd/"));
  check("a copy not pruned under this limit is rebuilt after the build that restored it, traced or not",
    WORKFLOW.includes(`[ "$(cat ~/texlive-own/rrd/limit 2>/dev/null)" != "$OWN_LIMIT_MB" ]`) &&
    WORKFLOW.includes("prune: ${{ steps.get.outputs.prune || steps.grown.outputs.prune }}") &&
    WORKFLOW.includes("if: (needs.compile.outputs.traced == '1' || needs.compile.outputs.prune == '1') && inputs.source == 'cache'") &&
    /^ {2}OWN_LIMIT_MB: 1024$/m.test(WORKFLOW));
}

console.log("build.json, when the repository's copy lacked something");
{
  // The workflow's own record script, run as the Publish step runs it. A
  // build that fell back said "the compile 93.6 s", 80 s of it restoring
  // the whole tree, and not what the copy lacked (appendix.sty).
  const lines = WORKFLOW.split(/\r?\n/);
  const end = lines.findIndex((l) => l.includes(`' "$head" "$digest" "$T_PUBLISH" > out/build.json`));
  let start = end;
  while (start > 0 && !/node -e '$/.test(lines[start])) start--;
  const script = lines.slice(start + 1, end).join("\n");
  const { mkdtempSync, mkdirSync, writeFileSync: write, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "rrd-record-"));
  try {
    mkdirSync(join(dir, "out"));
    write(join(dir, "out", "main.pdf"), "%PDF");
    write(join(dir, "versions.txt"), "TeX Live 2026\npdfTeX 3.14\n");
    write(join(dir, "carried.txt"), "");
    write(join(dir, "xref-out.jsonl"), "");
    const env = { ...process.env, RUNNER_TEMP: dir, JOB: "main", BUILD: "b1", MAIN: "main.tex", BRANCH: "thesis", COMPILER: "pdflatex",
      SOURCE: "cache", TREE: "own", LATEXMK_CODE: "0", T_START: "0", T_CHECKOUT: "1000", T_PULL: "3000", T_COMPILE: "63000", HALT: "" };
    const record = (more) => {
      const r = spawnSync(process.execPath, ["-e", script, "head", "img", "64000"], { cwd: dir, encoding: "utf8", env: { ...env, ...more } });
      return r.status === 0 ? JSON.parse(r.stdout) : { error: r.stderr };
    };
    const plain = record({});
    eq("a build on the copy: the compile is the time after the tree was ready, nothing lacked",
       [plain.ms, plain.lacked, plain.whole], [{ checkout: 1000, pull: 2000, compile: 60000, job: 64000 }, [], false]);
    write(join(dir, "lacked.txt"), "! LaTeX Error: File `appendix.sty' not found.\n");
    const fell = record({ NEED_WHOLE: "1", T_FIRST: "5000", T_WHOLE: "60000" });
    eq("one that fell back names what was lacking, and times the copy's compile, the restore and the compile apart",
       [fell.lacked, fell.ms], [["! LaTeX Error: File `appendix.sty' not found."], { checkout: 1000, pull: 2000, compile: 3000, first: 2000, whole: 55000, job: 64000 }]);
    eq("with project/ fetched beside the restore, its time and the wait's are kept apart",
       record({ FETCH_MS: "1500", WAITED_MS: "0" }).ms, { checkout: 1000, pull: 2000, compile: 60000, fetch: 1500, waited: 0, job: 64000 });
    eq("the record says whether the build stopped at its first error, which the page's reuse compares",
       [plain.halt, record({ HALT: "1", LATEXMK_CODE: "12" }).halt], [false, true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  check("the compile records what the copy lacked, and the fallback when the whole tree was ready",
    WORKFLOW.includes(`echo "$new" >> "$RUNNER_TEMP/lacked.txt"`) && WORKFLOW.includes(`setenv T_FIRST "$T_COMPILE"`) &&
    /whole_tree\n\s+setenv T_WHOLE "\$\(now\)"/.test(WORKFLOW));
}

console.log("a package the copy lacks is fetched alone, not the whole tree with it");
{
  const { createHash } = await import("node:crypto");
  const crypto = await import("node:crypto");
  const { mkdtempSync, mkdirSync, writeFileSync: write, rmSync } = await import("node:fs");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { tmpdir } = await import("node:os");
  const text = WORKFLOW.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  const parts = (name) => [...text.matchAll(new RegExp(`// BEGIN ${name}\\n([\\s\\S]*?)// END ${name}`, "g"))].map((m) => m[1]);
  const digests = parts("packageDigest");
  eq("the build and the rebuild digest a package's files with the same text", [digests.length, digests[0] === digests[1]], [2, true]);
  const { packageDigest } = new Function("fs", "path", "crypto", `${digests[0]}; return { packageDigest };`)(fs, path, crypto);
  const { packageIndex } = new Function(`${parts("packageIndex")[0]}; return { packageIndex };`)();
  const { readIndex, resolveLacks, ownersOf, loads } = new Function(`${parts("resolveLacks")[0]}; return { readIndex, resolveLacks, ownersOf, loads };`)();
  const tlpdb = [
    ["name appendix", "revision 53718", "relocated 1", "docfiles size=1", " RELOC/doc/latex/appendix/README", "runfiles size=2",
      " RELOC/tex/latex/appendix/appendix.sty"],
    ["name lato", "revision 54512", "runfiles size=9", " texmf-dist/fonts/tfm/typoland/lato/Lato-Regular-T1-TLF.tfm",
      " texmf-dist/fonts/truetype/typoland/lato/Lato-Regular.ttf", " texmf-dist/tex/latex/lato/T1Lato-TLF.fd", " texmf-dist/tex/latex/lato/lato.sty",
      "execute addMap lato.map"],
    ["name cyrillic", "revision 1", "runfiles size=1", " texmf-dist/tex/latex/cyrillic/t2aenc.def", "execute AddHyphen name=russian"],
    ["name latexmk", "revision 2", "runfiles size=1", " texmf-dist/scripts/latexmk/latexmk.pl"],
    ["name latexmk.x86_64-linux", "revision 2", "binfiles size=1", " bin/x86_64-linux/latexmk"],
    ["name collection-basic", "revision 9", "depend latexmk"]
  ].map((b) => b.join("\n")).join("\n\n") + "\n";
  const index = readIndex(packageIndex(tlpdb, "2026-11-22", (files) => createHash("sha256").update(files.join()).digest("hex"), () => 7));
  eq("the index holds each package's revision and files as the tree has them, the day it was installed too",
     [index.date, [...index.packages.keys()], index.packages.get("appendix").files, index.packages.get("appendix").revision],
     ["2026-11-22", ["appendix", "lato", "cyrillic", "latexmk"], ["texmf-dist/tex/latex/appendix/appendix.sty"], "53718"]);
  eq("one that changes the hyphenation is left to the whole tree", index.packages.get("cyrillic").digest, "-");
  const held = new Set(["texmf-dist/scripts/latexmk/latexmk.pl"]);
  const settle = (...lines) => resolveLacks(lines, index, held);
  eq("a missing file leads to its package", settle("./main.tex:3: LaTeX Error: File `appendix.sty' not found."), { packages: ["appendix"], whole: false });
  eq("as preflight's words do, and latexmk's", [settle("File `lato.sty' not found, before compiling"), settle("Latexmk: Missing input file 'lato.sty'")],
     [{ packages: ["lato"], whole: false }, { packages: ["lato"], whole: false }]);
  eq("so does a font's shape, its metric and its family",
     [settle("LaTeX Font Warning: Font shape `T1/Lato-TLF/m/n' undefined"), settle("Font T1/x/m/n/10=Lato-Regular-T1-TLF at 10.0pt not loadable: Metric (TFM) file"),
      settle('! Package fontspec Error: The font "Lato" cannot be found.')].map((r) => [r.packages.length, r.whole]),
     [[1, false], [1, false], [1, false]]);
  eq("a file no TeX Live has asks for nothing: the whole tree would not have it either", settle("File `figs/plot.png' not found"), { packages: [], whole: false });
  eq("nor does one the copy holds", settle("File `latexmk.pl' not found"), { packages: [], whole: false });
  eq("a program, or a family no file is named after, is the whole tree's to settle",
     [settle("sh: 1: pygmentize: not found").whole, settle('The font "Latin Modern Roman" cannot be found').whole], [true, true]);
  const twice = readIndex(["D\t2026-11-22", "P\ttools\t1\tx\t1", "F\ttexmf-dist/tex/latex/tools/array.sty", "P\tlatex-tools-dev\t1\tx\t1",
    "F\ttexmf-dist/tex/latex-dev/tools/array.sty", "P\tother\t1\tx\t1", "F\ttexmf-dist/tex/generic/other/array.sty"].join("\n"));
  eq("LaTeX's next release, under the same file names, is never a package's owner", ownersOf(twice, new Set(), "array.sty").packages, ["tools", "other"]);
  eq("a load the copy already answers is not fetched from another package too", ownersOf(twice, new Set(["texmf-dist/tex/latex/tools/array.sty"]), "array.sty").held, true);
  eq("what a package loads is read from its source, comments and macros' arguments apart",
     loads("\\RequirePackage{etoolbox, xkeyval}\n% \\RequirePackage{old}\n\\RequirePackage[a]{b}\\LoadClass{article}\\usepackage{#1}"),
     ["etoolbox.sty", "xkeyval.sty", "b.sty", "article.cls"]);
  const dir = mkdtempSync(path.join(tmpdir(), "rrd-packages-"));
  try {
    mkdirSync(path.join(dir, "a"));
    write(path.join(dir, "a/x.sty"), "one"); write(path.join(dir, "a/y.sty"), "two");
    const whole = packageDigest(dir, ["a/x.sty", "a/y.sty"]);
    eq("the digest is of the files, in any order", packageDigest(dir, ["a/y.sty", "a/x.sty"]), whole);
    write(path.join(dir, "a/y.sty"), "TWO");
    check("and a byte of difference is another", packageDigest(dir, ["a/x.sty", "a/y.sty"]) !== whole);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // fetch_lacked and the compile step's loop, through a shell: what each
  // answer of packages.js does to the build.
  const { findShell } = await import("../tools/fake-github.mjs");
  const { spawnSync } = await import("node:child_process");
  const shell = findShell();
  if (!shell) console.log("  SKIP  no POSIX shell here to run fetch_lacked on");
  else {
    const fn = text.match(/\nfetch_lacked\(\) \{\n[\s\S]*?\n\}\n/)[0];
    const loop = text.slice(text.indexOf("for round in 1 2 3 4; do")).match(/^[\s\S]*?\n {2}done\n/)[0];
    const build = (answers, lacks) => {
      const r = spawnSync(shell, [], { encoding: "utf8", input: [
        "set -e", 'RUNNER_TEMP=$(mktemp -d); HOME="$RUNNER_TEMP/home"; mkdir -p "$HOME/texlive-own/rrd"; : > "$HOME/texlive-own/rrd/packages.tsv"',
        "TREE=own; COMPILER=pdflatex; known=/dev/null; : > latexmk.out 2>/dev/null || cd $RUNNER_TEMP",
        'cd "$RUNNER_TEMP"; : > latexmk.out; echo 0 > runs; echo 0 > asks',
        "now() { echo 5; }", 'setenv() { export "$1=$2"; }',
        `node() { local n; n=$(($(cat asks) + 1)); echo $n > asks; echo "${answers.join(" ")}" | tr ' ' '\n' | sed -n "\${n}p"; }`,
        `lacking() { echo "${lacks.join(" ")}" | tr ' ' '\n' | sed -n "$(($(cat runs) + 1))p" | sed '/^-$/d'; }`,
        "compile_once() { echo $(($(cat runs) + 1)) > runs; }",
        fn, loop, 'echo "whole=${NEED_WHOLE:-0} compiles=$(cat runs) lacked=$(cat lacked.txt 2>/dev/null | paste -sd, -)"'
      ].join("\n") + "\n" });
      return r.stdout.trim().split("\n").at(-1) + (r.status ? ` exit ${r.status} ${r.stderr}` : "");
    };
    eq("a package fetched: compiled again on the copy, and done", build(["fetched"], ["a.sty", "-"]), "whole=0 compiles=1 lacked=a.sty");
    eq("what it loads in turn is fetched in the next round", build(["fetched", "fetched"], ["a.sty", "b.sty", "-"]), "whole=0 compiles=2 lacked=a.sty,b.sty");
    eq("nothing to fetch: the build is done, on the copy", build(["none"], ["x.png"]), "whole=0 compiles=0 lacked=");
    eq("only the whole tree will do", build(["whole"], ["prog"]), "whole=1 compiles=0 lacked=prog");
    eq("and after three rounds it does", build(["fetched", "fetched", "fetched"], ["a", "b", "c", "d"]), "whole=1 compiles=3 lacked=a,b,c,d");
  }
  eq("room is made on GitHub's own runners, and nowhere else, before each time the Docker image comes down",
    [(WORKFLOW.match(/if \[ "\$\{RUNNER_ENVIRONMENT:-\}" = github-hosted \]; then\n\s+sudo rm -rf /g) || []).length, (WORKFLOW.match(/sudo rm -rf \/(?:opt|usr)/g) || []).length], [2, 2]);
  const steps = [...WORKFLOW.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
  check("the copy with what was fetched is kept after the PDF is out",
    steps.indexOf("Keep the copy with what was fetched") > steps.indexOf("Publish to <branch>-pdf"));
  check("the cache is asked before the release, and the whole tree only when both lack the copy",
    steps.indexOf("Restore the repository's TeX Live") < steps.indexOf("Fetch the repository's TeX Live from its release") &&
    (WORKFLOW.match(/steps\.own\.outputs\.cache-matched-key == '' && steps\.rel\.outputs\.hit != '1'/g) || []).length === 2);
  check("the release is a draft, which makes no tag and only writers see", /gh release create rrd-texlive [^\n]*--draft/.test(WORKFLOW));
}

console.log("a build that failed on what the last build left");
{
  // The workflow's compile_carried, run through a shell with compile_once
  // stubbed: which failures compile again from the sources alone.
  const { findShell } = await import("../tools/fake-github.mjs");
  const shell = findShell();
  const fn = WORKFLOW.match(/\n( {10}compile_carried\(\) \{\n[\s\S]*?\n {10}\}\n)/)[1]
    .split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  if (!shell) {
    console.log("  SKIP  no POSIX shell here to run compile_carried on");
  } else {
    const { mkdtempSync, writeFileSync: write, readFileSync: read, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    // Relative paths only: WSL's bash cannot open a C:/ path.
    const attempt = (code, out) => {
      const dir = mkdtempSync(join(tmpdir(), "rrd-carried-"));
      try {
        write(join(dir, "fixture.out"), out.join("\n") + "\n");
        const script = [
          "RUNNER_TEMP=.",
          "n=0",
          `setenv() { echo "$1=$2" >> env.out; }`,
          `compile_once() { n=$((n + 1)); echo "run $n \${1:-}" >> runs.out; LATEXMK_CODE=${code}; cp fixture.out latexmk.out; }`,
          fn,
          "mkdir -p work/project && : > work/project/thesis.aux && echo thesis.aux > carried.txt",
          "compile_carried"
        ].join("\n") + "\n";
        const r = spawnSync(shell, [], { cwd: dir, input: script, encoding: "utf8" });
        const lines = (f) => (existsSync(join(dir, f)) ? read(join(dir, f), "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : []);
        return { status: r.status, err: r.stderr, runs: lines("runs.out"), env: lines("env.out"),
                 carried: lines("carried.txt"), kept: existsSync(join(dir, "work/project/thesis.aux")) };
      } finally {
        // WSL's bash (PowerShell's PATH) holds the folder a moment after it exits.
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
      }
    };
    const fontInToc = "./thesis.toc:2: Font TU/Georgia(0)/b/n/10.95=Georgia at 10.95pt not loadable: Metric (TFM) file or installed font not found.";
    const broken = "./thesis.aux:12: Undefined control sequence.";
    const font = attempt(12, ["Latexmk: Errors, in force_mode", fontInToc]);
    eq("a font missing, met first in the .toc, is not the carried files' doing: one compile",
       [font.status, font.runs, font.env, font.kept], [0, ["run 1"], [], true]);
    const file = attempt(12, ["./thesis.lof:3: LaTeX Error: File `missing.sty' not found."]);
    eq("nor a file missing", file.runs, ["run 1"]);
    const fontspec = attempt(12, ["./thesis.toc:4: Package fontspec Error: The font \"Tahoma\" cannot be found."]);
    eq("nor fontspec's own words for a font missing", fontspec.runs, ["run 1"]);
    const bad = attempt(12, [broken]);
    eq("an error in a carried file compiles again from the sources alone, the carried files gone",
       [bad.runs, bad.env, bad.carried, bad.kept], [["run 1", "run 2 again"], ["STATE_RETRY=1"], [], false]);
    const both = attempt(12, [fontInToc, broken]);
    eq("and still does beside a font missing", both.runs, ["run 1", "run 2 again"]);
    const ok = attempt(0, [broken]);
    eq("a compile that worked is not run again", ok.runs, ["run 1"]);

    // The workflow's whole_tree: the cache's image is mounted when there is
    // one, and nothing on the way to a PDF ever makes one (the rebuild job
    // does, after the PDF is out): an image packed inside a build added
    // 63 s to it once.
    const wholeFn = WORKFLOW.match(/\n( {10}whole_tree\(\) \{\n[\s\S]*?\n {10}\}\n)/)[1]
      .split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
    const whole = (setup) => {
      const at = mkdtempSync(join(tmpdir(), "rrd-whole-"));
      try {
        const stubs = [
          'HOME="$PWD/home"; mkdir -p "$HOME"',
          `setenv() { echo "$1=$2" >> env.out; }`,
          "image() { echo img; }",
          `mount_tree() { echo "mount_tree $1" >> calls.out; }`,
          `sudo() { echo "sudo $*" >> calls.out; if [ "$1" = mount ]; then mkdir -p "$HOME/texlive/rrd"; : > "$HOME/.mounted"; fi; }`,
          `mountpoint() { [ -f "$HOME/.mounted" ]; }`,
          `mksquashfs() { echo "mksquashfs $*" >> calls.out; }`,
          `docker() { echo "docker $1" >> calls.out; case "$1" in run) echo /usr/local/texlive/2026 ;; create) echo cid ;; cp) mkdir -p "$3" ;; esac; }`,
          "command() { return 0; }"
        ];
        const r = spawnSync(shell, [], { cwd: at, encoding: "utf8", input: [...stubs, setup, wholeFn, "whole_tree"].join("\n") + "\n" });
        const lines = (f) => (existsSync(join(at, f)) ? read(join(at, f), "utf8").split("\n").filter(Boolean) : []);
        return { status: r.status, calls: lines("calls.out"), env: lines("env.out") };
      } finally {
        try { rmSync(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
      }
    };
    const image = whole('mkdir -p "$HOME/texlive-image" && : > "$HOME/texlive-image/whole.sqfs"');
    check("the cache's image is mounted read-only where the tree is read",
      image.status === 0 && image.calls.some((c) => /^sudo mount -t squashfs -o loop,ro .*texlive-image\/whole\.sqfs .*\/texlive$/.test(c)) &&
      image.calls.some((c) => /^mount_tree .*\/texlive$/.test(c)) &&
      !image.calls.some((c) => /^(mksquashfs|docker)/.test(c)) && !image.env.includes("FULL_MISS=1"), JSON.stringify(image));
    const archive = whole('mkdir -p "$HOME/texlive/rrd"');
    check("the cache's archive, unpacked, is used as it was: no image made in the build",
      archive.status === 0 && !archive.calls.some((c) => /^(mksquashfs|docker|sudo mount -t squashfs)/.test(c)) &&
      !archive.env.includes("FULL_MISS=1"), JSON.stringify(archive));
    const docker = whole(":");
    check("with neither, the tree comes out of the Docker image and its archive is kept, as before",
      docker.calls.includes("docker pull") && !docker.calls.some((c) => /^mksquashfs/.test(c)) && docker.env.includes("FULL_MISS=1"),
      JSON.stringify(docker));
    const steps = [...WORKFLOW.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    const ownJob = WORKFLOW.indexOf("\n  own:\n");
    check("the image is made only by the rebuild job, after the PDF, and kept under its own key",
      (WORKFLOW.match(/mksquashfs /g) || []).length === 1 && WORKFLOW.indexOf("mksquashfs ") > ownJob &&
      steps.indexOf("Make the whole of TeX Live an image") > steps.indexOf("Rebuild the repository's TeX Live") &&
      /key: \$\{\{ env\.IMAGE_KEY \}\}\n*$/.test(WORKFLOW.trimEnd() + "\n"));
    check("a build restores the image first, and the archive only without one",
      WORKFLOW.includes("&& steps.tli.outputs.cache-hit != 'true'") && WORKFLOW.includes("if: env.NEED_WHOLE == '1' && steps.tli2.outputs.cache-hit != 'true'") &&
      steps.indexOf("Restore the whole of TeX Live as an image") < steps.indexOf("Restore the whole of TeX Live"));

    // run_latexmk, with tex printing what it was handed.
    const latexmk = WORKFLOW.match(/\n( {10}run_latexmk\(\) \{\n[\s\S]*?\n {10}\}\n)/)[1]
      .split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
    const argsWith = (halt, trace = "") => spawnSync(shell, [], { encoding: "utf8", input: [
      `HALT='${halt}'`, `LATEXMK_ENGINE=-pdf`,
      `tex() { printf '%s\\n' "$@"; }`, latexmk, `run_latexmk thesis "" '${trace}'`
    ].join("\n") + "\n" }).stdout.trim().split("\n").map((l) => l.trim());
    const plain = argsWith("");
    check("latexmk goes on past errors by default (-f)", plain.includes("-f") && !plain.includes("-halt-on-error"), plain.join(" "));
    const halted = argsWith("1");
    check("with halt it stops at the first error, and without -f", halted.includes("-halt-on-error") && !halted.includes("-f"), halted.join(" "));
    const traced = argsWith("1", "/tmp/trace.txt");
    check("a traced run keeps strace's own -f (follow forks) and halts latexmk",
          traced.slice(0, 2).join(" ") === "strace -f" && traced.includes("-halt-on-error") &&
          traced.filter((a) => a === "-f").length === 1, traced.join(" "));
  }
}

// The preflight sends a build to the whole tree before compiling when the
// repository's copy lacks a package the main document loads by name. A
// wrong "lacks" costs every build of that project the whole tree's
// restore (26-50 s), so what the copy can lack and the whole tree would
// not -- the project's own package, one filecontents writes, one no TeX
// Live has -- must never send it there.
console.log("the preflight before the compile on the repository's copy");
{
  const fnText = WORKFLOW.match(/\n( {10}preflight_packages\(\) \{\n[\s\S]*?\n {10}JS\n[\s\S]*?\n {10}\}\n)/)[1]
    .split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const js = fnText.match(/<<'JS'\n([\s\S]*?)\nJS\n/)[1];
  const { mkdtempSync, mkdirSync, writeFileSync: write, readFileSync: read, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const tmp = (prefix, body) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try { return body(dir); } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }
  };
  // The script that names the packages to ask kpsewhich about, run by Node
  // as the runner runs it: the project, the main document, known.txt.
  const named = (files, known) => tmp("rrd-preflight-", (dir) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, "project", path, ".."), { recursive: true });
      write(join(dir, "project", path), text);
    }
    if (known != null) write(join(dir, "known.txt"), known);
    const r = spawnSync(process.execPath, ["-", join(dir, "project"), "paper/main.tex", join(dir, "known.txt")],
                        { input: js, encoding: "utf8" });
    return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : `exit ${r.status}: ${r.stderr}`;
  });
  const main = [
    "\\documentclass{article}",
    "\\usepackage[utf8]{inputenc}",
    "\\usepackage{amsmath, beamerposter}",
    "\\RequirePackage[draft]{own}",
    "\\usepackage {written}",
    "\\usepackage{nowhere}\\usepackage{gone}",
    "% \\usepackage{commented}",
    "a line\\\\% \\usepackage{afterbreak}",
    "50\\%\\usepackage{afterpercent}",
    "\\usepackage{styles/local}",
    "\\usepackage{hidden}",
    "\\input{defs}"
  ].join("\r\n");
  const project = {
    "paper/main.tex": main,
    "paper/defs.tex": "\\begin{filecontents*}[overwrite]{written.sty}\n\\ProvidesPackage{written}\n\\end{filecontents*}\n",
    "sty/own.sty": "\\ProvidesPackage{own}\n",
    ".git/hidden.sty": ""
  };
  const known = "./paper/main.tex:6: LaTeX Error: File `nowhere.sty' not found.\n" +
                "Latexmk: Missing input file 'gone.sty' (or dependence on it) from following:\n";
  eq("it asks about what main.tex loads by name, less what the project ships or writes and what no TeX Live has",
     named(project, known), ["inputenc.sty", "amsmath.sty", "beamerposter.sty", "afterpercent.sty", "hidden.sty"]);
  eq("without known.txt (no copy's record yet) it asks about those too",
     named(project, null), ["inputenc.sty", "amsmath.sty", "beamerposter.sty", "nowhere.sty", "gone.sty", "afterpercent.sty", "hidden.sty"]);
  eq("a document that loads nothing asks nothing", named({ "paper/main.tex": "\\documentclass{article}\n" }, ""), []);

  const { findShell } = await import("../tools/fake-github.mjs");
  const shell = findShell();
  if (!shell) {
    console.log("  SKIP  no POSIX shell here to run preflight_packages on");
  } else {
    // The function under bash -e, as a run step is: node prints the names
    // it is handed, tex is a kpsewhich over the copy's files.
    const preflight = (names, copy, setup = "") => tmp("rrd-preflight-sh-", (dir) => {
      write(join(dir, "names.txt"), names.map((n) => n + "\n").join(""));
      const script = [
        "set -e",
        'RUNNER_TEMP=.; HOME="$PWD/home"; SOURCE=cache; TREE=own; MAIN=paper/main.tex',
        `setenv() { echo "$1=$2" >> env.out; }`,
        `node() { echo "node $*" >> calls.out; cat names.txt; }`,
        `tex() { echo "tex $*" >> calls.out; [ "$1" = kpsewhich ] || return 2; shift; local f rc=0;`,
        `  for f; do case " ${copy.join(" ")} " in *" $f "*) echo "/usr/local/texlive/2026/texmf-dist/tex/latex/x/$f" ;; *) rc=1 ;; esac; done; return $rc; }`,
        setup,
        fnText,
        "preflight_packages",
        "echo done"
      ].join("\n") + "\n";
      const r = spawnSync(shell, [], { cwd: dir, input: script, encoding: "utf8" });
      const lines = (f) => (existsSync(join(dir, f)) ? read(join(dir, f), "utf8").split("\n").filter(Boolean) : []);
      return { status: r.status, out: r.stdout + r.stderr, calls: lines("calls.out").map((c) => c.replace(/ \S*home\//, " ~/")),
               env: lines("env.out"), lacked: lines("lacked.txt") };
    });
    const lacks = preflight(["amsmath.sty", "beamerposter.sty", "newpkg.sty"], ["amsmath.sty"]);
    eq("one kpsewhich for every package, and the build goes to the whole tree for the two the copy lacks",
       [lacks.status, lacks.calls, lacks.env],
       [0, ["node - work/project paper/main.tex ~/texlive-own/rrd/known.txt", "tex kpsewhich amsmath.sty beamerposter.sty newpkg.sty"], ["NEED_WHOLE=1"]]);
    // The page's own reading of a lacked line (app/tex.js): the file it names.
    const pageNames = lacks.lacked.map((line) => (line.match(/[`']([^'`]+)'|"([^"]+)"|file ([^\s)'"`]+)/) || []).slice(1).find(Boolean));
    eq("build.json's lacked lines name each file as the page reads them", pageNames, ["beamerposter.sty", "newpkg.sty"]);
    check("and the log says so", lacks.out.includes("lacks what paper/main.tex loads: beamerposter.sty,newpkg.sty") &&
      lacks.out.trim().endsWith("done"), lacks.out);
    const has = preflight(["amsmath.sty", "beamerposter.sty"], ["amsmath.sty", "beamerposter.sty"]);
    eq("a copy with all of them compiles on the copy, nothing recorded",
       [has.status, has.env, has.lacked, has.out.trim()], [0, [], [], "done"]);
    const empty = preflight([], []);
    eq("no package, no kpsewhich", [empty.status, empty.calls.length, empty.env], [0, 1, []]);
    const bare = preflight(["amsmath.sty"], []);
    eq("a copy that finds none of them: each one lacked", [bare.status, bare.env, bare.lacked.length], [0, ["NEED_WHOLE=1"], 1]);
    const whole = preflight(["beamerposter.sty"], [], "TREE=whole");
    eq("on the whole tree there is nothing to ask", [whole.status, whole.calls, whole.env], [0, [], []]);
    const image = preflight(["beamerposter.sty"], [], "SOURCE=image");
    eq("nor on the image", [image.status, image.calls, image.env], [0, [], []]);
  }

  // The compile step: the preflight first; a compile that worked is still
  // asked what the copy lacked (a substituted font, an optional file
  // skipped), as before the preflight.
  const compileAt = WORKFLOW.indexOf("      - name: Compile\n");
  const compileStep = WORKFLOW.slice(compileAt, WORKFLOW.indexOf("\n      - name: ", compileAt + 1));
  check("the preflight runs before the compile on the copy, and the lacking check after any compile on it",
    compileStep.indexOf("preflight_packages") > 0 && compileStep.indexOf("preflight_packages") < compileStep.indexOf("compile_carried") &&
    compileStep.includes(`if [ "$TREE" = own ] && [ "\${NEED_WHOLE:-0}" != 1 ]; then`) && !compileStep.includes(`[ "$LATEXMK_CODE" != 0 ]`));
}

// project/ is fetched in the background while TeX Live is restored: one
// after the other they were 1.3-1.9 s and 3.3-4.7 s on the runners. The
// workflow's two steps run through a shell, git, setsid and sleep stubbed.
console.log("project/, fetched beside the restore");
{
  const stepNames = [...WORKFLOW.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
  const at = (name) => stepNames.indexOf(name);
  check("the fetch starts before the restores, and the build waits for it after them, before TeX Live is mounted",
    at("Fetch project/, while TeX Live is restored") === at("Check the inputs") + 1 &&
    at("Fetch project/, while TeX Live is restored") < at("Restore the repository's TeX Live") &&
    at("Wait for project/") > at("Restore the whole of TeX Live") && at("Wait for project/") === at("Get TeX Live") - 1);
  check("and actions/checkout, which ran on its own, is gone", !/uses: actions\/checkout/.test(WORKFLOW));
  // A step's script as the runner gets it: the lines under its `run: |`.
  const stepScript = (name) => {
    const lines = WORKFLOW.split(/\r?\n/);
    let i = lines.indexOf(`      - name: ${name}`);
    while (!/^ {8}run: \|$/.test(lines[++i]));
    const out = [];
    for (i++; i < lines.length && (!lines[i].trim() || /^ {10}/.test(lines[i])); i++) out.push(lines[i].replace(/^ {10}/, ""));
    return out.join("\n").trimEnd();
  };
  const { findShell } = await import("../tools/fake-github.mjs");
  const shell = findShell();
  if (!shell) {
    console.log("  SKIP  no POSIX shell here to run the fetch on");
  } else {
    const { mkdtempSync, existsSync, readFileSync: read, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    // Each git call with whether the token was in its environment; the
    // checkout makes project/, unless the fetch is to fail.
    const stubs = [
      'mkdir -p tmp; export RUNNER_TEMP="$PWD/tmp" GITHUB_ENV="$PWD/env.out" GH_TOKEN=secret-token REPO=me/papers BRANCH=paper',
      `git() { echo "git $* |\${GIT_CONFIG_VALUE_0:+ token in env}" >> calls.out; [ "$1 $2" = "init -q" ] && mkdir -p "$3/.git";`,
      '  if [ "$1" = -C ] && [ "$3" = checkout ]; then [ -f fail ] && return 128; mkdir -p work/project && echo x > work/project/main.tex; fi; return 0; }',
      "sleep() { :; }",
      'setsid() { [ "$1" = -f ] && shift; "$@"; }',
      "export -f git sleep"
    ];
    const steps = (setup, ...names) => {
      const dir = mkdtempSync(join(tmpdir(), "rrd-fetch-"));
      try {
        const r = spawnSync(shell, [], { cwd: dir, encoding: "utf8",
          input: [...stubs, setup, ...names.map(stepScript)].join("\n") + "\n" });
        const lines = (f) => (existsSync(join(dir, f)) ? read(join(dir, f), "utf8").split("\n").filter(Boolean) : []);
        return { status: r.status, out: r.stdout + r.stderr, calls: lines("calls.out"), env: lines("env.out"),
                 project: existsSync(join(dir, "work", "project", "main.tex")), rc: lines("tmp/fetch.rc")[0] };
      } finally {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
      }
    };
    const fetched = steps(":", "Fetch project/, while TeX Live is restored", "Wait for project/");
    check("the branch alone, depth 1, no blobs but project/'s, then checked out, and the wait finds it",
      fetched.status === 0 && fetched.project && fetched.rc === "0" &&
      fetched.calls.some((c) => c.startsWith("git -C work remote add origin https://github.com/me/papers |")) &&
      fetched.calls.some((c) => c.startsWith("git -C work sparse-checkout set --cone project")) &&
      fetched.calls.some((c) => /fetch -q --no-tags --no-recurse-submodules --depth=1 --filter=blob:none origin \+refs\/heads\/paper:refs\/remotes\/origin\/paper/.test(c)) &&
      fetched.calls.some((c) => c.startsWith("git -C work checkout -q --force -B paper refs/remotes/origin/paper")),
      JSON.stringify(fetched));
    const basic = Buffer.from("x-access-token:secret-token").toString("base64");
    check("the token travels in the fetch's environment, never in a command line or a URL",
      fetched.calls.filter((c) => !c.startsWith("git init")).every((c) => c.endsWith("| token in env")) &&
      fetched.calls.every((c) => !c.includes("secret-token") && !c.includes(basic)) &&
      fetched.out.includes(`::add-mask::${basic}`), JSON.stringify(fetched.calls));
    check("the record learns the fetch's time and the wait's",
      fetched.env.some((l) => /^FETCH_MS=\d+$/.test(l)) && fetched.env.some((l) => /^WAITED_MS=\d+$/.test(l)) &&
      fetched.env.some((l) => /^T_CHECKOUT=\d+$/.test(l)), JSON.stringify(fetched.env));
    // A wall clock set back during the build: by date, one sandbox build
    // recorded the fetch as -79 ms. Each date here answers a second earlier.
    const backwards = steps('date() { local n; n=$(cat date.n 2>/dev/null || echo 0); echo $((n + 1)) > date.n; echo $((1700000000000 - n * 997)); }; export -f date',
      "Fetch project/, while TeX Live is restored", "Wait for project/");
    check("with the wall clock going backwards, the fetch's time and the wait's are still no less than 0",
      backwards.status === 0 && backwards.env.some((l) => /^FETCH_MS=\d+$/.test(l)) && backwards.env.some((l) => /^WAITED_MS=\d+$/.test(l)),
      JSON.stringify(backwards.env));
    const failing = steps(": > fail", "Fetch project/, while TeX Live is restored", "Wait for project/");
    check("a fetch that fails is tried three times, and the build stops saying so",
      failing.status === 1 && failing.rc === "1" && failing.calls.filter((c) => c.startsWith("git init")).length === 3 &&
      failing.out.includes("::error::could not fetch project/ from paper"), JSON.stringify({ status: failing.status, out: failing.out }));
    const never = steps(":", "Wait for project/");
    check("a fetch that never ends is given up, not waited on for ever", never.status === 1 &&
      never.out.includes("::error::could not fetch project/"), never.out);
  }
}

console.log("the workflow's xref files");
{
  // The workflow makes each xref file with its own copy of xref.js's two
  // functions (the runner has the user's repository, not this app). Run
  // here as the runner runs it, against the module's own answer.
  const dedent = (text) => text.split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const script = dedent(WORKFLOW.match(/<<'XREF'\n([\s\S]*?)\n {10}XREF\n/)[1]);
  const check_ = dedent(WORKFLOW.match(/printf '%s' "\$XREF" \| node -e '\n([\s\S]*?)\n {10}'\n/)[1]);
  const { mkdtempSync, writeFileSync: write, readFileSync: read, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { labelsFromAux, xrefFile } = await import("./tex/xref.js");
  const temp = mkdtempSync(join(tmpdir(), "rrd-xref-"));
  try {
    const project = join(temp, "project");
    (await import("node:fs")).mkdirSync(project);
    write(join(temp, "xref.js"), script);
    const aux = [
      "\\relax",
      "\\newlabel{sec:a}{{3}{1}{Intro}{section.3}{}}",
      "\\newlabel{tab:b}{{\\textbf{IV}}{2}{A {nested} title}{table.4}{}}",
      "\\newlabel{eq:c}{{2#1\\%}{5}}",
      "\\newlabel{sec:a}{{4}{1}}"
    ].join("\n") + "\n";
    write(join(project, "supplement.aux"), aux);
    const env = { ...process.env, RUNNER_TEMP: temp, MAIN: "repo-as-root-disk.tex" };
    const validate = (input) => spawnSync(process.execPath, ["-e", check_], { input, env, encoding: "utf8" });
    const good = validate(JSON.stringify([{ job: "supplement", file: "xref-supplement.tex", prefix: "S" }]));
    check("the check step takes a plan", good.status === 0, good.stdout + good.stderr);
    eq("and lists the documents to compile first", read(join(temp, "xref-jobs.txt"), "utf8"), "supplement\n");
    const refused = [
      [{ job: "../x", file: "xref-a.tex", prefix: "S" }],
      [{ job: "a", file: "../xref-a.tex", prefix: "S" }],
      [{ job: "a", file: "xref-a.tex", prefix: "S}" }],
      [{ job: "repo-as-root-disk", file: "xref-a.tex", prefix: "S" }],
      { job: "a" },
      "not json"
    ];
    eq("and refuses a path, a namespace TeX would read past, the document itself, or no list",
       refused.map((input) => validate(typeof input === "string" ? input : JSON.stringify(input)).status), refused.map(() => 1));
    eq("an empty input is no plan", [validate("").status, read(join(temp, "xref-jobs.txt"), "utf8")], [0, ""]);

    validate(JSON.stringify([{ job: "supplement", file: "xref-supplement.tex", prefix: "S" }]));
    write(join(temp, "xref-out.jsonl"), "");
    const said = execFileSync(process.execPath, [join(temp, "xref.js"), project, "supplement", "0"], { env, encoding: "utf8" });
    const expected = xrefFile(labelsFromAux(aux), "S", "Generated from supplement.aux by the GitHub build");
    eq("the runner's xref file is the module's, byte for byte", read(join(project, "xref-supplement.tex"), "utf8"), expected);
    check("with the last of a repeated label, nested groups, # and % kept", /xr@S@sec:a\\endcsname\{4\}/.test(expected) &&
          expected.includes("{\\textbf{IV}}") && expected.includes("{2##1\\\\%}"));
    check("it says what it wrote", /xref-supplement\.tex from supplement\.aux, 3 labels/.test(said), said);
    eq("and records it for build.json", JSON.parse(read(join(temp, "xref-out.jsonl"), "utf8")),
       { job: "supplement", file: "xref-supplement.tex", labels: 3, latexmk: 0 });
    rmSync(join(project, "xref-supplement.tex"));
    rmSync(join(project, "supplement.aux"));
    execFileSync(process.execPath, [join(temp, "xref.js"), project, "supplement", "12"], { env, encoding: "utf8" });
    check("no .aux (a fatal error) writes no file, as the machine's chain", !existsSync(join(project, "xref-supplement.tex")));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  check("the other documents compile before the main one, in every attempt",
        /while read -r dep; do\n\s+n=\$\(\(n \+ 1\)\)\n\s+run_latexmk "\$dep"/.test(WORKFLOW) &&
        WORKFLOW.indexOf('node "$RUNNER_TEMP/xref.js"') < WORKFLOW.indexOf('run_latexmk "$JOB"'));
  check("a retry forces theirs too", WORKFLOW.includes('while read -r dep; do rm -f "work/project/$JOB_DIR/$dep.fdb_latexmk"; done'));
  check("what they lacked counts as the build's", WORKFLOW.includes('while read -r dep; do cat "work/project/$JOB_DIR/$dep.log"; done'));
  check("and their traces join the build's, for the repository's TeX Live", WORKFLOW.includes("trace-xref-*.txt"));
}

console.log("a build");
{
  const host = fakeGitHub({ workflow: WORKFLOW, polls: 3 });
  const steps = [];
  const out = await quick(host).build({ branch: "paper", main: "main.tex", compiler: "pdflatex",
    onStep: (e) => steps.push(e.type) });
  eq("the dispatch runs the default branch's workflow", host.dispatched.ref, "trunk");
  eq("with the page's inputs", Object.keys(host.dispatched.inputs), ["branch", "main", "compiler", "image", "build", "source", "clean"]);
  eq("steps: queued, running, fetching", steps, ["queued", "running", "fetching"]);
  eq("a build is not clean unless asked", host.dispatched.inputs.clean, "");
  const pointing = fakeGitHub({ workflow: WORKFLOW });
  const xref = [{ job: "supplement", file: "xref-supplement.tex", prefix: "S" }];
  await quick(pointing).build({ branch: "paper", main: "main.tex", compiler: "pdflatex", xref });
  eq("a document reading another's labels names it in the dispatch", JSON.parse(pointing.dispatched.inputs.xref), xref);
  check("and one that does not leaves the input out, which an older workflow refuses",
        !("xref" in host.dispatched.inputs));
  // A repository whose workflow predates the input, the update declined.
  const olderWorkflow = WORKFLOW.replace(/\n {6}xref:\n {8}description:[^\n]*\n {8}default: ""/, "");
  check("(the older workflow declares no xref)", !/^ {6}xref:/m.test(olderWorkflow));
  await rejects("GitHub refusing the input says the workflow is older than the page, and what to do",
    () => quick(fakeGitHub({ workflow: olderWorkflow })).build({ branch: "paper", main: "main.tex", compiler: "pdflatex", xref }),
    (err) => err.kind === "setup" && err.outdated === true &&
      /is older than this page and does not take the xref input this build needs \(cross-document references\): compile again and let the page update the workflow/.test(err.message));
  const plain = fakeGitHub({ workflow: olderWorkflow });
  await quick(plain).build({ branch: "paper", main: "main.tex", compiler: "pdflatex" });
  check("while a document without cross-references still builds with it", !!plain.dispatched);
  const cleaning = fakeGitHub({ workflow: WORKFLOW });
  await quick(cleaning).build({ branch: "paper", main: "main.tex", compiler: "pdflatex", clean: true });
  eq("Clean asks for a clean build", cleaning.dispatched.inputs.clean, "1");
  const halting = fakeGitHub({ workflow: WORKFLOW });
  await quick(halting).build({ branch: "paper", main: "main.tex", compiler: "pdflatex", halt: true });
  eq("stop on first error asks the runner to halt", halting.dispatched.inputs.halt, "1");
  check("and a build that does not ask sends no halt, which an older workflow refuses", !("halt" in host.dispatched.inputs));
  const beforeHalt = WORKFLOW.replace(/\n {6}halt:\n {8}description:[^\n]*\n {8}default: ""/, "");
  check("(the workflow before halt declares none)", !/^ {6}halt:/m.test(beforeHalt));
  await rejects("a workflow older than halt says so, and why the build needs it",
    () => quick(fakeGitHub({ workflow: beforeHalt })).build({ branch: "paper", main: "main.tex", compiler: "pdflatex", halt: true }),
    (err) => err.kind === "setup" && err.outdated === true &&
      /does not take the halt input this build needs \(stop on first error\)/.test(err.message));
  eq("the outputs are the build's", [new TextDecoder().decode(out.pdf), out.synctex.length, /Output written/.test(out.log),
     out.record.build === host.dispatched.inputs.build], ["%PDF-1.5 fake", 2, true, true]);
  check("latexmk's own output comes along", /up-to-date/.test(out.latexmk));
  check("and the compile job's page", /actions\/runs\/100\/job\/1$/.test(out.url));
  const polls = host.calls.filter((c) => /actions\/runs\/\d+\/jobs$/.test(c)).length;
  eq("one request a poll while the compile job goes, none for the job after it, one listing for the outputs and no ref reads",
     [polls, host.calls.filter((c) => c.endsWith("/contents")).length, host.calls.filter((c) => c.startsWith("ref ")).length], [4, 1, 0]);

  // The outputs as the page reads them: the listing, the record, then the
  // four files at once (8 requests in a row before: 4.2 s of a 25 s build).
  const timed = fakeGitHub({ workflow: WORKFLOW });
  const read = timed.readObject;
  let inFlight = 0, most = 0;
  timed.readObject = async (id) => {
    inFlight++; most = Math.max(most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    return read(id);
  };
  await quick(timed).build({ branch: "paper", main: "main.tex", compiler: "pdflatex" });
  eq("the record first, then the PDF, synctex, log and latexmk's output together", most, 4);

  const early = fakeGitHub({ workflow: WORKFLOW, publishedFirst: true });
  const earlySteps = [];
  const fetched = await quick(early).build({ branch: "paper", main: "main.tex", compiler: "pdflatex",
    onStep: (e) => earlySteps.push(e.type) });
  const earlyRun = early.runs[0];
  check("the outputs are read once the Publish step has succeeded, before the job closes",
        earlyRun.status === "in_progress" && fetched.record.build === early.dispatched.inputs.build &&
        earlySteps.at(-1) === "fetching", JSON.stringify({ status: earlyRun.status, steps: earlySteps }));
  const late = fakeGitHub({ workflow: WORKFLOW, publishedFirst: true, conclusion: "failure" });
  await rejects("a job whose Publish never succeeded is still followed to its end",
    () => quick(late).build({ branch: "paper", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "failed");
  const listingBranch = fakeGitHub({ workflow: WORKFLOW });
  await quick(listingBranch).build({ branch: "chapters/one", main: "main.tex", compiler: "pdflatex" });
  check("a branch name with a slash goes in the listing's query, encoded",
        listingBranch.calls.includes("GET /repos/me/papers/contents"));

  const lagging = fakeGitHub({ workflow: WORKFLOW, staleReads: 2 });
  await quick(lagging).build({ branch: "paper", main: "main.tex", compiler: "pdflatex" });
  const second = await quick(lagging).build({ branch: "paper", main: "main.tex", compiler: "xelatex" });
  eq("a ref read that still answers the build before is read again", second.record.compiler, "xelatex");

  const older = fakeGitHub({ workflow: WORKFLOW, runDetails: false });
  const found = await quick(older).build({ branch: "paper", main: "main.tex", compiler: "lualatex" });
  check("a GitHub that names no run: the run is found by its name", found.record.compiler === "lualatex" &&
        older.calls.some((c) => c.endsWith("/runs")));
}

console.log("a workflow written a moment ago");
{
  // GitHub refuses the first dispatches of a workflow it has not registered.
  const host = fakeGitHub({ workflow: WORKFLOW });
  const real = host.request;
  let refusals = 2;
  host.request = async (method, path, options) => {
    if (method === "POST" && path.endsWith("/dispatches") && refusals > 0) { refusals--; throw httpError(422, "Workflow does not have 'workflow_dispatch' trigger"); }
    return real(method, path, options);
  };
  const out = await quick(host).build({ branch: "p", main: "main.tex", compiler: "pdflatex", fresh: true });
  check("a fresh workflow's refused dispatch is asked again", out.record.compiler === "pdflatex" && refusals === 0);
  refusals = 1;
  await rejects("an old one's refusal is the answer at once",
    () => quick(host).build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "setup" && /workflow_dispatch/.test(err.message));
}

console.log("a run GitHub has just named");
{
  // Measured on github.com: the dispatch's run id, asked for its jobs at once, answered 404.
  const lagging = fakeGitHub({ workflow: WORKFLOW, jobs404: 2 });
  const out = await quick(lagging).build({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  check("a 404 for its jobs is no job yet, not a failure", out.record.compiler === "pdflatex");
}

// Measured on github.com (2026-12-04, a benchmark document): two builds'
// runners were done about a minute before the page showed their PDFs, the
// jobs API still saying the job ran (one job marked complete 35 s after its
// last step). The Publish step had pushed <branch>-pdf all along.
console.log("an Actions API that lags the runner");
{
  const lag = 6;
  const watched = fakeGitHub({ workflow: WORKFLOW, actionsLag: lag });
  const steps = [];
  const out = await quick(watched).build({ branch: "paper", main: "main.tex", compiler: "pdflatex", onStep: (e) => steps.push(e.type) });
  const jobPolls = (host) => host.calls.filter((c) => /actions\/runs\/\d+\/jobs$/.test(c)).length;
  check("the outputs are read from <branch>-pdf once it holds the build, the job still reported running",
        out.record.build === watched.dispatched.inputs.build && watched.runs[0].status === "in_progress" &&
        steps.at(-1) === "fetching", JSON.stringify({ status: watched.runs[0].status, steps }));
  eq("read at the head's commit id, which no lagging read of the name can answer", watched.listed, ["c100"]);
  const unwatched = fakeGitHub({ workflow: WORKFLOW, actionsLag: lag, watchable: false });
  await quick(unwatched).build({ branch: "paper", main: "main.tex", compiler: "pdflatex" });
  eq("job polls: the watch's three against the lagging API's ten", [jobPolls(watched), jobPolls(unwatched)], [3, 3 + lag + 1]);

  // The second build of a branch: the first's head is where the watch
  // starts, not news, so it is never read again.
  await quick(watched).build({ branch: "paper", main: "main.tex", compiler: "xelatex" });
  eq("the build before is not read again; the next head is", watched.listed, ["c100", "c101"]);
  check("and the watch asks for the branch's heads, not its ref", watched.calls.includes("heads paper-pdf") &&
        !watched.calls.some((c) => c.startsWith("ref ")));
  const other = fakeGitHub({ workflow: WORKFLOW, actionsLag: lag, wrongBuild: true });
  await rejects("a head that is another build's is read once and waited past, and the job's end still decides",
    () => quick(other).build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "failed" && /p-pdf does not hold it/.test(err.message) && other.listed[0] === "c100");
}

// The jobs of those runs answered 502 and 504 minutes later; one such
// answer to one poll failed the whole compile, the build going on fine.
console.log("GitHub's passing errors while a build runs");
{
  const flaky = (n, make = () => httpError(502, "Server Error")) => Array.from({ length: n }, make);
  const out = await quick(fakeGitHub({ workflow: WORKFLOW, jobsFail: [httpError(502, "Server Error"), httpError(504, "timeout")] }))
    .build({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  check("a 502 and a 504 on the job's polls are asked again", out.record.compiler === "pdflatex");
  const dropped = Object.assign(new Error("GET api.github.com/... got no response"), { network: true });
  const after = await quick(fakeGitHub({ workflow: WORKFLOW, jobsFail: [dropped] })).build({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  check("so is a poll with no answer at all", after.record.compiler === "pdflatex");
  const most = await quick(fakeGitHub({ workflow: WORKFLOW, jobsFail: flaky(14) })).build({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  check("fourteen in a row are still followed through", most.record.compiler === "pdflatex");
  await rejects("fifteen in a row are GitHub's trouble said, not a wait to the timeout",
    () => quick(fakeGitHub({ workflow: WORKFLOW, jobsFail: flaky(15) })).build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.status === 502 && !(err instanceof BuildError));
  await rejects("a refusal (403) is an answer, at once",
    () => quick(fakeGitHub({ workflow: WORKFLOW, jobsFail: [httpError(403, "Resource not accessible")] }))
      .build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.status === 403);
  const listingFlaky = fakeGitHub({ workflow: WORKFLOW, listingFail: [httpError(502, "Server Error")] });
  const read = await quick(listingFlaky).build({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  check("a 502 reading the outputs is read again", read.record.compiler === "pdflatex" && listingFlaky.listed.length === 2);
}

console.log("builds that give no PDF");
{
  await rejects("no workflow: a setup problem, not the document's",
    () => quick(fakeGitHub()).build({ branch: "paper", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "setup" && /missing/.test(err.message));
  await rejects("a compiler the workflow does not run",
    () => quick(fakeGitHub({ workflow: WORKFLOW })).build({ branch: "paper", main: "main.tex", compiler: "latex" }),
    (err) => err.kind === "setup");
  await rejects("a run that failed is the build's failure, with its page",
    () => quick(fakeGitHub({ workflow: WORKFLOW, conclusion: "failure" })).build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "failed" && err.buildFailed && /runs\/100\/job\/1$/.test(err.url));
  await rejects("a run that ended without this build on the ref",
    () => quick(fakeGitHub({ workflow: WORKFLOW, wrongBuild: true })).build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "failed" && /p-pdf does not hold it/.test(err.message));

  const host = fakeGitHub({ workflow: WORKFLOW, polls: 50 });
  const builder = quick(host);
  const first = await builder.dispatch({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  await builder.dispatch({ branch: "p", main: "main.tex", compiler: "pdflatex" });
  await rejects("a newer build of the branch cancels this one",
    () => builder.wait({ branch: "p", build: first.build, runId: first.runId, since: first.since }),
    (err) => err.kind === "superseded");

  let asked = 0;
  const stopping = fakeGitHub({ workflow: WORKFLOW, polls: 50 });
  await rejects("a Stop stops the build, and cancels its run",
    () => quick(stopping).build({ branch: "p", main: "main.tex", compiler: "pdflatex", cancelled: () => ++asked > 2 }),
    (err) => err.cancelled && stopping.cancelled === 100);

  let clock = 0;
  const slow = fakeGitHub({ workflow: WORKFLOW, polls: 1e9 });
  await rejects("a build past the timeout is given up, and cancelled",
    () => new ActionsBuilder(slow, { workflow: WORKFLOW, pollMs: 1000, timeoutMs: 5000, now: () => clock,
      sleep: async (ms) => { clock += ms; } }).build({ branch: "p", main: "main.tex", compiler: "pdflatex" }),
    (err) => err.kind === "timeout" && err.buildFailed && slow.cancelled === 100);
}

// Compile with nothing changed dispatched a whole build (about 30 s on
// github.com) for the PDF already on <branch>-pdf. The last build is the
// answer when it compiled this document, this compiler, this image, the same
// label documents, worked, and compiled the project's files as they are --
// a machine sync since moves the head, not the project folder. Checked on
// the in-memory GitHub, whose contents listing, trees and commits are
// GitHub's shapes.
console.log("the last build, when nothing changed");
{
  const fake = createFakeGitHost({ owner: "me", repo: "papers", login: "me" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const host = createHost("github", { token: "t", owner: "me", repo: "papers", endpoint: `http://127.0.0.1:${server.address().port}` });
    const builder = new ActionsBuilder(host, { workflow: "unused here" });
    const first = await projectCommit(host, { branch: "paper", index: new Map(), writes: [{ path: "main.tex", bytes: encode("one\n") }] });
    const file = async (path, text) => { const bytes = typeof text === "string" ? encode(text) : text; return { path, bytes, id: await blobId(bytes) }; };
    async function landBuild(record) {
      const prior = await host.resolveRef("paper-pdf");
      await host.commit({ branch: "paper-pdf", message: `build: ${record.main} (${record.compiler}) from ${record.commit}`, parent: prior ? prior.commit : null,
        branchExists: !!prior, files: [await file("build.json", JSON.stringify(record)), await file("main.pdf", "%PDF-1.5 built"),
          await file("main.log", "This is pdfTeX\n"), await file("main.synctex.gz", new Uint8Array([31, 139])), await file("latexmk.txt", "ok\n")] });
    }
    const ok = { build: "b1", branch: "paper", main: "main.tex", compiler: "pdflatex", latexmk: 0, pdf: true,
      image: `texlive/texlive@${IMAGE.slice(IMAGE.indexOf("sha256:"))}`, commit: first.commit, xref: [] };
    const ask = (more = {}) => builder.lastBuildIfCurrent({ branch: "paper", main: "main.tex", compiler: "pdflatex", ...more });

    eq("no build yet: nothing to reuse", await ask(), null);
    await landBuild(ok);
    const before = host.requestCount;
    const same = await ask();
    eq("a build of the head is reused: its PDF, log and synctex, marked reused",
       [same && new TextDecoder().decode(same.pdf), same && same.log, same && same.synctex.length, same && same.reused, same && same.record.build],
       ["%PDF-1.5 built", "This is pdfTeX\n", 2, true, "b1"]);
    eq("asked in eight requests: the -pdf listing and the head together, the record, the four files", host.requestCount - before, 8);

    // A machine sync: the head moves, the project folder does not.
    const head = await host.resolveRef("paper");
    const tree = await host.readTree(head.tree);
    const manifest = await file("manifest.json", "{}");
    await host.commit({ branch: "paper", message: "sync 1: 1 chunk", parent: head.commit, branchExists: true,
      files: [...tree.map((e) => ({ path: e.path, id: e.id, skipUpload: true })), manifest] });
    check("after a machine sync the head is not the build's, and the build still answers", (await host.resolveRef("paper")).commit !== first.commit && !!(await ask()));

    eq("another main document, another compiler, a clean compile: a build",
       [await ask({ main: "other.tex" }), await ask({ compiler: "xelatex" }), await ask({ clean: true })], [null, null, null]);
    eq("another set of documents compiled first for their labels: a build", await ask({ xref: [{ job: "supplement", file: "xref-S.tex" }] }), null);
    // A document whose every build ends in errors (latexmk 12) rebuilt on
    // every Compile with nothing changed: 76 s for the same PDF, measured.
    await landBuild({ ...ok, build: "b2", latexmk: 12 });
    eq("a build with errors from a workflow that kept no halt is built again", await ask(), null);
    await landBuild({ ...ok, build: "b2h", latexmk: 12, halt: false });
    const failed = await ask();
    check("one with errors that made a PDF, the same stop-on-first-error, is reused",
          !!failed && failed.reused && failed.record.build === "b2h" && failed.record.latexmk === 12);
    eq("but not for a compile that would stop at the first error", await ask({ halt: true }), null);
    await landBuild({ ...ok, build: "b2s", latexmk: 12, halt: true });
    eq("and one that stopped answers only a compile that would stop",
       [await ask(), !!(await ask({ halt: true }))], [null, true]);
    await landBuild({ ...ok, build: "b2n", latexmk: 12, halt: false, pdf: false });
    eq("one whose errors left no PDF is built again", await ask(), null);
    await landBuild({ ...ok, build: "b2o", halt: true });
    check("a build with no errors answers either way", !!(await ask()) && !!(await ask({ halt: true })));
    await landBuild({ ...ok, build: "b3", image: "texlive/texlive@sha256:0000" });
    eq("nor one on another image than the page pins", await ask(), null);
    await landBuild({ ...ok, build: "b4" });
    check("the same build again answers", !!(await ask()));
    await projectCommit(host, { branch: "paper", index: await projectIndexAt(host, await host.resolveRef("paper")), writes: [{ path: "main.tex", bytes: encode("two\n") }] });
    eq("an edit since: a build", await ask(), null);
  } finally {
    server.close();
  }
}

// The workflow force-pushes <branch>-pdf. A project named "notes-pdf"
// beside a project "notes" would be replaced by notes's next build.
console.log("a project named like a build");
{
  const heads = { "notes-pdf": { commit: "a", message: "project: a new project" },
                  "paper-pdf": { commit: "b", message: "build: main.tex (pdflatex) from c1" },
                  "old-pdf": { commit: "c" } };
  const host = { resolveRef: async (name) => heads[name] || null };
  check("a project of that name is refused, and says why",
    /notes-pdf is a branch of its own, not notes's builds/.test(await pdfRefProblem(host, "notes") || ""));
  eq("a build's ref, no ref, or a head with no message to read is not",
    [await pdfRefProblem(host, "paper"), await pdfRefProblem(host, "fresh"), await pdfRefProblem(host, "old")], [null, null, null]);
}

console.log("\nhow many times latexmk ran TeX on the document");
{
  const banner = "Latexmk: This is Latexmk, John Collins, 7 Jan. 2026. Version 4.87.\n";
  const run = (n, rule = "pdflatex") => `------------\nRun number ${n} of rule '${rule}'\n------------\n`;
  eq("two runs of pdflatex, bibtex between them not counted",
     latexmkRuns(banner + run(1) + run(1, "bibtex main") + run(2)), 2);
  eq("xelatex and lualatex count too", latexmkRuns(banner + run(1, "xelatex") + run(2, "lualatex")), 2);
  eq("only the compiled document's: the label documents' runs come first",
     latexmkRuns(banner + run(1) + run(2) + run(3) + "xref: xref-2.tex from supplement.aux, 28 labels (latexmk exit 0)\n" + banner + run(1)), 1);
  eq("nothing to do is no run", latexmkRuns(banner + "Latexmk: All targets (main.pdf) are up-to-date\n"), 0);
  eq("output that says neither is unknown", latexmkRuns("something else\n"), null);
  eq("no output", latexmkRuns(""), null);
  eq("no text at all", latexmkRuns(undefined), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failed: " + failures.join("; ")); process.exit(1); }
