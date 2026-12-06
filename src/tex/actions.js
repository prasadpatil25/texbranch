// The GitHub engine: a compile run on GitHub's own runner, with a native
// 64-bit TeX Live 2026, by the workflow tools/actions/tex-compile.yml.
//
// The page cannot run code on GitHub; a repository can. The workflow lives
// in the repository that holds the projects (.github/workflows/), and a
// compile is a workflow_dispatch naming the branch, the main document and
// the compiler. The runner checks out the branch's project/ alone, compiles
// with latexmk, and force-pushes a parentless commit of the PDF, the log,
// the synctex and a build.json to `<branch>-pdf`. Nothing here, and nothing
// the workflow does, writes the project branch: it has two writers already
// (AGENTS.md, "two lanes, one branch"). So the runner compiles what the
// branch holds, and the page puts the edits there first (its project lane).
//
// Measured in the spike (tools/actions-spike.mjs, a private sandbox, five
// texs/ samples): a runner starts 2-9 s after the dispatch; TeX Live comes
// from the repository's Actions cache in 35-80 s (pulling the 2.8 GB image
// instead is 79-110 s every run); ETSII's whole compile is 18-37 s against
// 4-6 minutes a pass on the machine. Dispatch to PDF is about a minute and
// a half, so this is the engine for a heavy document or one that needs what
// neither the machine nor the tab has (LuaLaTeX, biber, shell escape), not
// for every keystroke.
//
// How a build is followed: the dispatch is asked for the run's id
// (`return_run_details`); a GitHub that does not answer with one is
// searched by the run's name, which carries the build's id. The run's
// compile job is polled, one request every few seconds, until its Publish
// step has succeeded; then the ref is read once and its build.json must
// name this build. Not the run: after a build on the whole of TeX Live, a
// second job rebuilds the repository's own copy of it, and the PDF is out
// before that starts. The ref is watched beside the job, a conditional
// listing a poll (free while it has not moved): GitHub's Actions API
// reported two builds' steps about a minute after the PDF was on the ref.
// The job is still polled, or a failed one would be seen only at the
// timeout. A job that ends without a PDF is a failure of the build, not of
// the document: latexmk runs with -f, so LaTeX's own errors still end in a
// successful job with a log.
//
// Two things a build carries, both the workflow's (tools/actions/
// tex-compile.yml): the repository's own TeX Live, the files its builds
// opened, restored in seconds where the whole tree takes 35-80 s; and what
// the last compile of the document wrote beside its sources (state/ on
// `<branch>-pdf`), so latexmk reruns only what changed. A clean build
// (`clean`, the page's Clean) carries neither.

import { GitHubHost } from "../host/github.js";
import { toBase64 } from "../host/adapter.js";
import { sameProjectFiles } from "./project.js";

export const WORKFLOW_FILE = "tex-compile.yml";
export const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
/**
 * The workflow's name until 2026-12: a repository that has it is offered
 * the move, one commit that adds WORKFLOW_PATH and deletes this, and one
 * that declines builds with it as it is.
 */
export const LEGACY_WORKFLOW_FILE = "rrd-compile.yml";
export const LEGACY_WORKFLOW_PATH = `.github/workflows/${LEGACY_WORKFLOW_FILE}`;
/** The compilers the workflow runs (its latexmk -pdf, -pdfxe, -pdflua). */
export const BUILD_COMPILERS = ["pdflatex", "xelatex", "lualatex"];
/**
 * The texlive/texlive image, and where the runner gets it from. Pinned by
 * digest: `latest` is rebuilt every week and becomes TeX Live 2027 when
 * that is released (about April 2027), and the machine and the tab are
 * TeX Live 2026; a repository whose cached tree was evicted (7 days
 * unused) would have copied the new release in. This is `latest` of
 * 2026-11-22, TeX Live 2026. The tag stays for the reader; the digest
 * decides. A new pin is a new cache key: each repository's first build
 * after it copies the tree again (about four minutes).
 */
