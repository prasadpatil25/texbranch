// Tests for the projects page's engine: src/tex/projects.js and the hosts'
// branch and repository listings.
//
// The page lists a repository's branches as projects, and a branch listing
// holds more than projects: the default branch, and each project's
// `-lease` and `-site` helper refs. Showing a helper as a project offers to
// open something that is not a machine; hiding a user's own branch that
// ends in "-site" loses a project from the list. Deleting a project must
// take its helpers, and copying one must be a ref and nothing more. The
// listings are checked per host against the shapes each API answers with,
// GitHub's GraphQL through the in-memory host the smoke test uses too.
//
// Run with: node src/test-tex-projects.mjs

import http from "node:http";
import {
  projectsOf, leaseOpen, titleOf, slugify, branchProblem, relativeTime,
  refsOf, copyProject, deleteProject, projectFiles, readAuth, writeAuth, clearAuth, AUTH_KEY,
  findProjectRepositories, suggestRepoName, DEFAULT_REPO_NAME, devEndpoint, isLoopback, editorReturn, returnTarget
} from "./tex/projects.js";
import { createHost } from "./host/index.js";
import { TTL_MS } from "./core/lease.js";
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

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const ago = (ms) => new Date(NOW - ms).toISOString();
const MIN = 60 * 1000;

// ------------------------------------------------------------ the listing

console.log("projectsOf");
{
  const listing = {
    defaultBranch: "main",
    branches: [
      { name: "main", commit: "m", when: ago(1 * MIN), message: "readme", author: "me" },
      { name: "Inria-Poster", commit: "a", when: ago(60 * MIN), message: "project: edit", author: "me" },
      { name: "Inria-Poster-lease", commit: "al", when: ago(2 * MIN), message: "held by tab-1", author: "me" },
      { name: "Inria-Poster-site", commit: "as", when: ago(30 * MIN), message: "publish 3 files", author: "me" },
      { name: "Inria-Poster-pdf", commit: "ap", when: ago(10 * MIN), message: "build: inria-poster.tex (xelatex) from a", author: "rrd-build" },
      { name: "Inria-Poster-review", commit: "ar", when: ago(4 * MIN), message: "review: comment on main.tex", author: "me" },
      { name: "18", commit: "b", when: ago(3 * 24 * 60 * MIN), message: "autosave", author: "other" },
      { name: "18-lease", commit: "bl", when: ago(20 * MIN), message: "held by tab-2", author: "me" },
      { name: "thesis", commit: "c", when: ago(5 * MIN), message: "sync 3: x", author: "me" },
      { name: "thesis-lease", commit: "cl", when: ago(1 * MIN), message: "released by tab-3", author: "me" },
      // A deleted project's leftovers, recognised by their own lanes' words.
      { name: "gone-lease", commit: "gl", when: ago(MIN), message: "held by tab-4", author: "me" },
      { name: "gone-site", commit: "gs", when: ago(MIN), message: "publish 12 files", author: "me" },
      { name: "gone-pdf", commit: "gp", when: ago(MIN), message: "build: main.tex (pdflatex) from 1234", author: "rrd-build" },
      { name: "gone-review", commit: "gr", when: ago(MIN), message: "review: resolve a thread", author: "me" },
      // A user's own branch whose name happens to end like a helper.
      { name: "conference-site", commit: "d", when: null, message: "create machine on abc", author: "me" }
    ]
  };
  const rows = projectsOf(listing, { now: NOW });
  eq("the default branch and every helper are left out",
     rows.map((r) => r.branch), ["thesis", "Inria-Poster", "18", "conference-site"]);
  eq("newest first, an unknown time last", rows.map((r) => r.when === null), [false, false, false, true]);
  const poster = rows.find((r) => r.branch === "Inria-Poster");
  eq("a project knows its helpers", [poster.lease, poster.site, poster.pdf, poster.review],
     ["Inria-Poster-lease", "Inria-Poster-site", "Inria-Poster-pdf", "Inria-Poster-review"]);
  check("a lease renewed two minutes ago is open", poster.open);
  check("a lease held but not renewed for 20 minutes has lapsed", !rows.find((r) => r.branch === "18").open);
  check("a released lease is not open", !rows.find((r) => r.branch === "thesis").open);
  eq("titles read dashes as spaces", poster.title, "Inria Poster");
  eq("a project without helpers has none", [rows[3].lease, rows[3].site, rows[3].pdf], [null, null, null]);
  eq("refsOf: branch first, then helpers, its review record included", refsOf(poster),
     ["Inria-Poster", "Inria-Poster-lease", "Inria-Poster-site", "Inria-Poster-pdf", "Inria-Poster-review"]);
  eq("no default branch named: every branch but helpers lists",
     projectsOf({ defaultBranch: null, branches: [{ name: "main", when: null }] }).map((r) => r.branch), ["main"]);

  // A project named like a helper beside the project its name points at --
  // "notes-review" made before the suffix was kept for comments -- was
  // hidden, taken as notes's comments, and deleted with notes.
  const beside = projectsOf({ defaultBranch: "main", branches: [
    { name: "notes", commit: "n", when: ago(MIN), message: "project: 2 files changed", author: "me" },
    { name: "notes-review", commit: "nr", when: ago(2 * MIN), message: "sync 4: 3 chunks", author: "me" },
    { name: "notes-pdf", commit: "np", when: ago(3 * MIN), message: "project: a new project", author: "me" },
    { name: "notes-site", commit: "ns", when: ago(4 * MIN), message: "Update index.html", author: "me" },
    { name: "notes-lease", commit: "nl", when: ago(MIN), message: "held by tab-9", author: "me" }
  ] }, { now: NOW });
  eq("a branch in a project's words lists, whatever its name ends in", beside.map((r) => r.branch), ["notes", "notes-review", "notes-pdf"]);
  const notes = beside.find((r) => r.branch === "notes");
  eq("and is not the other project's helper; a web edit beside its project still is",
     [notes.review, notes.pdf, notes.site, notes.lease], [null, null, "notes-site", "notes-lease"]);
  eq("so deleting the one leaves the others", refsOf(notes), ["notes", "notes-lease", "notes-site"]);
}

