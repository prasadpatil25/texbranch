// Tests for the GitHub engine: src/tex/actions.js and the workflow it starts
// (tools/actions/rrd-compile.yml).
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
  ActionsBuilder, BuildError, pdfRef, supportsActions, buildId, WORKFLOW_PATH, WORKFLOW_FILE,
  BUILD_COMPILERS, IMAGE, SOURCE, pdfRefProblem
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

const WORKFLOW = readFileSync(fileURLToPath(new URL("../tools/actions/rrd-compile.yml", import.meta.url)), "utf8");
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
function fakeGitHub({ workflow = null, writable = true, runDetails = true, conclusion = "success",
                      staleReads = 0, polls = 2, wrongBuild = false, jobs404 = 0, publishedFirst = false } = {}) {
  const calls = [];
  const files = new Map();
  if (workflow !== null) files.set(WORKFLOW_PATH, { text: workflow, sha: "wf1" });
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
      if (method === "POST" && path.endsWith(`/actions/workflows/${WORKFLOW_FILE}/dispatches`)) {
        if (!files.has(WORKFLOW_PATH)) throw httpError(404, "Not Found");
        if (body.return_run_details && !runDetails) throw httpError(422, "Invalid request: return_run_details is not a permitted key");
        // GitHub refuses an input the default branch's workflow does not declare.
        const declared = new Set([...files.get(WORKFLOW_PATH).text.matchAll(/^ {6}([a-z]+):\n {8}description:/gm)].map((m) => m[1]));
        const unexpected = Object.keys(body.inputs).filter((name) => !declared.has(name));
        if (unexpected.length) throw httpError(422, `Unexpected inputs provided: ${JSON.stringify(unexpected)}`);
        for (const run of runs) if (run.inputs.branch === body.inputs.branch && run.status !== "completed") {
          // The workflow's concurrency group: a newer build cancels an older one.
          run.status = "completed"; run.conclusion = "cancelled";
        }
        const run = { id: 100 + runs.length, inputs: body.inputs, ref: body.ref, status: "queued", polls: 0,
                      html_url: `https://github.com/me/papers/actions/runs/${100 + runs.length}` };
        runs.push(run);
        host.dispatched = body;
        return body.return_run_details ? { workflow_run_id: run.id, html_url: run.html_url } : null;
      }
      if (method === "GET" && path.includes(`/actions/workflows/${WORKFLOW_FILE}/runs`)) {
        return { workflow_runs: runs.map((r) => ({ id: r.id, display_title: `rrd compile ${r.inputs.build}` })) };
      }
      const runMatch = /\/actions\/runs\/(\d+)\/(cancel|jobs)$/.exec(path);
      if (runMatch) {
        const run = runs.find((r) => r.id === Number(runMatch[1]));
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
            run.status = "completed"; run.conclusion = conclusion;
            if (conclusion === "success" && !publishedFirst) land(run);
          } else run.status = "in_progress";
        }
        const jobs = [{ name: "compile", status: run.status, conclusion: run.conclusion || null, html_url: `${run.html_url}/job/1`, steps }];
        if (run.status === "completed" && run.conclusion === "success") jobs.push({ name: "the repository's TeX Live", status: "in_progress", conclusion: null });
        return { jobs };
      }
      // A branch's top folder (the contents API), lagging as ref reads do.
      const listing = /^\/repos\/me\/papers\/contents\?ref=([^&]+)$/.exec(path);
      if (method === "GET" && listing) {
        let ref = refs.get(decodeURIComponent(listing[1]));
        if (ref && ref.stale > 0) { ref.stale--; ref = ref.previous; }
        if (!ref) throw httpError(404, "No commit found for the ref");
        return ref.tree.map((e) => ({ type: "file", name: e.path, path: e.path, sha: e.id }))
          .concat([{ type: "dir", name: "state", path: "state", sha: "d1" }]);
      }
      throw httpError(500, `fake has no ${method} ${path}`);
    },
    async resolveRef(name) {
      calls.push(`ref ${name}`);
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
    calls, files, runs
  };
  return host;
}

const quick = (host, extra = {}) => new ActionsBuilder(host, {
  workflow: WORKFLOW, workflowUrl: "https://example.test/rrd-compile.yml",
  pollMs: 1, sleep: async () => {}, ...extra
});

