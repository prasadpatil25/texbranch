// Projects: what the projects page (app/projects.html) makes of a repository.
//
// One project is one branch. The branch holds the whole thing -- the paper's
// files under project/ and the machine's disk (manifest.json and objects/)
// that compiles it -- so a project carries its own TeX installation, and
// opening one boots that branch's machine. A branch is not only projects,
// though: the repository's default branch is the repository's own, and each
// project grows helper refs beside it, `<branch>-lease` (who holds the
// machine, src/core/lease.js), `<branch>-site` (the publish lane,
// src/core/publish.js), `<branch>-pdf` (the last build GitHub's runner
// made, src/tex/actions.js) and `<branch>-review` (comments and
// suggestions, src/tex/review.js). Those are left out of the list, and a
// project's delete takes them with it -- but a branch is a helper by what
// its head says, not by its name alone: a project named "x-review", made
// before that suffix was kept for helpers, beside a project "x", was hidden
// from the list, taken as x's comments, and deleted with x.
//
// Nothing here writes a project lane or a machine lane. Copying a project
// points a new branch at the same commit, which carries both lanes whole: the
// manifest names the image it was built on, never its branch, so the copy's
// machine is the original's at that commit. Deleting removes refs only.
//
// A title here is the branch name with its dashes read as spaces: a branch
// can hold no metadata file of its own, because GitHub replaces a commit's
// tree with the files the commit lists and neither lane would carry a third
// writer's file (AGENTS.md, "two lanes, one branch"). A title the user chose
// is kept on a branch of its own, with tags and bins (src/tex/meta.js), and
// laid over these rows by withMeta().

import { TTL_MS } from "../core/lease.js";
import { PROJECT_PREFIX, isBuildOutput, isTreePath, MACHINE_MESSAGE } from "./project.js";
import { META_REF } from "./meta.js";

const HELPER = /^(.+)-(lease|site|pdf|review)$/;
/** The lease's own commit messages (Lease._write). */
const LEASE_MESSAGE = /^(held|released) by /;
/** The publish lane's default message (src/core/publish.js). */
const SITE_MESSAGE = /^publish \d+ files/;
/** The build workflow's commit message (tools/actions/tex-compile.yml). */
const PDF_MESSAGE = /^build: /;
// ...and of the review record's (src/tex/review.js): comments and suggestions.
const REVIEW_MESSAGE = /^review: /;
const LANE_MESSAGE = { lease: LEASE_MESSAGE, site: SITE_MESSAGE, pdf: PDF_MESSAGE, review: REVIEW_MESSAGE };
/** A project's own heads: its project lane's (src/tex/project.js) or its machine's. */
const PROJECT_MESSAGE = /^project: /;

/**
 * The projects in a branch listing, most recently changed first.
 *
 * @param {{defaultBranch: string|null, branches: Array<{name: string, commit: string,
 *   when: string|null, message: string, author: string}>}} listing
 * @param {Object} [options]
 * @param {number} [options.now]
 * @param {number} [options.ttlMs] a lease renewed longer ago than this is lapsed
 */
export function projectsOf(listing, { now = Date.now(), ttlMs = TTL_MS } = {}) {
  const branches = listing.branches || [];
  const byName = new Map(branches.map((b) => [b.name, b]));
  const rows = [];
  for (const b of branches) {
    if (b.name === listing.defaultBranch || b.name === META_REF) continue;
    if (isHelper(b, byName)) continue;
    // Only a helper is this project's: a project of the longer name is its own.
    const helper = (kind) => {
      const h = byName.get(`${b.name}-${kind}`);
      return h && isHelper(h, byName) ? h : null;
    };
    const lease = helper("lease");
    const site = helper("site");
    const pdf = helper("pdf");
    const review = helper("review");
    const when = b.when ? Date.parse(b.when) : NaN;
    rows.push({
      branch: b.name,
      title: titleOf(b.name),
      commit: b.commit,
      when: Number.isFinite(when) ? when : null,
      message: b.message || "",
      author: b.author || "",
      open: leaseOpen(lease, now, ttlMs),
      lease: lease ? lease.name : null,
      site: site ? site.name : null,
      pdf: pdf ? pdf.name : null,
      review: review ? review.name : null
    });
  }
  rows.sort((a, b) => (b.when ?? -Infinity) - (a.when ?? -Infinity) || a.branch.localeCompare(b.branch));
  return rows;
}