export const IMAGE = "latest@sha256:b20c42c2a5b1be892c26e6d3b896e9aa20350528ddd0d4444d23e5925ea1545d";
export const SOURCE = "cache";

/** The ref a branch's builds land on. */
export function pdfRef(branch) { return `${branch}-pdf`; }

/**
 * How many times latexmk ran TeX on the compiled document, from its output
 * (the build's latexmk.txt): null when it does not say. The file holds the
 * label documents' runs first (the workflow's `xref`), so only the part
 * after latexmk's last banner counts. latexmk prints "Run number N of rule
 * 'pdflatex'" for each run of a rule, and "All targets ... are up-to-date"
 * when it runs none; bibtex, biber and makeindex are rules of their own.
 */
export function latexmkRuns(text) {
  if (typeof text !== "string" || !text) return null;
  const banners = [...text.matchAll(/^Latexmk: This is Latexmk\b.*$/gm)];
  const last = banners.length ? text.slice(banners[banners.length - 1].index) : text;
  const runs = last.match(/^Run number \d+ of rule '\*?(?:pdf|xe|lua)?latex'/gm);
  if (runs) return runs.length;
  return /\bup-to-date\b/.test(last) ? 0 : null;
}

/**
 * Why a build of `branch` may not write `<branch>-pdf`, or null when it may:
 * the workflow force-pushes it, so a ref of that name that is not a build's
 * -- a project named "x-pdf" beside a project "x", made before the suffix
 * was kept for builds -- would be replaced. A build's head always says
 * "build: " (tools/actions/tex-compile.yml); a head with no message to read
 * is not refused.
 */
export async function pdfRefProblem(host, branch) {
  const head = await host.resolveRef(pdfRef(branch));
  if (!head || typeof head.message !== "string" || /^build: /.test(head.message)) return null;
  return `${pdfRef(branch)} is a branch of its own, not ${branch}'s builds: a GitHub build would replace it. ` +
    "Rename one of the two projects, or compile this one with another engine";
}

/** Whether the host runs workflows this way: GitHub, and GitHub Enterprise. */
export function supportsActions(host) { return host instanceof GitHubHost; }

/** A build's id: the run's name carries it, and build.json echoes it back. */
export function buildId(now = Date.now(), random = Math.random) {
  return `${now.toString(36)}-${Math.floor(random() * 36 ** 4).toString(36).padStart(4, "0")}`;
}

/**
 * Why a build did not give a PDF, when that is not the document's doing.
 * `kind`: "setup" (no workflow, or the sign-in may not run or write one),
 * "failed" (the run failed or ended without this build), "superseded"
 * (a newer build of the branch cancelled it), "timeout", "cancelled".
 */
export class BuildError extends Error {
  constructor(message, { kind, url = null, outdated = false } = {}) {
    super(message);
    this.kind = kind;
    this.url = url;
    // The repository's workflow is older than the page (dispatch()).
    this.outdated = outdated;
    this.buildFailed = kind === "failed" || kind === "timeout";
    this.cancelled = kind === "cancelled";
  }
}

const same = (a, b) => String(a).replace(/\r\n/g, "\n") === String(b).replace(/\r\n/g, "\n");

/**
 * Whether a failed request while following a build is GitHub's passing
 * trouble rather than an answer: a 5xx, or no response at all (the host
 * already asked a GET again three times). A build is followed on, through
 * up to MAX_FAILED_POLLS such polls in a row; a 504 takes GitHub about ten
 * seconds to give, so that is minutes of trouble, not one bad answer.
 */
function passing(err) {
  return !!err && !(err instanceof BuildError) && (err.network === true || (typeof err.status === "number" && err.status >= 500));
}
const MAX_FAILED_POLLS = 15;