console.log("the workflow file and what the page sends");
{
  const declared = [...WORKFLOW.matchAll(/^ {6}([a-z]+):\n {8}description:/gm)].map((m) => m[1]);
  eq("the workflow declares the inputs the dispatch sends",
     declared.filter((n) => n !== "debug"), ["branch", "main", "compiler", "image", "build", "source", "clean", "xref", "halt"]);
  check("its run name carries the build id, which findRun() matches", /run-name: rrd compile \$\{\{ inputs\.build \}\}/.test(WORKFLOW));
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
  eq("the workflow's twelve scripts were found", scripts.length, 12);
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
  check("the repository's own copy and the project's are rebuilt after the PDF is published",
        at("Publish to <branch>-pdf") < at("Rebuild the repository's TeX Live and the project's") &&
        at("Rebuild the repository's TeX Live and the project's") < at("Keep the repository's TeX Live in the cache") &&
        at("Rebuild the repository's TeX Live and the project's") < at("Keep the project's TeX Live in the cache"));
  check("what a compile wrote is published under state/ for the next build", /out\/state\//.test(WORKFLOW) &&
        /git -C "\$prev" archive FETCH_HEAD state/.test(WORKFLOW));
  // latexmk keeps a record of the failed run and, with the sources unchanged, answered a
  // retry "Nothing to do" (measured on github.com: every retry on the whole tree failed).
  check("a retry forces latexmk past its record of the failed run",
        WORKFLOW.split("compile_once again").length === 3 && WORKFLOW.includes('force="-g"') &&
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
     { installed: false, current: false, defaultBranch: "trunk", sha: null });
  const host = fakeGitHub();
  const builder = quick(host);
  await builder.install();
  eq("installed on the default branch", host.put.branch, "trunk");
  check("as a new file (no sha)", !("sha" in host.put));
  eq("and then it is there and current", await builder.status(),
     { installed: true, current: true, defaultBranch: "trunk", sha: "wf2" });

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
    WORKFLOW.includes('cmp -s used.tsv "$dir/rrd/used.tsv"') && WORKFLOW.includes('cmp -s limit "$dir/rrd/limit"') &&
    WORKFLOW.includes("cat files.txt known.txt used.tsv limit | sha256sum") && WORKFLOW.includes('cp files.txt known.txt used.tsv limit "$dir/rrd/"'));
  check("a copy not pruned under this limit is rebuilt after the build that restored it, traced or not",
    WORKFLOW.includes(`[ "$(cat ~/texlive-own/rrd/limit 2>/dev/null)" != "$OWN_LIMIT_MB" ]`) &&
    WORKFLOW.includes("prune: ${{ steps.get.outputs.prune }}") &&
    WORKFLOW.includes("if: (needs.compile.outputs.traced == '1' || needs.compile.outputs.prune == '1') && inputs.source == 'cache'") &&
    /^ {2}OWN_LIMIT_MB: 1024$/m.test(WORKFLOW));
}