/**
 * A `-lease`, `-site`, `-pdf` or `-review` ref is a helper when its head is
 * in its own lane's words, whether or not its project is still there (one
 * deleted some other way). One whose head is in a project's words -- its
 * project lane's or its machine's -- is a project, whatever its name ends
 * in. Any other head (a web edit, a site published under a message of its
 * own, a listing without messages) is a helper when the branch it names
 * exists, as every such ref was before.
 */
function isHelper(b, byName) {
  const m = HELPER.exec(b.name);
  if (!m) return false;
  const message = b.message || "";
  if (LANE_MESSAGE[m[2]].test(message)) return true;
  if (PROJECT_MESSAGE.test(message) || MACHINE_MESSAGE.test(message)) return false;
  return byName.has(m[1]);
}

/**
 * Whether a tab holds the project's machine now: the lease's last commit says
 * "held by" and is younger than a lease lives. A lease commit's time is its
 * renewal's (tabs renew every 4 minutes), so this reads the listing alone and
 * never the lease file. Without a time, it cannot say, and says not.
 */
export function leaseOpen(lease, now = Date.now(), ttlMs = TTL_MS) {
  if (!lease || !/^held by /.test(lease.message || "") || !lease.when) return false;
  const when = Date.parse(lease.when);
  return Number.isFinite(when) && now - when < ttlMs;
}

/** A branch name as a title: dashes and underscores read as spaces. */
export function titleOf(branch) {
  return String(branch).replace(/[-_]+/g, " ").trim() || String(branch);
}

/**
 * A title as a branch name: what git refuses (spaces, ~^:?*[\, "..", "@{", a
 * leading dash or dot, a trailing dot or ".lock") becomes a dash, and what
 * the hosts' URLs would need encoding -- anything outside ASCII letters,
 * digits, dot, dash and underscore -- too. Case is kept, so the title reads
 * back as it was typed, near enough.
 */
export function slugify(title) {
  return String(title)
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .replace(/\.lock$/i, "-lock")
    .slice(0, 80)
    .replace(/[-.]+$/, "");
}

/**
 * Why `name` cannot be a new project's branch, or null when it can. `taken`
 * is every branch name in the repository, helpers included.
 */
export function branchProblem(name, taken) {
  if (!name) return "Give the project a name with at least one letter or digit.";
  if (HELPER.test(name)) return `A name ending in -lease, -site, -pdf or -review is kept for a project's own helper branches.`;
  if (name === META_REF) return `${META_REF} is where the projects page keeps titles and tags.`;
  const set = taken instanceof Set ? taken : new Set(taken);
  if (set.has(name)) return `There is already a branch named ${name}.`;
  for (const t of set) {
    // git cannot hold both a/b and a/b/c; slugify never makes a slash, but
    // an existing branch may have one.
    if (t.startsWith(`${name}/`)) return `${name} is a folder of branches (${t}).`;
  }
  return null;
}

/** A name for a copy of `branch` that is not taken: "x-copy", then "x-copy-2"... */
export function copyName(branch, taken) {
  const set = taken instanceof Set ? taken : new Set(taken);
  const base = `${branch}-copy`;
  if (!branchProblem(base, set)) return base;
  for (let n = 2; ; n++) if (!branchProblem(`${base}-${n}`, set)) return `${base}-${n}`;
}

/** "just now", "5 minutes ago", "3 months ago": Overleaf's column, in its words. */
export function relativeTime(when, now = Date.now()) {
  if (when == null) return "";
  const s = Math.max(0, Math.round((now - when) / 1000));
  if (s < 45) return "just now";
  const units = [["minute", 60], ["hour", 3600], ["day", 86400], ["month", 2592000], ["year", 31536000]];
  let pick = units[0];
  for (const u of units) if (s >= u[1] * 0.9) pick = u;
  const n = Math.max(1, Math.round(s / pick[1]));
  return n === 1 ? `${pick[0] === "hour" ? "an" : "a"} ${pick[0]} ago` : `${n} ${pick[0]}s ago`;
}

/**
 * The refs a project's delete removes: the branch, then its helpers. The
 * branch goes first, so a delete stopped half way leaves helpers, which
 * the list hides by their own messages, not a project with no lease.
 */
export function refsOf(project) {
  return [project.branch, project.lease, project.site, project.pdf, project.review].filter(Boolean);
}

/**
 * Copy a project: a new branch at the original's head. One read and one
 * write; no object moves.
 */