console.log("leaseOpen");
{
  check("held, fresh", leaseOpen({ message: "held by x", when: ago(MIN) }, NOW));
  check("held, at the lease's age", !leaseOpen({ message: "held by x", when: ago(TTL_MS) }, NOW));
  check("held, no time: cannot say, says not", !leaseOpen({ message: "held by x", when: null }, NOW));
  check("no lease", !leaseOpen(null, NOW));
}

console.log("names");
{
  eq("slugify keeps case and makes spaces dashes", slugify("Plantilla LaTeX TFT ETSII"), "Plantilla-LaTeX-TFT-ETSII");
  eq("slugify folds accents", slugify("Résumé für Jürgen"), "Resume-fur-Jurgen");
  eq("slugify removes what git refuses", slugify("  a..b ~^:?*[\\ c.lock "), "a.b-c-lock");
  eq("slugify drops leading dashes and dots", slugify("--.hidden"), "hidden");
  eq("slugify of nothing usable is empty", slugify("论文"), "");
  eq("slugify bounds the length", slugify("x".repeat(200)).length, 80);
  eq("titleOf reverses slugify for a plain title", titleOf(slugify("Inria Poster v2")), "Inria Poster v2");
  const taken = new Set(["paper", "paper-lease", "drafts/one"]);
  check("a free name is fine", branchProblem("new", taken) === null);
  check("a taken name is refused", /already/.test(branchProblem("paper", taken)));
  check("a helper's suffix is refused", /-lease, -site, -pdf or -review/.test(branchProblem("x-site", taken)));
  check("the review record's suffix too", /-review/.test(branchProblem("x-review", taken)));
  check("the build's suffix is refused", /-pdf/.test(branchProblem("x-pdf", taken)));
  check("a folder of branches is refused", /folder/.test(branchProblem("drafts", taken)));
  check("an empty name is refused", /letter or digit/.test(branchProblem("", taken)));
}