console.log("what a copy takes of a unit");
{
  // Measured on five kinds of document: ConTeXt's 43.5 MB base folder came
  // whole into every pdfLaTeX document's copy for one file the graphics
  // driver reads, and font families in every form made a repository's copy
  // 1,024 MB of fonts out of 1.2 GB.
  const dedent = (text) => text.split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const script = dedent(WORKFLOW.match(/<<'NODE'\n([\s\S]*?)\n {10}NODE\n/)[1]);
  const { mkdtempSync, mkdirSync, writeFileSync: write, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const temp = mkdtempSync(join(tmpdir(), "rrd-units-"));
  try {
    const tree = join(temp, "texlive");
    const put = (rel, size = 100) => { mkdirSync(dirname(join(tree, rel)), { recursive: true }); write(join(tree, rel), Buffer.alloc(size)); };
    put("texmf.cnf", 10);
    put("texmf-dist/web2c/texmf.cnf", 10);
    put("texmf-dist/tex/context/base/mkii/supp-pdf.mkii", 100);   // what the graphics driver reads
    put("texmf-dist/tex/context/base/mkiv/huge.lua", 4000);       // the rest of a big folder
    put("texmf-dist/tex/latex/small/small.sty", 100);
    put("texmf-dist/tex/latex/small/small-helper.def", 100);      // a small package comes whole
    put("texmf-dist/fonts/opentype/public/fira/FiraSans-Regular.otf");
    put("texmf-dist/fonts/opentype/public/fira/FiraSans-Bold.otf");   // a face no build used yet
    put("texmf-dist/fonts/type1/public/fira/FiraSans-Regular.pfb");   // a form XeTeX never reads
    put("texmf-dist/fonts/afm/public/fira/FiraSans-Regular.afm");
    put("texmf-dist/fonts/tfm/public/cm/cmr10.tfm");
    put("texmf-dist/fonts/type1/public/amsfonts/cm/cmr10.pfb");
    const ROOT = "/usr/local/texlive/2026";
    const open = (rel) => `openat(AT_FDCWD, "${ROOT}/${rel}", O_RDONLY) = 3`;
    mkdirSync(join(temp, "traces", "1"), { recursive: true });
    write(join(temp, "traces", "1", "trace.txt"), [
      open("texmf-dist/tex/context/base/mkii/supp-pdf.mkii"), open("texmf-dist/tex/latex/small/small.sty"),
      open("texmf-dist/fonts/opentype/public/fira/FiraSans-Regular.otf"), open("texmf-dist/fonts/tfm/public/cm/cmr10.tfm")
    ].join("\n") + "\n");
    // A 1 KiB limit for a unit, so the 4 KB folder is big and the 200 B one is not.
    const run = spawnSync(process.execPath, ["-", ROOT, tree, join(temp, "traces"), "", ""], {
      input: script, cwd: temp, encoding: "utf8", env: { ...process.env, OWN_LIMIT_MB: "10", BIG_UNIT_MB: String(1024 / 1048576) }
    });
    const got = run.stdout.trim().split("\n");
    check("a package folder past the limit comes as the file opened", run.status === 0 &&
      got.includes("texmf-dist/tex/context/base/mkii/supp-pdf.mkii") && !got.includes("texmf-dist/tex/context/base/mkiv/huge.lua"), run.stderr + run.stdout);
    check("a small one comes whole", got.includes("texmf-dist/tex/latex/small/small-helper.def"), run.stdout);
    check("a font family comes with every face, in the form read: OpenType for XeTeX",
      got.includes("texmf-dist/fonts/opentype/public/fira/FiraSans-Bold.otf") &&
      !got.includes("texmf-dist/fonts/type1/public/fira/FiraSans-Regular.pfb") && !got.includes("texmf-dist/fonts/afm/public/fira/FiraSans-Regular.afm"), run.stdout);
    check("and a metric read leaves out the family's Type 1 until a build reads that",
      got.includes("texmf-dist/fonts/tfm/public/cm/cmr10.tfm") && !got.includes("texmf-dist/fonts/type1/public/amsfonts/cm/cmr10.pfb"), run.stdout);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  // The project's own copy first, the repository's for its first builds, then the whole tree.
  const steps = [...WORKFLOW.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
  const first = (name) => steps.indexOf(name);
  check("a build restores the project's copy, then the repository's, then the whole tree",
    first("Restore the project's TeX Live") >= 0 && first("Restore the project's TeX Live") < first("Restore the repository's TeX Live") &&
    WORKFLOW.includes("if: inputs.source == 'cache' && inputs.clean == '' && steps.proj.outputs.cache-matched-key == ''") &&
    WORKFLOW.includes("if: inputs.source == 'cache' && steps.proj.outputs.cache-matched-key == '' && (steps.own.outputs.cache-matched-key == '' || inputs.clean != '')"));
  check("the project's copy is named by its branch, hashed",
    WORKFLOW.includes(`echo "PROJ_KEY_PREFIX=\${PROJ_PREFIX}$(printf '%s' "$BRANCH" | sha256sum | cut -c1-16)-" >> "$GITHUB_ENV"`) &&
    /^ {2}PROJ_PREFIX: rrd-texlive-\$\{\{ inputs\.image \}\}-proj-v2-$/m.test(WORKFLOW) && /^ {2}OWN_PREFIX: rrd-texlive-\$\{\{ inputs\.image \}\}-own-v2-$/m.test(WORKFLOW));
  check("a build on anything but its project's copy is traced, and says whose it was",
    WORKFLOW.includes(`[ "$SOURCE" = cache ] && [ "$TREE" != proj ] && command -v strace > /dev/null && traced=1`) &&
    WORKFLOW.includes(`echo "$PROJ_KEY_PREFIX" > "$RUNNER_TEMP/rrd-trace/project.txt"`));
  check("the rebuild makes the project's copy from that project's traces alone",
    WORKFLOW.includes(`if [ "$(cat "$d/project.txt" 2>/dev/null)" = "$proj" ]; then cp -r "$d" proj-traces/; fi`) &&
    WORKFLOW.includes(`rebuild ~/texlive-proj "$GITHUB_WORKSPACE/proj-traces" "$PROJ_LIMIT_MB" "$PROJ_KEY_PREFIX" "$PROJ_KEY" PROJ`));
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

    // The workflow's lacking(), on pdfTeX's own words for a font file a copy
    // lacks: a family is kept in the forms its builds read, and one loaded
    // before only for its metrics needs its outlines once a glyph is set.
    const lackingFn = WORKFLOW.match(/\n( {10}lacking\(\) \{\n[\s\S]*?\n {10}\}\n)/)[1]
      .split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
    const dir = mkdtempSync(join(tmpdir(), "rrd-lacking-"));
    try {
      write(join(dir, "latexmk.out"), [
        "!pdfTeX error: pdflatex (file ecrm1000.pfb): cannot open Type 1 font file for reading",
        "!pdfTeX error: pdflatex (file cm-super-t1.enc): cannot open encoding file for reading",
        "Output written on main.pdf (1 page)."
      ].join("\n") + "\n");
      const r = spawnSync(shell, [], { cwd: dir, encoding: "utf8",
        input: ["RUNNER_TEMP=.", "JOB_DIR=.", "JOB=main", ": > xref-jobs.txt", "mkdir -p work/project", lackingFn, "lacking"].join("\n") + "\n" });
      const said = r.stdout.trim().split("\n").filter(Boolean);
      eq("a Type 1 font file or an encoding the copy lacks is a lack: the build compiles on the whole tree",
         said.map((l) => /cannot open (Type 1 font|encoding) file/.test(l)), [true, true]);
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
    }

    // The workflow's whole_tree: the cache's image is mounted, and a tree
    // that came any other way (an older workflow's archive of its files,
    // or copied out of the Docker image) is made the image for the cache.
    // Unpacked file by file, the whole tree took 26-61 s on the runners.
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
        const r = spawnSync(shell, [], { cwd: at, encoding: "utf8",
          input: [...stubs, setup, wholeFn, "whole_tree"].join("\n") + "\n" });
        const lines = (f) => (existsSync(join(at, f)) ? read(join(at, f), "utf8").split("\n").filter(Boolean) : []);
        return { status: r.status, err: r.stderr, calls: lines("calls.out"), env: lines("env.out") };
      } finally {
        try { rmSync(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in tmp */ }
      }
    };
    const mounted = whole('mkdir -p "$HOME/texlive-image" && : > "$HOME/texlive-image/whole.sqfs"');
    check("the cache's image is mounted read-only, nothing unpacked or remade",
      mounted.status === 0 && mounted.calls.some((c) => /^sudo mount -t squashfs -o loop,ro .*texlive-image\/whole\.sqfs .*\/texlive$/.test(c)) &&
      !mounted.calls.some((c) => /^(mksquashfs|docker)/.test(c)) && !mounted.env.includes("FULL_MISS=1") && mounted.env.includes("TREE=whole"),
      JSON.stringify(mounted));
    const archived = whole('mkdir -p "$HOME/texlive/rrd"');
    check("an older workflow's archive, unpacked, is made the image once and kept (FULL_MISS)",
      archived.calls.some((c) => /^mksquashfs .*\/texlive .*\/texlive-image\/whole\.sqfs -comp zstd -Xcompression-level 3 /.test(c)) &&
      !archived.calls.some((c) => /^docker/.test(c)) && archived.env.includes("FULL_MISS=1"), JSON.stringify(archived));
    const fresh = whole(":");
    check("with neither, the tree comes out of the Docker image and is made the image",
      fresh.calls.some((c) => c === "docker pull") && fresh.calls.some((c) => /^mksquashfs /.test(c)) && fresh.env.includes("FULL_MISS=1"),
      JSON.stringify(fresh));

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
    await landBuild({ ...ok, build: "b2", latexmk: 12 });
    eq("a build that failed is not reused", await ask(), null);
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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failed: " + failures.join("; ")); process.exit(1); }