export async function copyProject(host, from, to) {
  const ref = await host.resolveRef(from);
  if (!ref) throw new Error(`${from} is not on the host any more`);
  await host.createBranch(to, ref.commit);
  return { branch: to, commit: ref.commit };
}

/**
 * Delete a project's refs. One already gone is not a failure: a delete
 * retried after a half-finished one finds the branch gone and the helpers
 * still there. Refuses a project a tab holds, since that tab would recreate
 * the branch on its next sync.
 */
export async function deleteProject(host, project) {
  if (project.open) throw new Error(`${project.title} is open in a tab. Close it there first, or wait for its lease to lapse.`);
  const deleted = [];
  for (const ref of refsOf(project)) {
    try {
      await host.deleteBranch(ref);
      deleted.push(ref);
    } catch (err) {
      if (err.status !== 404 && err.status !== 422) throw err;
    }
  }
  return deleted;
}

/**
 * The files a project's .zip holds, read from the branch: project/ less its
 * prefix, build outputs and paths no tree holds left out (none should be
 * there; a branch edited on the web might). Read eight at a time.
 * @returns {Promise<Array<{path: string, bytes: Uint8Array}>>}
 */
export async function projectFiles(host, branch, { concurrency = 8 } = {}) {
  const ref = await host.resolveRef(branch);
  if (!ref) throw new Error(`${branch} is not on the host any more`);
  const entries = (await host.readTree(ref.tree))
    .filter((e) => e.path.startsWith(PROJECT_PREFIX))
    .map((e) => ({ ...e, path: e.path.slice(PROJECT_PREFIX.length) }))
    .filter((e) => e.path && isTreePath(e.path) && !isBuildOutput(e.path));
  const out = new Array(entries.length);
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      const i = next++;
      out[i] = { path: entries[i].path, bytes: await host.readObject(entries[i].id) };
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
  return out;
}

// --- the first repository ------------------------------------------------------

/**
 * The repository a first sign-in is offered to make: one holds every project,
 * one branch each, and its name says what is in it.
 */
export const DEFAULT_REPO_NAME = "latex-projects";

/**
 * Which of the user's repositories already hold TeXBranch projects: those with
 * the projects record's branch (META_REF), written by the projects page the
 * first time a project is made there. A first sign-in on a new browser is
 * offered to open such a one, not to make a second.
 *
 * A listing does not show branches, so the most recently updated `limit`
 * repositories are asked about, and any the user owns under the default name;
 * one lookup each (`has`), in parallel. A lookup that fails counts as no.
 *
 * @param {Array<{fullName: string, when?: string|null}>} repos the listing, newest first
 * @param {Object} o
 * @param {(fullName: string) => Promise<boolean>} o.has whether that repository has META_REF
 * @param {string} [o.login] the signed-in account, whose own default-named repository is asked about first
 * @param {number} [o.limit]
 * @returns {Promise<string[]>} full names, newest first
 */
export async function findProjectRepositories(repos, { has, login = "", limit = 10, name = DEFAULT_REPO_NAME } = {}) {
  const own = `${login}/${name}`.toLowerCase();
  const named = repos.filter((r) => r.fullName.toLowerCase() === own);
  const asked = [...named, ...repos.slice(0, limit)].filter((r, i, all) => all.findIndex((x) => x.fullName === r.fullName) === i);
  const answers = await Promise.allSettled(asked.map((r) => has(r.fullName)));
  const found = new Set(asked.filter((_, i) => answers[i].status === "fulfilled" && answers[i].value === true).map((r) => r.fullName));
  return repos.filter((r) => found.has(r.fullName)).map((r) => r.fullName);
}

/**
 * A name for a first repository that the user does not have yet: the default,
 * else the default with -2, -3, ... (GitHub would refuse a name the account
 * already uses).
 */