console.log("relativeTime");
{
  eq("just now", relativeTime(NOW - 10000, NOW), "just now");
  eq("a minute", relativeTime(NOW - 70000, NOW), "a minute ago");
  eq("minutes", relativeTime(NOW - 5 * MIN, NOW), "5 minutes ago");
  eq("an hour", relativeTime(NOW - 60 * MIN, NOW), "an hour ago");
  eq("days", relativeTime(NOW - 3 * 24 * 60 * MIN, NOW), "3 days ago");
  eq("a month", relativeTime(NOW - 31 * 24 * 60 * MIN, NOW), "a month ago");
  eq("months", relativeTime(NOW - 4 * 30 * 24 * 60 * MIN, NOW), "4 months ago");
  eq("unknown", relativeTime(null, NOW), "");
}

// ------------------------------------------------------------ the sign-in

console.log("auth storage");
{
  class Store {
    constructor() { this.map = new Map(); }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
  }
  const session = new Store(), local = new Store();
  check("nothing stored reads as null", readAuth({ session, local }) === null);
  writeAuth({ session, local }, { kind: "github", token: "t1", repo: "me/papers", login: "me", remember: true });
  check("remember keeps it in the browser's store", local.getItem(AUTH_KEY) && !session.getItem(AUTH_KEY));
  eq("and reads it back", readAuth({ session, local }),
     { kind: "github", token: "t1", repo: "me/papers", login: "me", remember: true });
  writeAuth({ session, local }, { kind: "gitlab", token: "t2", repo: "", remember: false });
  check("not remembering moves it to the tab's store", session.getItem(AUTH_KEY) && !local.getItem(AUTH_KEY));
  eq("the tab's copy reads", readAuth({ session, local }).kind, "gitlab");
  local.setItem(AUTH_KEY, "{not json");
  session.removeItem(AUTH_KEY);
  check("a damaged record reads as none", readAuth({ session, local }) === null);
  writeAuth({ session, local }, { kind: "github", token: "t3", remember: true });
  clearAuth({ session, local });
  check("sign out clears both", !session.getItem(AUTH_KEY) && !local.getItem(AUTH_KEY));
  // A GitHub App sign-in: its expiring token, the refresh token and both expiry times travel with it.
  writeAuth({ session, local }, { kind: "github", token: "ghu_1", repo: "me/papers", login: "me", remember: true,
    app: true, refresh: "ghr_1", expiresAt: 1000, refreshExpiresAt: 9000 });
  eq("a GitHub App sign-in keeps its refresh token and expiry times", readAuth({ session, local }),
     { kind: "github", token: "ghu_1", repo: "me/papers", login: "me", remember: true,
       app: true, refresh: "ghr_1", expiresAt: 1000, refreshExpiresAt: 9000 });
  writeAuth({ session, local }, { kind: "github", token: "gho_2", remember: true });
  eq("an OAuth App sign-in has none of them", Object.keys(readAuth({ session, local })).sort(), ["kind", "login", "remember", "repo", "token"]);
  clearAuth({ session, local });
}

// The projects page sends its token wherever ?api= points. A link to the
// deployed site naming another API handed a visitor's token to whoever ran
// it; only a page on this computer, pointed at an API on this computer, may
// take it now.
console.log("the ?api= seam");
{
  const fake = encodeURIComponent("http://localhost:8000/__github");
  eq("a local page takes a local API (the smoke tests')", devEndpoint(`?api=${fake}`, "localhost"), "http://localhost:8000/__github");
  eq("on 127.0.0.1 too, another port", devEndpoint("?api=http%3A%2F%2F127.0.0.1%3A9000%2F", "127.0.0.1"), "http://127.0.0.1:9000/");
  eq("and IPv6's loopback", devEndpoint("?api=http%3A%2F%2F%5B%3A%3A1%5D%3A8000%2F", "[::1]"), "http://[::1]:8000/");
  eq("the deployed site ignores it, even for a local API", devEndpoint(`?api=${fake}`, "prasadpatil25.github.io"), undefined);
  eq("a local page ignores an API elsewhere", devEndpoint("?api=https%3A%2F%2Fevil.example%2Fapi", "localhost"), undefined);
  eq("a name that only starts like localhost is elsewhere", devEndpoint("?api=http%3A%2F%2Flocalhost.evil.example%2F", "localhost"), undefined);
  eq("so is one that only starts like 127.0.0.1", devEndpoint("?api=http%3A%2F%2F127.0.0.1.evil.example%2F", "localhost"), undefined);
  eq("an address carrying a user and password is refused", devEndpoint("?api=http%3A%2F%2Fu%3Ap%40localhost%2F", "localhost"), undefined);
  eq("anything but http(s) is refused", [devEndpoint("?api=javascript%3Aalert(1)", "localhost"), devEndpoint("?api=file%3A%2F%2F%2Fetc", "localhost")], [undefined, undefined]);
  eq("an address that does not parse is ignored", devEndpoint("?api=not%20a%20url", "localhost"), undefined);
  eq("no ?api= is the host's own API", devEndpoint("?host=github", "localhost"), undefined);
  eq("loopback is 127.0.0.0/8, localhost and *.localhost, nothing near them",
     ["127.1.2.3", "dev.localhost", "LOCALHOST", "128.0.0.1", "127.0.0", "localhost.", "0.0.0.0"].map(isLoopback),
     [true, true, true, false, false, false, false]);
}

