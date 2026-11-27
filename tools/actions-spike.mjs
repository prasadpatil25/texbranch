// The GitHub engine's spike: how long a project branch takes to become a
// PDF when GitHub's runner compiles it with a native TeX Live.
//
// Option B of the GitHub engine (tools/actions/rrd-compile.yml): the
// official texlive/texlive image rather than the user's own 32-bit disk.
// Before the page grows an engine option for it, this measures what a user
// would wait for, from the dispatch the page would send to the moment the
// PDF's ref answers, on samples from texs/ that the machine and the tab
// already compile: a starter, a journal article, a 13-page IEEE paper with
// BibTeX, the Spanish ETSII thesis template (babel, TikZ, biber; 4-6
// minutes a pass on the machine, 45 s in the tab) and the Inria poster
// under XeLaTeX.
//
// It writes to a repository kept for tests (RRD_REPO, never rrd-app):
// the workflow on its default branch, then one throwaway
// opencode-ci-<sample>-<run> branch per sample holding project/ alone,
// which it deletes with its -pdf ref unless --keep. The token comes from
// the environment (GH_TOKEN or GITHUB_TOKEN) and is never printed.
//
//   $env:GH_TOKEN = (gh auth token); $env:RRD_REPO = "owner/sandbox"
//   node tools/actions-spike.mjs [--rounds 2] [--only etsii,inria]
//                                [--medium] [--keep] [--out results.json]
//
// A private repository spends Actions minutes (about 2,000 a month on the
// Free plan); a round of the five samples is five jobs of a few minutes.

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isBuildOutput, isTreePath } from "../src/tex/project.js";
import { templateFiles } from "../src/tex/templates.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = "rrd-compile.yml";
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
if (/\/rrd-app$/i.test(repo)) {
  console.error("refusing to write the app's own repository; point RRD_REPO at a sandbox");
  process.exit(2);
}

const run = Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4);
const rounds = Number(option("--rounds", "1"));
const only = option("--only", "")?.split(",").filter(Boolean) ?? [];

const SAMPLES = [
  { name: "starter", template: "article", compiler: "pdflatex" },
  { name: "journal", dir: "texs/journal", main: "saucis.tex", compiler: "pdflatex" },
  { name: "fqdoa", dir: "texs/fqdoa", main: "fqdoa_tc.tex", compiler: "pdflatex" },
  { name: "etsii", dir: "texs/Plantilla_LaTeX_TFT_ETSII", main: "main.tex", compiler: "pdflatex" },
  { name: "inria", dir: "texs/inria", main: "inria-poster.tex", compiler: "xelatex" }
].filter((sample) => !only.length || only.includes(sample.name));

// latest is TeX Live 2026 full (2.8 GB compressed); latest-medium is
// 0.9 GB and lacks much of what these samples load, which is the question.
const IMAGES = flag("--medium") ? ["latest", "latest-medium"] : ["latest"];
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

async function deleteRef(branch) {
  await api("DELETE", `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, null, { allow: [404, 422] });
}

// -- one build ------------------------------------------------------------

async function findRun(build, since) {
  for (let tries = 0; tries < 60; tries++) {
    const { json } = await api("GET",
      `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=50&created=${encodeURIComponent(`>=${since}`)}`);
    const hit = json.workflow_runs.find((r) => r.display_title === `rrd compile ${build}`);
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
  const branch = `opencode-ci-${sample.name}-${run}-${image.replace(/^latest-?/, "") || "full"}-${round}`;
  const files = sampleFiles(sample);
  made.add(branch);
  const bytes = await makeBranch(branch, files);
  const build = `${branch}-${Date.now().toString(36)}`;
  const since = new Date(Date.now() - 60_000).toISOString();
  const started = Date.now();
  const body = { ref: defaultBranch, inputs: { branch, main: sample.main, compiler: sample.compiler, image, build, source: SOURCE, ...(flag("--debug") ? { debug: "1" } : {}) } };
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
      const jobs = [];
      for (const image of IMAGES) {
        for (const sample of SAMPLES) {
          if (image !== "latest" && !["starter", "etsii"].includes(sample.name)) continue;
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
  console.log("sample   image          round  result        files  queue s  checkout s  get TL s  compile s  job s  to PDF s  PDF KB  latexmk  cache");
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
      String(Math.round(r.pdfBytes / 1024)).padStart(7), String(r.record?.latexmk ?? "-").padStart(8), String(r.record?.cache ?? "-").padStart(6)
    ].join(" "));
  }
  const versions = results.find((r) => r.record)?.record;
  if (versions) console.log(`\n${versions.texlive}\n${versions.engine}\n${versions.image}`);
  const out = option("--out", null);
  if (out) writeFileSync(out, JSON.stringify(results, null, 2));
  if (results.some((r) => r.error || !r.record?.pdf)) process.exitCode = 1;
}

await main();
