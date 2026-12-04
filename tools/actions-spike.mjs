// The GitHub engine's spike: how long a project branch takes to become a
// PDF when GitHub's runner compiles it with a native TeX Live.
//
// Option B of the GitHub engine (tools/actions/tex-compile.yml): the
// official texlive/texlive image rather than the user's own 32-bit disk.
// Before the page grows an engine option for it, this measures what a user
// would wait for, from the dispatch the page would send to the moment the
// PDF's ref answers, on samples from texs/ that the machine and the tab
// already compile: a starter, a journal article, a 13-page IEEE paper with
// BibTeX, the Spanish ETSII thesis template (babel, TikZ, biber; 4-6
// minutes a pass on the machine, 45 s in the tab) and the Inria poster
// under XeLaTeX.
//
// It writes to a repository kept for tests (RRD_REPO, never the app's own, texbranch, once rrd-app):
// the workflow on its default branch, then one throwaway
// opencode-ci-<sample>-<run> branch per sample holding project/ alone,
// which it deletes with its -pdf ref unless --keep. The token comes from
// the environment (GH_TOKEN or GITHUB_TOKEN) and is never printed.
//
// Round 1 makes each branch; every later round edits its main document
// and builds again, after waiting for the repository's runs to settle (the
// job that rebuilds the repository's own TeX Live from a traced build). So
// round 1 shows a build with nothing kept, and the rounds after it what a
// user's next compiles cost: the own copy and the last compile's files.
// Measured from no own copy (five samples, three rounds): 55-104 s, then
// 15-25 s. The table's `tree` says which TeX Live a build began on
// ("own+whole": the copy lacked something), `carried` how many files the
// last build left it.
//
//   $env:GH_TOKEN = (gh auth token); $env:RRD_REPO = "owner/sandbox"
//   node tools/actions-spike.mjs [--source cache] [--rounds 3] [--only etsii,inria]
//                                [--clean] [--medium] [--keep] [--out results.json]
//
// A private repository spends Actions minutes (about 2,000 a month on the
// Free plan); a round of the five samples is five jobs of a few minutes.

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isBuildOutput, isTreePath } from "../src/tex/project.js";
import { templateFiles } from "../src/tex/templates.js";
import { plan as xrefPlan } from "../src/tex/xref.js";
import { IMAGE } from "../src/tex/actions.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = "tex-compile.yml";
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW}`;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
};

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const repo = process.env.RRD_REPO;
if (!token || !repo) {
  console.error("needs GH_TOKEN (or GITHUB_TOKEN) and RRD_REPO=owner/repo in the environment");
  process.exit(2);
}
if (/\/(texbranch|rrd-app)$/i.test(repo)) {
  console.error("refusing to write the app's own repository; point RRD_REPO at a sandbox");
  process.exit(2);
}

const run = Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4);
const rounds = Number(option("--rounds", "1"));
const only = option("--only", "")?.split(",").filter(Boolean) ?? [];

const FIVE = [
  { name: "starter", template: "article", compiler: "pdflatex" },
  { name: "journal", dir: "texs/journal", main: "saucis.tex", compiler: "pdflatex" },
  { name: "fqdoa", dir: "texs/fqdoa", main: "fqdoa_tc.tex", compiler: "pdflatex" },
  { name: "etsii", dir: "texs/Plantilla_LaTeX_TFT_ETSII", main: "main.tex", compiler: "pdflatex" },
  { name: "inria", dir: "texs/inria", main: "inria-poster.tex", compiler: "xelatex" }
];
// --all: every document of texs/, with the engine each needs: fontspec
// means XeLaTeX; book's latexmkrc picks its own; texs/overleaf/README.md
// names the two of its templates that need XeLaTeX.
const OVERLEAF = ["bibliography-multibib", "book-basic", "calendar-cdcalendar", "chemistry-lab-report",
  "conference-nlp4call", "cv-latexcv-minimalistic", "cv-resume-sb2nov", "exam-math",
  "formal-letter-official-addressee", "homework-carleton", "journal-ieee-one-column",
  "newsletter-un-periodico", "poster-gemini", "presentation-tutorium", "report-cibb-short-paper",
  "thesis-cleanthesis"].map((name) => ({
  name: `ol-${name}`, dir: `texs/overleaf/${name}`,
  main: name === "conference-nlp4call" ? "nlp4call_template.tex" : "main.tex",
  compiler: ["newsletter-un-periodico", "poster-gemini"].includes(name) ? "xelatex" : "pdflatex"
}));
const ALL = [
  ...FIVE,
  { name: "ieee-tim", dir: "texs/1A_Final_Manuscript", main: "IEEE_TIM_DOA.tex", compiler: "pdflatex" },
  { name: "biodata", dir: "texs/biodata", main: "Bio-Data.tex", compiler: "pdflatex" },
  { name: "book", dir: "texs/book", main: "main.tex", compiler: "pdflatex" },
  { name: "cv", dir: "texs/cv", main: "main.tex", compiler: "pdflatex" },
  { name: "gemini", dir: "texs/gemini-master", main: "poster.tex", compiler: "xelatex" },
  { name: "jarticle", dir: "texs/journal-article", main: "main.tex", compiler: "pdflatex" },
  { name: "personal-resume", dir: "texs/personal", main: "Resume v0.17.tex", compiler: "pdflatex" },
  { name: "personal-biodata", dir: "texs/personal", main: "Bio-Data.tex", compiler: "xelatex" },
  { name: "qdoa", dir: "texs/qdoa", main: "paper_qdoa.tex", compiler: "pdflatex" },
  { name: "resume", dir: "texs/resume", main: "Prasad_Patil_Resume_altacv.tex", compiler: "pdflatex" },
  { name: "rrd", dir: "texs/rrd", main: "repo-as-root-disk.tex", compiler: "pdflatex" },
  { name: "rrd-supplement", dir: "texs/rrd", main: "supplement.tex", compiler: "pdflatex" },
  { name: "template", dir: "texs/template", main: "main.tex", compiler: "pdflatex" },
  { name: "units", dir: "texs/uniTS", main: "presentazione.tex", compiler: "pdflatex" },
  { name: "loose-resume", dir: "texs", main: "Resume v0.17.tex", only: ["Resume v0.17.tex"], compiler: "pdflatex" },
  ...OVERLEAF
];
const SAMPLES = (flag("--all") ? ALL : FIVE).filter((sample) => !only.length || only.includes(sample.name));

// IMAGE is the page's: TeX Live 2026 full (2.8 GB compressed), pinned;
// latest-medium is 0.9 GB and lacks much of what these samples load, which
// is the question.
const IMAGES = flag("--medium") ? [IMAGE, "latest-medium"] : [IMAGE];
// image pulls the image every run; cache restores its TeX Live tree from
// the repository's Actions cache (the first run copies it there).
const SOURCE = option("--source", "image");

// -- GitHub's API -------------------------------------------------------

async function api(method, path, body, { allow = [] } = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok && !allow.includes(response.status)) {
    const text = await response.text();
    throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  }
  if (response.status === 204) return { status: 204 };
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function installWorkflow() {
  const local = readFileSync(join(ROOT, "tools", "actions", WORKFLOW));
  const { json: info } = await api("GET", `/repos/${repo}`);
  const branch = info.default_branch;
  const found = await api("GET", `/repos/${repo}/contents/${WORKFLOW_PATH}?ref=${branch}`, null, { allow: [404] });
  if (found.status === 200 && Buffer.from(found.json.content, "base64").equals(local)) return branch;
  await api("PUT", `/repos/${repo}/contents/${WORKFLOW_PATH}`, {
    message: "rrd compile workflow (actions spike)",
    content: local.toString("base64"),
    branch,
    ...(found.status === 200 ? { sha: found.json.sha } : {})
  });
  console.log(`installed ${WORKFLOW_PATH} on ${repo}@${branch}`);
  return branch;
}

// -- a sample as a project branch ----------------------------------------

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function sampleFiles(sample) {
  if (sample.template) {
    const { main, files } = templateFiles(sample.template);
    sample.main = main;
    return files;
  }
  const root = join(ROOT, sample.dir);
  const job = sample.main.replace(/\.tex$/, "");
  return walk(root)
    .map((full) => ({ path: relative(root, full).split("\\").join("/"), full }))
    // What the branch's project/ would hold: no build outputs, not the
    // main document's PDF, no path a git tree cannot hold.
    .filter(({ path }) => isTreePath(path) && !isBuildOutput(path) && path !== `${job}.pdf`)
    .filter(({ path }) => !sample.only || sample.only.includes(path))
    .map(({ path, full }) => ({ path, bytes: readFileSync(full) }));
}

async function makeBranch(branch, files) {
  const tree = [];
  for (const file of files) {
    const { json: blob } = await api("POST", `/repos/${repo}/git/blobs`, {
      content: Buffer.from(file.bytes).toString("base64"),
      encoding: "base64"
    });
    tree.push({ path: `project/${file.path}`, mode: "100644", type: "blob", sha: blob.sha });
  }
  const { json: made } = await api("POST", `/repos/${repo}/git/trees`, { tree });
  const { json: commit } = await api("POST", `/repos/${repo}/git/commits`, {
    message: "project: actions spike sample", tree: made.sha, parents: []
  });
  await api("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
  return files.reduce((sum, file) => sum + file.bytes.length, 0);
}

// A later round edits the main document, as a user would between compiles:
// the build after it is the one the carried files are for.
async function editBranch(branch, sample, round) {
  const { json: ref } = await api("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  const { json: commit } = await api("GET", `/repos/${repo}/git/commits/${ref.object.sha}`);
  const main = sampleFiles(sample).find((f) => f.path === sample.main);
  const bytes = Buffer.concat([Buffer.from(main.bytes), Buffer.from(`