// ------------------------------------------------------------ actions on a host

console.log("copy, delete, files");
{
  const enc = new TextEncoder();
  class Host {
    constructor() {
      this.refs = new Map([["paper", "c1"], ["paper-lease", "l1"]]);
      this.objects = new Map([["b1", enc.encode("\\documentclass{article}")], ["b2", enc.encode("@book{x}")],
                              ["b3", enc.encode("aux")], ["b4", enc.encode("{}")]]);
      this.calls = [];
    }
    async resolveRef(b) { this.calls.push(`resolve ${b}`); return this.refs.has(b) ? { commit: this.refs.get(b), tree: "t1" } : null; }
    async createBranch(b, c) { this.calls.push(`create ${b}`); this.refs.set(b, c); return b; }
    async deleteBranch(b) {
      this.calls.push(`delete ${b}`);
      if (!this.refs.delete(b)) { const e = new Error("Reference does not exist"); e.status = 422; throw e; }
      return b;
    }
    async readTree() {
      return [
        { path: "manifest.json", id: "b4" }, { path: "objects/ab/cd", id: "b4" },
        { path: "project/main.tex", id: "b1" }, { path: "project/refs/lib.bib", id: "b2" },
        { path: "project/main.aux", id: "b3" }
      ];
    }
    async readObject(id) { return this.objects.get(id); }
  }
  const host = new Host();
  const copied = await copyProject(host, "paper", "paper-copy");
  eq("a copy is one read and one ref", host.calls, ["resolve paper", "create paper-copy"]);
  eq("at the original's head", [copied.commit, host.refs.get("paper-copy")], ["c1", "c1"]);
  await throws("copying a branch that is gone says so", () => copyProject(host, "nope", "x"), /not on the host/);

  const files = await projectFiles(host, "paper");
  eq("a project's files: project/ only, prefix off, build outputs out",
     files.map((f) => f.path), ["main.tex", "refs/lib.bib"]);
  eq("with their bytes", new TextDecoder().decode(files[0].bytes), "\\documentclass{article}");

  host.calls = [];
  const project = { branch: "paper", title: "paper", lease: "paper-lease", site: "paper-site", open: false };
  const deleted = await deleteProject(host, project);
  eq("delete takes the branch and its helpers; one already gone is not a failure",
     deleted, ["paper", "paper-lease"]);
  eq("in that order", host.calls, ["delete paper", "delete paper-lease", "delete paper-site"]);
  await throws("a project open in a tab is not deleted",
               () => deleteProject(host, { ...project, open: true }), /open in a tab/);
}

// ------------------------------------------------------------ the hosts' listings