function decodeBase64(text) {
  const binary = atob(String(text).replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class ActionsBuilder {
  /**
   * @param {GitHubHost} host
   * @param {Object} options
   * @param {string} options.workflow the workflow file's text, as the app carries it
   * @param {string} [options.workflowUrl] where a user can get it, for the setup message
   */
  // pollMs: measured on github.com, a build of a CV (25 s from the dispatch
  // to the outputs read) spent 4-6 s between its job ending and the page
  // noticing at 4 s a poll. 2 s is 30 polls a minute while a build runs,
  // each the job's request and the -pdf listing, whose 304s the rate limit
  // does not count; the governor (150 a minute) paces writes, not these.
  constructor(host, { workflow, workflowUrl = null, pollMs = 2000, timeoutMs = 25 * 60_000,
                      sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = {}) {
    this.host = host;
    this.workflow = workflow;
    this.workflowUrl = workflowUrl;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
    this.now = now;
    this._defaultBranch = null;
    // The workflow builds dispatch: the old name when a repository kept it
    // (keepLegacy()).
    this.file = WORKFLOW_FILE;
  }

  /** Build with the repository's old rrd-compile.yml, the move declined. */
  keepLegacy() { this.file = LEGACY_WORKFLOW_FILE; }

  path(suffix) { return this.host.base(suffix); }

  async defaultBranch() {
    if (!this._defaultBranch) this._defaultBranch = (await this.host.request("GET", this.path(""))).default_branch;
    return this._defaultBranch;
  }

  /**
   * The workflow on the repository's default branch: there, current (the
   * app's text), or neither. workflow_dispatch runs the default branch's copy.
   * `legacy`: the old rrd-compile.yml is there too (its blob sha), asked
   * for only when the workflow is not current -- one request, once.
   */
  async status() {
    const branch = await this.defaultBranch();
    const read = async (path) => {
      try {
        return await this.host.request("GET", this.path(`/contents/${path}?ref=${encodeURIComponent(branch)}`));
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    };
    const file = await read(WORKFLOW_PATH);
    const text = file ? new TextDecoder().decode(decodeBase64(file.content || "")) : null;
    const current = file !== null && same(text, this.workflow);
    const legacy = current ? null : await read(LEGACY_WORKFLOW_PATH);
    return { installed: file !== null, current, defaultBranch: branch, sha: file ? file.sha : null,
             legacy: legacy ? { sha: legacy.sha } : null };
  }

  /**
   * Write the app's workflow to the default branch, as a new file or over an
   * older copy. GitHub refuses it to a sign-in without the right to write
   * workflows -- a classic token's `workflow` scope, a fine-grained token's
   * Workflows permission -- with a 403 or a 404.
   */
  async install(status = null) {
    const current = status || await this.status();
    try {
      if (current.legacy) await this._move(current);
      else {
        await this.host.request("PUT", this.path(`/contents/${WORKFLOW_PATH}`), {
          body: {
            message: current.installed ? "rrd: update the GitHub build workflow" : "rrd: add the GitHub build workflow",
            content: toBase64(new TextEncoder().encode(this.workflow)),
            branch: current.defaultBranch,
            ...(current.sha ? { sha: current.sha } : {})
          }
        });
      }
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        throw new BuildError(
          `GitHub would not let this sign-in write ${WORKFLOW_PATH}: that needs a classic token with the ` +
          "workflow scope, or a fine-grained token with Workflows: write. Sign in with one, or add the file " +
          `to ${this.host.owner}/${this.host.repo}'s ${current.defaultBranch} branch yourself` +
          (this.workflowUrl ? ` (it is at ${this.workflowUrl})` : ""), { kind: "setup" });
      }
      throw err;
    }
    this.file = WORKFLOW_FILE;
    return { installed: true, current: true, defaultBranch: current.defaultBranch, legacy: null };
  }

  /**
   * The old rrd-compile.yml moved to WORKFLOW_PATH (the app's text) in one
   * commit on the default branch, where the contents API would make two
   * and leave a commit with both workflows, or neither. On the branch's
   * own tree (base_tree): this commit adds one file and removes one, and
   * nothing else on the default branch is the app's to rewrite. Five
   * requests, once per repository; a ref that moved meanwhile is read again.
   */
  async _move(current) {
    const branch = current.defaultBranch;
    for (let attempt = 1; ; attempt++) {
      const head = await this.host.resolveRef(branch);
      const tree = await this.host.request("POST", this.path("/git/trees"), {
        body: {
          base_tree: head.tree,
          tree: [
            { path: WORKFLOW_PATH, mode: "100644", type: "blob", content: this.workflow },
            { path: LEGACY_WORKFLOW_PATH, mode: "100644", type: "blob", sha: null }
          ]
        }
      });
      const made = await this.host.request("POST", this.path("/git/commits"), {
        body: { message: `rrd: move the GitHub build workflow to ${WORKFLOW_FILE}`, tree: tree.sha, parents: [head.commit] }
      });
      try {
        await this.host.request("PATCH", this.path(`/git/refs/heads/${GitHubHost.refPath(branch)}`), { body: { sha: made.sha } });
        return;
      } catch (err) {
        // Not a fast-forward: someone committed to the branch meanwhile.
        if (err.status !== 422 || attempt >= 3) throw err;
      }
    }
  }

  /** Start a build. Returns its id and, when GitHub says, its run. */
  /**
   * `xref`: the documents whose labels `main` reads (src/tex/xref.js
   * plan()), compiled first on the runner. Sent only when there are some:
   * a workflow older than the input refuses a dispatch that names it.
   * `halt`: stop at the first error (latexmk -halt-on-error, without -f),
   * sent only when asked, for the same reason.
   */
  async dispatch({ branch, main, compiler, clean = false, xref = [], halt = false, build = buildId(this.now()) }) {
    if (!BUILD_COMPILERS.includes(compiler)) {
      throw new BuildError(`GitHub builds run ${BUILD_COMPILERS.join(", ")}, not ${compiler}`, { kind: "setup" });
    }
    const ref = await this.defaultBranch();
    const body = { ref, inputs: { branch, main, compiler, image: IMAGE, build, source: SOURCE, clean: clean ? "1" : "" } };
    if (xref.length) body.inputs.xref = JSON.stringify(xref);
    if (halt) body.inputs.halt = "1";
    const path = this.path(`/actions/workflows/${this.file}/dispatches`);
    const since = this.now() - 60_000;
    let answer;
    try {
      try {
        answer = await this.host.request("POST", path, { body: { ...body, return_run_details: true } });
      } catch (err) {
        // A GitHub that does not know the field refuses it; the run is then
        // found by its name.
        if (err.status !== 422 || !/return_run_details/i.test(err.message)) throw err;
        answer = await this.host.request("POST", path, { body });
      }
    } catch (err) {
      if (err.status === 404 || err.status === 403) {
        throw new BuildError(`GitHub would not start ${this.file} on ${this.host.owner}/${this.host.repo} ` +
          `(${err.status}): the workflow is missing, Actions are off for the repository, or this sign-in ` +
          "may not run workflows", { kind: "setup" });
      }
      // An input the repository's workflow does not declare: a copy older
      // than this page (one without `xref`, say), kept when the page asked
      // to update it and was told no. GitHub's words name only the input.
      if (err.status === 422 && /unexpected inputs/i.test(err.message || "")) {
        const names = (err.message.match(/\[(.*)\]/) || [, ""])[1].replace(/"/g, "");
        const why = [/\bxref\b/.test(names) && "cross-document references", /\bhalt\b/.test(names) && "stop on first error"].filter(Boolean);
        throw new BuildError(`${WORKFLOW_PATH} in ${this.host.owner}/${this.host.repo} is older than this page and ` +
          `does not take ${names ? `the ${names} input this build needs` : "every input this build sends"}` +
          (why.length ? ` (${why.join(", ")})` : xref.length && !names ? " (cross-document references)" : "") +
          ": compile again and let the page update the workflow", { kind: "setup", outdated: true });
      }
      if (err.status === 422) {
        throw new BuildError(`GitHub does not take ${WORKFLOW_PATH} as a workflow it can start: ${err.message}`,
          { kind: "setup" });
      }
      throw err;
    }
    const runId = answer && (answer.workflow_run_id || answer.id) || null;
    return { build, runId, url: (answer && answer.html_url) || null, since };
  }

  /** The run named for `build`, or null when GitHub has not listed it yet. */
  async findRun(build, since) {
    const created = encodeURIComponent(`>=${new Date(since).toISOString()}`);
    const list = await this.host.request("GET",
      this.path(`/actions/workflows/${this.file}/runs?event=workflow_dispatch&per_page=30&created=${created}`));
    // "tex compile", or "rrd compile" from a repository that kept the old
    // rrd-compile.yml (keepLegacy()).
    const titles = [`tex compile ${build}`, `rrd compile ${build}`];
    const run = (list.workflow_runs || []).find((r) => titles.includes(r.display_title) || titles.includes(r.name));
    return run ? run.id : null;
  }

  async cancel(runId) {
    if (!runId) return;
    try { await this.host.request("POST", this.path(`/actions/runs/${runId}/cancel`)); } catch { /* best effort */ }
  }

  /**
   * Follow a dispatched build until its outputs are on `<branch>-pdf`.
   * `onStep({ type: "queued" | "running" | "fetching", url })`; `cancelled()`
   * is asked between polls, and a Stop cancels the run too, so it stops
   * spending the repository's minutes.
   */
  async wait({ branch, build, runId = null, since, cancelled = () => false, onStep = () => {} }) {
    const deadline = this.now() + this.timeoutMs;
    let id = runId;
    let url = null;
    let said = null;
    const step = (type) => { if (type !== said) { said = type; onStep({ type, url }); } };
    // `<branch>-pdf`'s head when the watch first asked (undefined until
    // then; null for no such branch), and each head it has read since.
    let pdfHead;
    let failures = 0;
    step("queued");
    for (;;) {
      if (cancelled()) {
        await this.cancel(id);
        throw new BuildError("the GitHub build was stopped", { kind: "cancelled", url });
      }
      if (this.now() > deadline) {
        await this.cancel(id);
        throw new BuildError(`the GitHub build gave no PDF in ${Math.round(this.timeoutMs / 60000)} minutes`,
          { kind: "timeout", url });
      }
      try {
        // The branch the Publish step writes, asked first: GitHub's Actions
        // API can report a job's steps a minute after they ran (measured on
        // github.com: a runner done at 00:29:28, its job marked complete at
        // 00:30:03, the PDF on the page at 00:30:28; another 55 s late; one
        // 7 s), while the branch moves with the push. A head that has not
        // moved is a 304, which the rate limit does not count. Only a head
        // the watch has not seen is read, by its commit id, so a lagging
        // read of the branch's name cannot answer the build before.
        if (this.host.headsWithPrefix) {
          const { heads } = await this.host.headsWithPrefix(pdfRef(branch));
          const at = heads.get(pdfRef(branch)) || null;
          if (pdfHead === undefined) pdfHead = at;
          else if (at && at !== pdfHead) {
            const out = await this._outputsAt(at, build, url, () => step("fetching"));
            if (out) return out;
            pdfHead = at;
          }
        }
        if (!id) id = await this.findRun(build, since);
        if (id) {
          // A run GitHub has just named can still answer 404 for its jobs:
          // its reads lag its writes (measured: the dispatch's run id, asked
          // at once). That is no job yet, as an empty list is; the timeout
          // bounds it.
          let answer;
          try {
            answer = await this.host.request("GET", this.path(`/actions/runs/${id}/jobs`));
          } catch (err) {
            if (err.status !== 404) throw err;
            answer = { jobs: [] };
          }
          // No job yet: the run is still waiting for a runner.
          const job = (answer.jobs || []).find((j) => j.name === "compile");
          if (job) {
            url = job.html_url || url;
            // The outputs are on <branch>-pdf once the job's Publish step has
            // succeeded: the steps after it (the trace's upload, the checkout's
            // clean-up) and GitHub closing the job took 1-2 s more, measured.
            const publish = (job.steps || []).find((s) => /^Publish to /.test(s.name || ""));
            if (job.status !== "completed" && publish && publish.status === "completed" && publish.conclusion === "success") {
              step("fetching");
              return await this.outputs(branch, build, url);
            }
            if (job.status === "completed") {
              if (job.conclusion === "cancelled") {
                throw new BuildError("a newer build of this project cancelled this one on GitHub", { kind: "superseded", url });
              }
              if (job.conclusion !== "success") {
                throw new BuildError(`the GitHub build ${job.conclusion || "failed"} before it made a PDF`, { kind: "failed", url });
              }
              step("fetching");
              return await this.outputs(branch, build, url);
            }
            step(job.status === "in_progress" ? "running" : "queued");
          }
        }
        failures = 0;
      } catch (err) {
        // A 502 or 504 from GitHub (seen on the jobs of these very runs) or
        // no answer at all says nothing about the build, which goes on: ask
        // again at the next poll. It failed the whole compile before.
        if (!passing(err) || ++failures >= MAX_FAILED_POLLS) throw err;
      }
      await this.sleep(this.pollMs);
    }
  }

  /**
   * The build's files from `<branch>-pdf`. A ref read right after the run
   * can still answer the previous build (GitHub's reads lag its writes,
   * AGENTS.md), so a build.json naming another build is read again, a few
   * times, before it counts as missing.
   *
   * Three round trips: the branch's top folder in one listing (the contents
   * API, the ref in the query, so a branch name's slashes need nothing), the
   * build record, then the four files together. It was eight in a row -- the
   * ref, its commit, the tree, the record and each file -- 4.2 s of a 25 s
   * build, measured on github.com.
   */
  async outputs(branch, build, url = null) {
    for (let attempt = 1; ; attempt++) {
      let out = null;
      try {
        out = await this._outputsAt(pdfRef(branch), build, url);
      } catch (err) {
        if (!passing(err) || attempt >= 5) throw err;
      }
      if (out) return out;
      if (attempt >= 5) {
        throw new BuildError(`the GitHub build finished but ${pdfRef(branch)} does not hold it`, { kind: "failed", url });
      }
      await this.sleep(this.pollMs);
    }
  }

  /**
   * The build's files at `ref` (a branch's name, or a commit id), read
   * once; null when the build.json there names another build. `matched` is
   * called when it names this one, before the files are read.
   */
  async _outputsAt(ref, build, url = null, matched = () => {}) {
    const entries = await this._topFolder(ref);
    const recordId = entries && entries.get("build.json");
    if (!recordId) return null;
    const record = JSON.parse(new TextDecoder().decode(await this.host.readObject(recordId)));
    if (record.build !== build) return null;
    matched();
    const job = String(record.main || "").split("/").pop().replace(/\.tex$/, "");
    const read = (name) => entries.has(name) ? this.host.readObject(entries.get(name)) : Promise.resolve(null);
    const [pdf, synctex, log, latexmk] = await Promise.all([
      read(`${job}.pdf`), read(`${job}.synctex.gz`), read(`${job}.log`), read("latexmk.txt")
    ]);
    const text = (bytes) => (bytes ? new TextDecoder().decode(bytes) : "");
    return { record, url, pdf, synctex, log: text(log), latexmk: text(latexmk) };
  }

  /**
   * The last build of `branch`, read back as wait() returns a build, when it
   * still answers this compile; null when it does not, and for a compile
   * from scratch (`clean`), which is asked for to compile again. It answers
   * when it compiled the same main document with the same compiler on the
   * image this page pins, compiled first the same documents for their
   * labels (`xref`), made a PDF, and compiled the project's files as the
   * branch holds them now (sameProjectFiles(): the same commit, or the
   * same project folder after a machine sync). Compile with nothing changed
   * dispatched a whole build all the same: about 30 s on github.com for the
   * PDF already on `<branch>-pdf`. Asking costs two round trips when the
   * build is of the head, five when the head moved.
   *
   * A build that ended with errors (latexmk not 0) answers too, when its
   * record says it compiled with the same stop-on-first-error (`halt`),
   * which decides whether errors leave a PDF: the same files compile to the
   * same errors, and latexmk, handed that build's state, does nothing
   * (measured: 1.1 s on the runner, 76 s from the dispatch to the same
   * PDF, for a document whose every build ends in an error). A record from
   * a workflow that kept no `halt` is built again.
   */
  async lastBuildIfCurrent({ branch, main, compiler, xref = [], clean = false, halt = false }) {
    if (clean) return null;
    const [entries, head] = await Promise.all([this._topFolder(pdfRef(branch)), this.host.resolveRef(branch)]);
    const recordId = entries && entries.get("build.json");
    if (!recordId || !head) return null;
    let record;
    try { record = JSON.parse(new TextDecoder().decode(await this.host.readObject(recordId))); } catch { return null; }
    const digest = IMAGE.slice(IMAGE.indexOf("sha256:"));
    const jobs = (list) => list.map((x) => x.job).sort().join("\n");
    const answered = record.latexmk === 0 || (typeof record.halt === "boolean" && record.halt === !!halt);
    if (record.branch !== branch || record.main !== main || record.compiler !== compiler ||
        !answered || !record.pdf || !String(record.image || "").includes(digest) ||
        jobs(record.xref || []) !== jobs(xref)) return null;
    if (!(await sameProjectFiles(this.host, record.commit, head))) return null;
    const job = String(record.main).split("/").pop().replace(/\.tex$/, "");
    const read = (name) => entries.has(name) ? this.host.readObject(entries.get(name)) : Promise.resolve(null);
    const [pdf, synctex, log, latexmk] = await Promise.all([
      read(`${job}.pdf`), read(`${job}.synctex.gz`), read(`${job}.log`), read("latexmk.txt")
    ]);
    if (!pdf) return null;
    const text = (bytes) => (bytes ? new TextDecoder().decode(bytes) : "");
    return { record, url: null, pdf, synctex, log: text(log), latexmk: text(latexmk), reused: true };
  }

  /** A branch's top-level files, name to blob id, or null when there is no such branch. */
  async _topFolder(ref) {
    let listing;
    try {
      listing = await this.host.request("GET", this.path(`/contents?ref=${encodeURIComponent(ref)}`));
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
    return new Map((Array.isArray(listing) ? listing : []).filter((e) => e.type === "file").map((e) => [e.name, e.sha]));
  }

  /**
   * Dispatch and follow, in one call. `fresh`: the workflow was written a
   * moment ago, and GitHub refuses a dispatch of a workflow it has not
   * registered yet, so a setup refusal is asked again a few times first.
   */
  async build({ branch, main, compiler, cancelled = () => false, onStep, fresh = false, clean = false, xref = [], halt = false }) {
    let started;
    for (let attempt = 1; ; attempt++) {
      try {
        started = await this.dispatch({ branch, main, compiler, clean, xref, halt });
        break;
      } catch (err) {
        if (!fresh || err.kind !== "setup" || !BUILD_COMPILERS.includes(compiler) || attempt >= 6 || cancelled()) throw err;
        await this.sleep(3000);
      }
    }
    return this.wait({ branch, build: started.build, runId: started.runId, since: started.since, cancelled, onStep });
  }
}