% edited for round ${round}
`)]);
  const { json: blob } = await api("POST", `/repos/${repo}/git/blobs`, { content: bytes.toString("base64"), encoding: "base64" });
  const { json: tree } = await api("POST", `/repos/${repo}/git/trees`, {
    base_tree: commit.tree.sha, tree: [{ path: `project/${sample.main}`, mode: "100644", type: "blob", sha: blob.sha }]
  });
  const { json: next } = await api("POST", `/repos/${repo}/git/commits`, {
    message: `project: edit for round ${round}`, tree: tree.sha, parents: [ref.object.sha]
  });
  await api("PATCH", `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: next.sha });
}

async function deleteRef(branch) {
  await api("DELETE", `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, null, { allow: [404, 422] });
}

// -- one build ------------------------------------------------------------

async function findRun(build, since) {
  for (let tries = 0; tries < 60; tries++) {
    const { json } = await api("GET",
      `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=50&created=${encodeURIComponent(`>=${since}`)}`);
    const hit = json.workflow_runs.find((r) => r.display_title === `tex compile ${build}`);
    if (hit) return hit.id;
    await wait(2000);
  }
  throw new Error(`no run appeared for ${build}`);
}

// What the page would do: poll the -pdf ref until its build.json names
// this build. Read through the contents API with the ref, every 3 s.
async function waitForPdf(branch, build, deadline) {
  while (Date.now() < deadline) {
    const got = await api("GET",
      `/repos/${repo}/contents/build.json?ref=${encodeURIComponent(`${branch}-pdf`)}`, null, { allow: [404] });
    if (got.status === 200) {
      const record = JSON.parse(Buffer.from(got.json.content, "base64").toString("utf8"));
      if (record.build === build) return record;
    }
    await wait(3000);
  }
  return null;
}

async function pdfSize(branch, job) {
  const got = await api("GET",
    `/repos/${repo}/contents/${encodeURIComponent(job)}.pdf?ref=${encodeURIComponent(`${branch}-pdf`)}`, null,
    { allow: [404] });
  return got.status === 200 ? got.json.size : 0;
}

async function oneBuild(sample, image, round, defaultBranch, made) {
  // One branch a sample: round 1 makes it, each later round edits it.
  const branch = `opencode-ci-${sample.name}-${run}-${image.split("@")[0].replace(/^latest-?/, "") || "full"}`;
  const files = sampleFiles(sample);
  made.add(branch);
  const bytes = round === 1 ? await makeBranch(branch, files) : (await editBranch(branch, sample, round), 0);
  const build = `${branch}-${Date.now().toString(36)}`;
  const since = new Date(Date.now() - 60_000).toISOString();
  const started = Date.now();
  // The documents whose labels the main one reads, as the page sends them (xref.js plan()).
  const roots = files.filter((f) => !f.path.includes("/") && /\.tex$/i.test(f.path) && !f.path.startsWith("xref-"))
    .map((f) => ({ name: f.path.replace(/\.tex$/i, ""), text: Buffer.from(f.bytes).toString("utf8") }));
  const xref = roots.length > 1 && !sample.main.includes("/") ? xrefPlan(roots, sample.main.replace(/\.tex$/i, "")) : [];
  const body = { ref: defaultBranch, inputs: { branch, main: sample.main, compiler: sample.compiler, image, build, source: SOURCE, ...(flag("--clean") ? { clean: "1" } : {}), ...(flag("--debug") ? { debug: "1" } : {}), ...(xref.length ? { xref: JSON.stringify(xref) } : {}) } };
  const path = `/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`;
  // Newer GitHub answers the run's id when asked; an older one may refuse
  // the field, and then the run is found by its name.
  let dispatched = await api("POST", path, { ...body, return_run_details: true }, { allow: [422] });
  if (dispatched.status === 422) dispatched = await api("POST", path, body);
  const runId = dispatched.json?.workflow_run_id ?? await findRun(build, since);
  const record = await waitForPdf(branch, build, started + 25 * 60_000);
  const visible = Date.now();
  const { json: runInfo } = await api("GET", `/repos/${repo}/actions/runs/${runId}`);
  const { json: jobs } = await api("GET", `/repos/${repo}/actions/runs/${runId}/jobs`);
  const job = jobs.jobs[0];
  const at = (iso) => (iso ? Date.parse(iso) : NaN);
  return {
    sample: sample.name, image, round, branch, files: files.length, bytes,
    conclusion: runInfo.conclusion ?? runInfo.status,
    runId,
    record,
    pdfBytes: record?.pdf ? await pdfSize(branch, sample.main.replace(/\.tex$/, "").split("/").pop()) : 0,
    ms: {
      // Dispatch to the job's first step: GitHub queueing a runner.
      queue: at(job?.started_at) - started,
      job: at(job?.completed_at) - at(job?.started_at),
      // What the user waits for: the dispatch to the -pdf ref answering.
      toPdf: record ? visible - started : NaN
    }
  };
}

// -- the run ------------------------------------------------------------------

async function settle() {
  for (let tries = 0; tries < 120; tries++) {
    const { json } = await api("GET", `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=20`);
    if (!json.workflow_runs.some((r) => r.status !== "completed")) return;
    await wait(10_000);
  }
}

const seconds = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : "-");

async function main() {
  const defaultBranch = await installWorkflow();
  // A workflow added a moment ago can refuse a dispatch until GitHub has
  // indexed it.
  await wait(5000);
  const results = [];
  const made = new Set();
  try {
    for (let round = 1; round <= rounds; round++) {
      // A round after a build on the whole tree waits for the job that
      // rebuilds the repository's own TeX Live from it; that copy is what
      // the round measures.
      if (round > 1) await settle();
      const jobs = [];
      for (const image of IMAGES) {
        for (const sample of SAMPLES) {
          if (image !== IMAGE && !["starter", "etsii"].includes(sample.name)) continue;
          // Started apart: 36 branches made at once tripped GitHub's secondary rate limit.
          if (jobs.length) await wait(2000);
          jobs.push((async () => {
            try {
              return await oneBuild(sample, image, round, defaultBranch, made);
            } catch (err) {
              return { sample: sample.name, image, round, error: err.message };
            }
          })());
        }
      }
      results.push(...await Promise.all(jobs));
    }
  } finally {
    if (!flag("--keep")) {
      for (const branch of made) {
        await deleteRef(branch);
        await deleteRef(`${branch}-pdf`);
      }
    }
  }

  console.log("");
  console.log(`source: ${SOURCE}`);
  console.log("sample   image          round  result        files  queue s  checkout s  get TL s  compile s  job s  to PDF s  PDF KB  latexmk  tree   carried");
  for (const r of results) {
    if (r.error) {
      console.log(`${r.sample.padEnd(8)} ${r.image.padEnd(14)} ${String(r.round).padEnd(6)} error: ${r.error}`);
      continue;
    }
    const m = r.record?.ms ?? {};
    console.log([
      r.sample.padEnd(8), r.image.padEnd(14), String(r.round).padEnd(6),
      String(r.conclusion).padEnd(13), String(r.files).padStart(5),
      seconds(r.ms.queue).padStart(8), seconds(m.checkout).padStart(11), seconds(m.pull).padStart(9),
      seconds(m.compile).padStart(10), seconds(r.ms.job).padStart(6), seconds(r.ms.toPdf).padStart(9),
      String(Math.round(r.pdfBytes / 1024)).padStart(7), String(r.record?.latexmk ?? "-").padStart(8), `  ${String(r.record?.tree ?? "-")}${r.record?.whole ? "+whole" : ""}`.padEnd(13), String(r.record?.carried ?? "-").padStart(4)
    ].join(" "));
  }
  const versions = results.find((r) => r.record)?.record;
  if (versions) console.log(`\n${versions.texlive}\n${versions.engine}\n${versions.image}`);
  const out = option("--out", null);
  if (out) writeFileSync(out, JSON.stringify(results, null, 2));
  if (results.some((r) => r.error || !r.record?.pdf)) process.exitCode = 1;
}

await main();