/** fetch, answered from a table of `METHOD path` -> body, recording each call. */
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method || "GET"} ${u.pathname}${u.search}`;
    calls.push({ key, body: init.body ? JSON.parse(init.body) : null });
    let answer = routes[key];
    if (typeof answer === "function") answer = answer(init.body ? JSON.parse(init.body) : null);
    if (answer === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  };
  return calls;
}
const realFetch = globalThis.fetch;

console.log("GitHub listBranches (GraphQL)");
{
  const node = (name, date, msg) => ({ name, target: { oid: `${name}-sha`, committedDate: date, messageHeadline: msg,
                                                      author: { name: "Real Name", user: { login: "me" } } } });
  const calls = stubFetch({
    "POST /graphql": (body) => body.variables.after === null
      ? { data: { repository: { defaultBranchRef: { name: "main" },
          refs: { pageInfo: { hasNextPage: true, endCursor: "C1" }, nodes: [node("main", ago(MIN), "x"), node("paper", ago(2 * MIN), "project: y")] } } } }
      : { data: { repository: { defaultBranchRef: { name: "main" },
          refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node("paper-lease", ago(MIN), "held by t")] } } } }
  });
  const host = createHost("github", { token: "t", owner: "me", repo: "papers" });
  const listing = await host.listBranches();
  eq("two pages, one request each", [calls.length, host.requestCount], [2, 2]);
  eq("the second page asks after the first's cursor", calls[1].body.variables, { owner: "me", name: "papers", after: "C1" });
  eq("default branch", listing.defaultBranch, "main");
  eq("branches with head, time, headline and login",
     listing.branches[1], { name: "paper", commit: "paper-sha", when: ago(2 * MIN), message: "project: y", author: "me" });
  eq("all of them", listing.branches.map((b) => b.name), ["main", "paper", "paper-lease"]);

  const enterprise = createHost("github", { token: "t", owner: "o", repo: "r", endpoint: "https://ghe.example/api/v3" });
  eq("an Enterprise server's GraphQL sits beside /api/v3", enterprise.graphqlUrl, "https://ghe.example/api/graphql");
}

console.log("GitHub listBranches falls back to REST");
{
  const calls = stubFetch({
    "POST /graphql": { errors: [{ message: "Resource not accessible by personal access token" }] },
    "GET /repos/me/papers": { default_branch: "main", permissions: { push: true } },
    "GET /repos/me/papers/branches?per_page=100&page=1": [{ name: "main", commit: { sha: "m" } }, { name: "paper", commit: { sha: "p" } }]
  });
  const host = createHost("github", { token: "t", owner: "me", repo: "papers" });
  const listing = await host.listBranches();
  eq("a GraphQL refusal falls back: three requests", calls.map((c) => c.key),
     ["POST /graphql", "GET /repos/me/papers", "GET /repos/me/papers/branches?per_page=100&page=1"]);
  eq("names and heads, without times", listing.branches[1], { name: "paper", commit: "p", when: null, message: "", author: "" });
  eq("default branch from the repository", listing.defaultBranch, "main");

  stubFetch({ "POST /graphql": new Response("boom", { status: 500 }) });
  await throws("a server error is not a reason to fall back", () => host.listBranches(), /500/);
}

console.log("GitHub commitOnBranch (GraphQL createCommitOnBranch)");
{
  const calls = stubFetch({ "POST /graphql": { data: { createCommitOnBranch: { commit: { oid: "c2" } } } } });
  const host = createHost("github", { token: "t", owner: "me", repo: "papers" });
  const made = await host.commitOnBranch({ branch: "paper", expectedHead: "c1", message: "project: one\n\nwhy it changed",
    files: [{ path: "project/main.tex", bytes: new TextEncoder().encode("é\n") }], removed: ["project/old.tex"] });
  eq("one request, and the new head", [calls.length, made.commit, made.requests], [1, "c2", 1]);
  const input = calls[0].body.variables.input;
  eq("the branch by repository and name", input.branch, { repositoryNameWithOwner: "me/papers", branchName: "paper" });
  eq("the head it was read at is the compare-and-swap", input.expectedHeadOid, "c1");
  eq("the message's first line is the headline, the rest its body", input.message, { headline: "project: one", body: "why it changed" });
  eq("files as base64 of their bytes", input.fileChanges.additions, [{ path: "project/main.tex", contents: "w6kK" }]);
  eq("removals by path", input.fileChanges.deletions, [{ path: "project/old.tex" }]);
  check("the mutation is createCommitOnBranch", /createCommitOnBranch/.test(calls[0].body.query));

  stubFetch({ "POST /graphql": { data: { createCommitOnBranch: null }, errors: [{ type: "STALE_DATA", message: "Expected branch to point to \"c1\" but it did not." }] } });
  let err = null;
  try { await host.commitOnBranch({ branch: "paper", expectedHead: "c1", message: "m", files: [] }); } catch (e) { err = e; }
  check("a moved head (STALE_DATA, in a 200) is a lost race", !!err && err.lostRace === true && err.graphql === true, err && err.message);

  stubFetch({ "POST /graphql": { data: { createCommitOnBranch: null }, errors: [{ type: "NOT_FOUND", message: "A path was requested for deletion which does not exist" }] } });
  err = null;
  try { await host.commitOnBranch({ branch: "paper", expectedHead: "c1", message: "m", removed: ["x"] }); } catch (e) { err = e; }
  check("any other error is a GraphQL refusal, not a race", !!err && err.graphql && !err.lostRace && err.types[0] === "NOT_FOUND", err && err.message);

  stubFetch({ "POST /graphql": new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 }) });
  err = null;
  try { await host.commitOnBranch({ branch: "paper", expectedHead: "c1", message: "m" }); } catch (e) { err = e; }
  eq("an HTTP refusal keeps its status", err && err.status, 403);
}

console.log("GitHub account and repositories");
{
  const page1 = Array.from({ length: 100 }, (_, i) => ({ full_name: `me/r${i}`, private: i % 2 === 0, permissions: { push: i !== 1 }, pushed_at: ago(i * MIN) }));
  const calls = stubFetch({
    "GET /user": { login: "me" },
    "GET /user/repos?per_page=100&sort=pushed&page=1": page1,
    "GET /user/repos?per_page=100&sort=pushed&page=2": [{ full_name: "org/last", private: false, permissions: { push: true }, pushed_at: null }]
  });
  const account = createHost("github", { token: "t", account: true });
  eq("a host for the token alone needs no repository", (await account.account()).login, "me");
  const repos = await account.repositories();
  eq("pages until a short one", [repos.length, calls.length], [101, 3]);
  eq("each with its write permission and who can read it", [repos[0].canWrite, repos[1].canWrite, repos[0].private, repos[0].visibility, repos[1].visibility],
     [true, false, true, "private", "public"]);
  eq("the limit caps it", (await account.repositories({ limit: 5 })).length, 5);
  await throws("a repository host still needs owner and repo", async () => createHost("github", { token: "t" }), /owner and repo/);
}

console.log("GitLab listBranches and repositories");
{
  const branch = (name, isDefault) => ({ name, default: isDefault, commit: { id: `${name}-id`, committed_date: ago(MIN),
                                                                    title: `${name} title`, message: "full\nbody", author_name: "Me" } });
  const calls = stubFetch({
    "GET /api/v4/projects/me%2Fpapers/repository/branches?per_page=100&page=1": [branch("main", true), branch("paper", false)],
    "GET /api/v4/projects?membership=true&min_access_level=30&order_by=last_activity_at&per_page=100&page=1":
      [{ path_with_namespace: "group/papers", visibility: "private", last_activity_at: ago(MIN) },
       { path_with_namespace: "group/handbook", visibility: "internal", last_activity_at: ago(MIN) }],
    "GET /api/v4/user": { username: "me" }
  });
  const host = createHost("gitlab", { token: "t", owner: "me", repo: "papers" });
  const listing = await host.listBranches();
  eq("one request for a short list", calls.length, 1);
  eq("the default branch is the one marked default", listing.defaultBranch, "main");
  eq("a branch's head", listing.branches[1], { name: "paper", commit: "paper-id", when: ago(MIN), message: "paper title", author: "Me" });
  const account = createHost("gitlab", { token: "t", account: true });
  eq("account", (await account.account()).login, "me");
  eq("repositories are the projects with Developer access", await account.repositories(),
     [{ fullName: "group/papers", private: true, visibility: "private", canWrite: true, when: ago(MIN) },
      // Every signed-in user of the instance reads it: internal, not private.
      { fullName: "group/handbook", private: true, visibility: "internal", canWrite: true, when: ago(MIN) }]);
}

console.log("Forgejo listBranches and repositories");
{
  const branch = (name) => ({ name, commit: { id: `${name}-id`, timestamp: ago(MIN), message: "headline\n\nbody", author: { name: "Me", username: "me" } } });
  const calls = stubFetch({
    "GET /api/v1/repos/me/papers/branches?limit=50&page=1": [branch("main"), branch("paper")],
    "GET /api/v1/repos/me/papers/branches?limit=50&page=2": [],
    "GET /api/v1/repos/me/papers": { default_branch: "main", permissions: { push: true } },
    "GET /api/v1/user/repos?limit=50&page=1": [{ full_name: "me/papers", private: true, permissions: { push: true }, updated_at: ago(MIN) }],
    "GET /api/v1/user/repos?limit=50&page=2": []
  });
  const host = createHost("forgejo", { token: "t", owner: "me", repo: "papers" });
  const listing = await host.listBranches();
  eq("pages until an empty one, then the repository's default", calls.map((c) => c.key.split("?")[0]),
     ["GET /api/v1/repos/me/papers/branches", "GET /api/v1/repos/me/papers/branches", "GET /api/v1/repos/me/papers"]);
  eq("default", listing.defaultBranch, "main");
  eq("a branch's head, headline only", listing.branches[1], { name: "paper", commit: "paper-id", when: ago(MIN), message: "headline", author: "me" });
  const repos = await createHost("forgejo", { token: "t", account: true }).repositories();
  eq("repositories", repos.map((r) => [r.fullName, r.canWrite, r.visibility]), [["me/papers", true, "private"]]);
}

globalThis.fetch = realFetch;

// ------------------------------------------------------------ through the in-memory host

console.log("GitHubHost against tools/fake-git-host.mjs");
{
  const fake = createFakeGitHost({ owner: "me", repo: "papers", login: "me" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  try {
    const host = createHost("github", { token: "t", owner: "me", repo: "papers", endpoint });
    const enc = new TextEncoder();
    const { blobId } = await import("./core/objectid.js");
    async function put(branch, message, files) {
      const head = await host.resolveRef(branch);
      const list = await Promise.all(Object.entries(files).map(async ([path, text]) => {
        const bytes = enc.encode(text);
        return { path, bytes, id: await blobId(bytes) };
      }));
      await host.commit({ branch, message, files: list, parent: head ? head.commit : null });
    }
    await put("paper", "create machine on x", { "manifest.json": "{}", "project/main.tex": "hello" });
    await put("paper-lease", "held by tab-1", { "lease.json": "{}" });
    const listing = await host.listBranches();
    eq("the fake answers the GraphQL listing", listing.branches.map((b) => b.name).sort(), ["paper", "paper-lease"]);
    const rows = projectsOf(listing, { now: Date.parse(listing.branches[0].when) + MIN });
    eq("one project, its lease a helper", rows.map((r) => [r.branch, r.lease, r.open]), [["paper", "paper-lease", true]]);
    await copyProject(host, "paper", "paper-copy");
    const copy = (await host.listBranches()).branches.find((b) => b.name === "paper-copy");
    eq("the copy is a branch at the same head", copy.commit, rows[0].commit);
    eq("its files read back", (await projectFiles(host, "paper-copy")).map((f) => f.path), ["main.tex"]);

    // The project lane's save through the real adapter and the fake's GraphQL.
    const lane = await import("./tex/project.js");
    const head = await host.resolveRef("paper-copy");
    const index = await lane.projectIndexAt(host, head);
    const before = host.requestCount;
    const saved = await lane.commit(host, { branch: "paper-copy", writes: [{ path: "main.tex", bytes: enc.encode("hello, again") }],
      index, check: true, message: "project: an edit" });
    eq("a checked save is four requests: the ref, its commit, the tree and one GraphQL commit", host.requestCount - before, 4);
    const after = await host.resolveRef("paper-copy");
    eq("the branch moved to the GraphQL commit, parented on the head", [after.commit, (await host.readCommit(saved.commit)).parents], [saved.commit, [head.commit]]);
    eq("the machine lane's manifest stays beside the edit", (await host.readTree(after.tree)).map((e) => e.path).sort(), ["manifest.json", "project/main.tex"]);
    eq("the edit reads back", new TextDecoder().decode(await host.readObject(saved.index.get("main.tex"))), "hello, again");
    let stale = null;
    try { await host.commitOnBranch({ branch: "paper-copy", expectedHead: head.commit, message: "late", files: [] }); } catch (err) { stale = err; }
    check("the fake refuses a head that moved as GitHub does, a lost race", !!stale && stale.lostRace === true, stale && stale.message);
    await deleteProject(host, { ...rows[0], open: false });
    eq("delete leaves only the copy", (await host.listBranches()).branches.map((b) => b.name), ["paper-copy"]);
  } finally {
    server.close();
  }
}

console.log("\nthe first repository");
{
  // A listing, newest first: the user's own repositories and one shared.
  const repos = [
    { fullName: "ana/thesis", when: "2026-11-30" }, { fullName: "ana/website", when: "2026-11-29" },
    { fullName: "lab/papers", when: "2026-11-28" },
    ...Array.from({ length: 12 }, (_, i) => ({ fullName: `ana/old-${i}`, when: `2026-10-${String(20 - i).padStart(2, "0")}` })),
    { fullName: "ana/Latex-Projects", when: "2025-01-01" }
  ];
  const asked = [];
  const holding = new Set(["lab/papers", "ana/Latex-Projects", "ana/old-11"]);
  const has = async (fullName) => { asked.push(fullName); if (fullName === "ana/website") throw new Error("500"); return holding.has(fullName); };
  const found = await findProjectRepositories(repos, { has, login: "ana", limit: 10 });
  eq("the repositories already holding projects are found, newest first", found, ["lab/papers", "ana/Latex-Projects"]);
  check("asking the user's own default-named one, however old, and the ten newest, once each",
        asked.length === 11 && asked[0] === "ana/Latex-Projects" && new Set(asked).size === 11 && !asked.includes("ana/old-11"), asked.join(","));
  check("a lookup that fails counts as no", !found.includes("ana/website"));
  eq("none found, none offered", await findProjectRepositories([{ fullName: "ana/x" }], { has: async () => false, login: "ana" }), []);
  eq("the default name", DEFAULT_REPO_NAME, "latex-projects");
  eq("suggested when the account has no repository of that name", suggestRepoName([{ fullName: "lab/latex-projects" }], "ana"), "latex-projects");
  eq("numbered when it has, in any case", suggestRepoName([{ fullName: "ana/Latex-Projects" }, { fullName: "ana/latex-projects-2" }], "ana"), "latex-projects-3");
}

console.log("\nback to the project after signing in again: the editor beside the page, nothing else");
{
  const page = "https://prasadpatil25.github.io/texbranch/app/projects.html?signin=again";
  eq("the editor's own address is taken, as a path and query",
     editorReturn("/texbranch/app/editor.html?host=github&repo=me%2Fpapers&branch=thesis", page),
     "/texbranch/app/editor.html?host=github&repo=me%2Fpapers&branch=thesis");
  eq("relative to the page too", editorReturn("./editor.html?branch=x", page), "/texbranch/app/editor.html?branch=x");
  for (const [why, value] of [
    ["another site", "https://evil.example/texbranch/app/editor.html?x"],
    ["a protocol-relative address", "//evil.example/texbranch/app/editor.html"],
    ["a script", "javascript:alert(1)"],
    ["another page of the site", "/texbranch/app/tex.html?branch=x"],
    ["an editor of another site under the same host", "/other/app/editor.html?x"],
    ["nothing", ""], ["no parameter", null]
  ]) eq(`not ${why}`, editorReturn(value, page), null);
  eq("the repository and host come from the address itself",
     returnTarget("./editor.html?host=github&repo=me%2Fpapers&branch=thesis", page),
     { back: "/texbranch/app/editor.html?host=github&repo=me%2Fpapers&branch=thesis", kind: "github", repo: "me/papers", title: "thesis" });
  eq("its title, for the sign-in card to name: the branch read as words, as the editor reads it",
     returnTarget("./editor.html?host=github&repo=me%2Fpapers&branch=uis_thesis-Template", page).title, "uis thesis Template");
  eq("or the title the address carries",
     returnTarget("./editor.html?host=github&repo=me%2Fpapers&branch=x&title=My%20Thesis", page).title, "My Thesis");
  eq("and nothing from an address that is not the editor's", returnTarget("https://evil.example/app/editor.html?repo=x", page), null);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