export function suggestRepoName(repos, login, name = DEFAULT_REPO_NAME) {
  const taken = new Set(repos.filter((r) => r.fullName.toLowerCase().startsWith(`${String(login).toLowerCase()}/`))
    .map((r) => r.fullName.slice(r.fullName.indexOf("/") + 1).toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) if (!taken.has(`${name}-${n}`.toLowerCase())) return `${name}-${n}`;
}

// --- the token, between the projects page and the editor ---------------------

/** localhost, *.localhost, 127.0.0.0/8 and [::1]: this computer. */
export function isLoopback(hostname) {
  const name = String(hostname || "").toLowerCase();
  return name === "localhost" || name.endsWith(".localhost") || name === "[::1]" || /^127(\.\d{1,3}){3}$/.test(name);
}

/**
 * The projects page's development seam, `?api=<url>`: the API the page talks
 * to in place of the host's own, such as the in-memory host
 * tools/fake-git-host.mjs serves. The page sends the sign-in's token there,
 * stored or just made, so a link to the deployed site naming any other API
 * handed a visitor's token to whoever ran it. Taken only on a page served
 * from this computer and for an API on this computer; anywhere else the page
 * talks to the host's own API, as if the parameter were not there.
 * @param {string} search the page's location.search
 * @param {string} pageHostname the page's location.hostname
 * @returns {string|undefined} the API's address, or undefined for the host's own
 */
export function devEndpoint(search, pageHostname) {
  const asked = new URLSearchParams(search || "").get("api");
  if (!asked || !isLoopback(pageHostname)) return undefined;
  let url;
  try { url = new URL(asked); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password || !isLoopback(url.hostname)) return undefined;
  return asked;
}

/** Where the sign-in lives. The token never travels in a URL. */
export const AUTH_KEY = "rrd.auth";

/**
 * The sign-in, from whichever store holds it: this tab's session first (a
 * sign-in without "remember me"), then the browser's. Null when neither does
 * or what is there is not a sign-in.
 * @param {{session?: Storage, local?: Storage}} stores
 */
export function readAuth({ session, local } = {}) {
  for (const store of [session, local]) {
    try {
      const text = store && store.getItem(AUTH_KEY);
      if (!text) continue;
      const auth = JSON.parse(text);
      if (auth && typeof auth.token === "string" && auth.token && typeof auth.kind === "string") {
        const read = { kind: auth.kind, token: auth.token, repo: auth.repo || "", login: auth.login || "",
                       remember: store === local };
        // Signed in through the GitHub App (its repositories are its installations).
        if (auth.app === true) read.app = true;
        // A token that expires, and the refresh token that renews it (the GitHub
        // App's; an OAuth App's too, when it has opted into expiring tokens).
        if (typeof auth.refresh === "string" && auth.refresh) {
          Object.assign(read, { refresh: auth.refresh,
            expiresAt: Number(auth.expiresAt) || 0, refreshExpiresAt: Number(auth.refreshExpiresAt) || 0 });
        }
        return read;
      }
    } catch { /* unreadable: as if absent */ }
  }
  return null;
}

/** Keep the sign-in in one store and take it out of the other. */
export function writeAuth({ session, local } = {}, auth) {
  const record = JSON.stringify({ kind: auth.kind, token: auth.token, repo: auth.repo || "", login: auth.login || "",
    ...(auth.app ? { app: true } : {}),
    ...(auth.refresh ? { refresh: auth.refresh, expiresAt: auth.expiresAt || 0, refreshExpiresAt: auth.refreshExpiresAt || 0 } : {}) });
  const [keep, drop] = auth.remember ? [local, session] : [session, local];
  try { drop && drop.removeItem(AUTH_KEY); } catch { /* ignore */ }
  keep.setItem(AUTH_KEY, record);
}

export function clearAuth({ session, local } = {}) {
  for (const store of [session, local]) {
    try { store && store.removeItem(AUTH_KEY); } catch { /* ignore */ }
  }
}

/**
 * Where the projects page goes back to once a sign-in that ended is made
 * again: the editor sends `?signin=again&return=<its address>`. Only the
 * editor page beside this one is taken, as a path and query on this origin;
 * anything else -- another site, another page, a scheme of its own -- is
 * null, so a crafted link cannot send a fresh sign-in somewhere else.
 * @param {string|null} value the `return` parameter
 * @param {string} pageHref the projects page's own location.href
 * @returns {string|null} the editor's path and query, or null
 */
export function editorReturn(value, pageHref) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value, pageHref);
    const editor = new URL("./editor.html", pageHref);
    if (url.origin !== editor.origin || url.pathname !== editor.pathname) return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

/**
 * The editor's address (`editorReturn()`) and the repository it opens,
 * read back from that address: what a sign-in made again goes back to.
 */
export function returnTarget(path, pageHref) {
  const back = editorReturn(path, pageHref);
  if (!back) return null;
  const query = new URL(back, pageHref).searchParams;
  return { back, kind: query.get("host") || "", repo: query.get("repo") || "" };
}
