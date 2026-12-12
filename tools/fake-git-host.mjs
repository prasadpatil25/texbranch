// GitHub's git data API, in memory, over HTTP -- enough of it for the TeX page.
//
// The suites fake the host in process (src/test-tex-project.mjs ReplacingHost
// and friends), which proves the lanes and costs nothing about the wire: not
// the adapter's request shapes, not fetch, not headers. Two bugs reached a
// real tab that way -- a setTimeout called off its window, a token header
// the browser refused -- because nothing ran the page against an API. This
// serves the endpoints src/host/github.js calls, with the behaviours the
// engine depends on, so the real GitHubHost in the real page can talk to it:
//
// - blob ids are git's (sha1 of "blob <n>\0" + bytes), so the adapter's
//   check that the server agrees with its own hash means something;
// - a tree is exactly the entries it is given (the replacing tree that cost
//   branch 19 its manifest), and an entry naming a blob that does not exist
//   is refused (422), as GitHub refuses it;
// - a ref update without force must be a fast-forward (422 "Update is not a
//   fast forward"): the compare-and-swap the machine lane and the lease use;
// - a missing ref is a 404, creating an existing one a 422;
// - a tree path with an empty, ".", ".." or ".git" component is a 422
//   "tree.path contains a malformed path component" for the whole tree.
//
// Sharing, as the projects page and the editor's Share dialog meet it: the
// repository's collaborators and its pending invitations (PUT a username
// invites, as GitHub does; "nobody-here" is no user), and invitations to
// this account (`inviteMe()`), accepted or declined. Commits carry an author:
// the signed-in login, or the name `actAs()` sets, so a driver can play a
// second person editing the branch.
//
// Not modelled: eventual consistency (the suites' `staleReads` do that), rate
// limits, the contents API's empty-repository seed. State lives for the life
// of the process; `snapshot()` lets a driver look at it. Latency is modelled
// in one place, on demand: `holdRef()` keeps a branch's ref updates open for
// a while, so a driver can act while a commit is still out.
//
// GitHub Actions, as the GitHub engine meets it (src/tex/actions.js): the
// contents API for the workflow file, a dispatch (404 without the file), a
// run that is queued, then in progress, then done, and a runner that does
// what tools/actions/tex-compile.yml does with its result -- a parentless
// commit of the PDF, log, synctex and build.json on `<branch>-pdf`. It
// compiles nothing: the PDF is one page naming the build, and `builds`
// records the main document's text as the runner read it off the branch,
// which is what a driver checks (the edits reached the branch first).

import { createHash } from "node:crypto";

const sha1 = (data) => createHash("sha1").update(data).digest("hex");

function gitBlobId(bytes) {
  return sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
}

/**
 * @param {Object} [options]
 * @param {string} [options.owner]
 * @param {string} [options.repo]
 * @param {string} [options.login]
 */
export function createFakeGitHost({ owner = "smoke", repo = "rrd", login = "smoke-tester" } = {}) {
  const blobs = new Map();     // id -> Buffer
  const trees = new Map();     // id -> [{path, sha, size}]
  const commits = new Map();   // id -> {tree, parents, message, date}
  const refs = new Map();      // "heads/x" -> commit id
  const log = [];              // every request, for a driver's assertions
  const hold = { name: null, ms: 0, open: 0 };
  // What the next GraphQL commits meet, one entry each (a suite's): "lost"
  // applies the commit and answers 502, as an answer lost on the way back;
  // "failed" answers 502 having applied nothing; "forbidden" refuses, as a
  // token without GraphQL is; a function runs first (another writer moving
  // the branch); null is an ordinary commit.
  const graphqlFaults = [];
  let clock = Date.UTC(2026, 9, 19, 9, 0, 0);
  const contents = new Map();  // path -> Buffer, the default branch's files the contents API wrote
  const runs = [];             // GitHub Actions runs
  const builds = [];           // what the fake runner compiled: inputs and the main document's text
  const created = [];          // what New repository asked for
  const collaborators = new Map([[owner, "admin"]]);  // login -> role
  const invitations = [];      // {id, login}: this repository's, pending
  const toMe = [];             // {id, repo, from}: invitations to this account
  let nextInvitation = 1;
  let author = login;          // who the next commit is by (actAs())
  let notModified = 0;         // conditional reads answered 304
  const noContent = (res) => { res.writeHead(204); res.end(); };

  const prefix = `/repos/${owner}/${repo}`;

  function json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(text);
  }
  const fail = (res, status, message) => json(res, status, { message });

  function treeId(entries) {
    return sha1(JSON.stringify(entries.map((e) => [e.path, e.sha])));
  }
  // The default branch, when the repository has one: a contents-API write
  // is a commit on it, as on GitHub, and `contents` is its files from then
  // on (followMain()), so a commit made through the git data API -- the
  // page moving its workflow to a new name -- is what the contents API
  // reads and what Actions runs.
  function commitToMain(message, files) {
    const head = refs.get("heads/main");
    if (!head) return;
    const entries = new Map(trees.get(commits.get(head).tree).map((e) => [e.path, e]));
    for (const [path, bytes] of files) {
      const id = gitBlobId(bytes);
      blobs.set(id, bytes);
      entries.set(path, { path, sha: id, size: bytes.length });
    }
    const list = [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
    const tree = treeId(list);
    trees.set(tree, list);
    clock += 1000;
    const date = new Date(clock).toISOString();
    const id = sha1(JSON.stringify([message, tree, [head], date]));
    commits.set(id, { tree, parents: [head], message, date, author });
    refs.set("heads/main", id);
  }
  /** A first commit on main holding `files` ({path: text}), for a driver. */
  function seedMain(files, message = "Initial commit") {
    const list = Object.entries(files).map(([path, text]) => {
      const bytes = Buffer.from(text, "utf8");
      const id = gitBlobId(bytes);
      blobs.set(id, bytes);
      return { path, sha: id, size: bytes.length };
    }).sort((a, b) => (a.path < b.path ? -1 : 1));
    const tree = treeId(list);
    trees.set(tree, list);
    clock += 1000;
    const date = new Date(clock).toISOString();
    const id = sha1(JSON.stringify([message, tree, [], date]));
    commits.set(id, { tree, parents: [], message, date, author });
    refs.set("heads/main", id);
    followMain();
    return id;
  }
  /** Main's head commit: its message and parents, for a driver. */
  const mainHead = () => { const id = refs.get("heads/main"); return id ? { id, ...commits.get(id) } : null; };
  function followMain() {
    const head = refs.get("heads/main");
    if (!head) return;
    const files = trees.get(commits.get(head).tree);
    contents.clear();
    for (const e of files) contents.set(e.path, blobs.get(e.sha));
  }

  async function body(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) : {};
  }

  /** Handle a request whose path (with any mount prefix removed) starts at /. */
  async function handle(req, res, path) {
    const url = new URL(path, "http://fake");
    const route = url.pathname;
    const method = req.method;
    log.push({ method, route });
    if (method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    if (!/^Bearer \S+$/.test(req.headers.authorization || "")) return fail(res, 401, "Bad credentials");

    if (method === "GET" && route === "/user") return json(res, 200, { login });
    if (method === "GET" && route === prefix) {
      return json(res, 200, { full_name: `${owner}/${repo}`, private: true, permissions: { push: true, admin: true },
        owner: { login: owner, type: "User" }, default_branch: "main" });
    }
    // The projects page's New repository. This host holds one repository, so
    // making it under its own name answers as GitHub does for a new one
    // (private, with a first commit on main: the fake's branch); any other
    // name is refused as GitHub refuses one that is taken.
    if (method === "POST" && route === "/user/repos") {
      const asked = await body(req);
      created.push(asked);
      if (asked.name !== repo) return fail(res, 422, "Repository creation failed.");
      return json(res, 201, { full_name: `${owner}/${repo}`, private: asked.private !== false, default_branch: "main" });
    }
    if (method === "GET" && route === "/user/repos") {
      return json(res, 200, Number(url.searchParams.get("page") || 1) > 1 ? [] : [{
        full_name: `${owner}/${repo}`, private: true, permissions: { push: true }, pushed_at: new Date(clock).toISOString()
      }]);
    }
    // A GitHub App sign-in lists what the app is installed on, as GitHub does:
    // the installations, then each one's repositories with the user's access.
    if (method === "GET" && route === "/user/installations") {
      return json(res, 200, { total_count: 1, installations: [{ id: 1, app_slug: "texbranch-test",
        account: { login: owner }, repository_selection: "selected" }] });
    }
    if (method === "GET" && route === "/user/installations/1/repositories") {
      return json(res, 200, Number(url.searchParams.get("page") || 1) > 1 ? { total_count: 1, repositories: [] } : {
        total_count: 1, repositories: [{ full_name: `${owner}/${repo}`, private: true, permissions: { push: true },
          pushed_at: new Date(clock).toISOString() }] });
    }
    // The projects page's one query (GitHubHost.listBranches): every ref under
    // refs/heads/ with its head commit, in one page. The query's text is not
    // read; its answer is shaped as GitHub's.
    if (method === "POST" && route === "/graphql") {
      const asked = await body(req);
      // The project lane's save (GitHubHost.commitOnBranch): the changes
      // applied onto the head's tree, as GitHub does, with the head the
      // caller read as the compare-and-swap. GitHub answers its refusals
      // with a 200 and `errors`: STALE_DATA for a head that moved, NOT_FOUND
      // for a deletion of a path the head lacks.
      if (/createCommitOnBranch/.test(asked.query || "")) {
        const input = asked.variables.input;
        const fault = graphqlFaults.shift() ?? null;
        if (typeof fault === "function") await fault();
        if (fault === "failed") return fail(res, 502, "Server Error");
        if (fault === "forbidden") {
          return json(res, 200, { data: { createCommitOnBranch: null }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
        }
        const name = `heads/${input.branch.branchName}`;
        const refused = (type, message) => json(res, 200, { data: { createCommitOnBranch: null }, errors: [{ type, message }] });
        if (hold.ms && name === hold.name) {
          hold.open++;
          try { await new Promise((resolve) => setTimeout(resolve, hold.ms)); } finally { hold.open--; }
        }
        const head = refs.get(name);
        if (!head) return refused("NOT_FOUND", `Could not resolve to a Ref named '${input.branch.branchName}'`);
        if (head !== input.expectedHeadOid) return refused("STALE_DATA", `Expected branch to point to "${input.expectedHeadOid}" but it did not.`);
        const entries = new Map(trees.get(commits.get(head).tree).map((e) => [e.path, e]));
        for (const { path: gone } of input.fileChanges.deletions || []) {
          if (!entries.has(gone)) return refused("NOT_FOUND", "A path was requested for deletion which does not exist as of commit oid");
          entries.delete(gone);
        }
        for (const { path: at, contents } of input.fileChanges.additions || []) {
          if (String(at).split("/").some((part) => part === "" || part === "." || part === ".." || /^\.git[. ]*$/i.test(part))) {
            return refused("UNPROCESSABLE", "A path contains a malformed path component");
          }
          const bytes = Buffer.from(contents, "base64");
          const id = gitBlobId(bytes);
          blobs.set(id, bytes);
          entries.set(at, { path: at, sha: id, size: bytes.length });
        }
        const list = [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
        const tree = treeId(list);
        trees.set(tree, list);
        clock += 1000;
        const date = new Date(clock).toISOString();
        const message = input.message.body ? `${input.message.headline}\n\n${input.message.body}` : input.message.headline;
        const id = sha1(JSON.stringify([message, tree, [head], date]));
        commits.set(id, { tree, parents: [head], message, date, author });
        refs.set(name, id);
        if (name === "heads/main") followMain();
        if (fault === "lost") return fail(res, 502, "Server Error");
        return json(res, 200, { data: { createCommitOnBranch: { commit: { oid: id } } } });
      }
      const nodes = [...refs].filter(([name]) => name.startsWith("heads/")).map(([name, sha]) => ({
        name: name.slice("heads/".length),
        target: {
          oid: sha, committedDate: commits.get(sha).date,
          messageHeadline: commits.get(sha).message.split("\n")[0],
          author: { name: login, user: { login } }
        }
      }));
      return json(res, 200, { data: { repository: {
        defaultBranchRef: refs.has("heads/main") ? { name: "main" } : null,
        refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes }
      } } });
    }
    if (method === "GET" && route === "/user/repository_invitations") {
      return json(res, 200, toMe.map((i) => ({ id: i.id, repository: { full_name: i.repo }, inviter: { login: i.from },
        created_at: new Date(clock).toISOString() })));
    }
    let m0;
    if ((m0 = route.match(/^\/user\/repository_invitations\/(\d+)$/)) && (method === "PATCH" || method === "DELETE")) {
      const at = toMe.findIndex((i) => String(i.id) === m0[1]);
      if (at < 0) return fail(res, 404, "Not Found");
      toMe[at].answer = method === "PATCH" ? "accepted" : "declined";
      toMe.splice(at, 1);
      return noContent(res);
    }
    if (!route.startsWith(`${prefix}/`)) return fail(res, 404, "Not Found");
    const rest = route.slice(prefix.length);
    let m;

    if (method === "GET" && rest === "/collaborators") {
      return json(res, 200, [...collaborators].map(([who, role]) => ({ login: who, avatar_url: "",
        permissions: { admin: role === "admin", maintain: false, push: true, triage: true, pull: true } })));
    }
    if ((m = rest.match(/^\/collaborators\/([^/]+)$/))) {
      const who = decodeURIComponent(m[1]);
      if (method === "PUT") {
        if (who === "nobody-here") return fail(res, 404, "Not Found");
        if (collaborators.has(who) || invitations.some((i) => i.login === who)) return noContent(res);
        const invitation = { id: nextInvitation++, login: who };
        invitations.push(invitation);
        return json(res, 201, { id: invitation.id, invitee: { login: who }, permissions: "write" });
      }
      if (method === "DELETE") { collaborators.delete(who); return noContent(res); }
    }
    if (method === "GET" && rest === "/invitations") {
      return json(res, 200, invitations.map((i) => ({ id: i.id, invitee: { login: i.login, avatar_url: "" }, permissions: "write" })));
    }
    if (method === "DELETE" && (m = rest.match(/^\/invitations\/(\d+)$/))) {
      const at = invitations.findIndex((i) => String(i.id) === m[1]);
      if (at >= 0) invitations.splice(at, 1);
      return noContent(res);
    }
    if (method === "GET" && (m = rest.match(/^\/git\/ref\/(heads\/.+)$/))) {
      const name = decodeURIComponent(m[1]);
      if (!refs.has(name)) return fail(res, 404, "Not Found");
      return json(res, 200, { ref: `refs/${name}`, object: { sha: refs.get(name), type: "commit" } });
    }
    if (method === "GET" && (m = rest.match(/^\/git\/commits\/([0-9a-f]{40})$/))) {
      const c = commits.get(m[1]);
      if (!c) return fail(res, 404, "Not Found");
      return json(res, 200, {
        sha: m[1], message: c.message, tree: { sha: c.tree },
        parents: c.parents.map((sha) => ({ sha })), committer: { date: c.date },
        author: { name: c.author || login, date: c.date }
      });
    }
    // Every head whose name starts with the prefix, with an ETag; asked with
    // that ETag and nothing moved, GitHub answers 304 and no body.
    if (method === "GET" && (m = rest.match(/^\/git\/matching-refs\/(heads\/.*)$/))) {
      const want = decodeURIComponent(m[1]);
      const list = [...refs].filter(([name]) => name.startsWith(want)).sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, sha]) => ({ ref: `refs/${name}`, object: { sha, type: "commit" } }));
      const etag = `W/"${sha1(JSON.stringify(list))}"`;
      if (req.headers["if-none-match"] === etag) {
        notModified++;
        res.writeHead(304, { etag, "cache-control": "no-store" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", etag });
      res.end(JSON.stringify(list));
      return;
    }
    // Without ?recursive, one level, as GitHub lists it: a folder is an
    // entry of type "tree" whose id lists what is under it.
    if (method === "GET" && (m = rest.match(/^\/git\/trees\/([0-9a-f]{40})$/)) && !url.searchParams.has("recursive")) {
      const t = trees.get(m[1]);
      if (!t) return fail(res, 404, "Not Found");
      const level = new Map();
      for (const e of t) {
        const slash = e.path.indexOf("/");
        if (slash < 0) { level.set(e.path, { path: e.path, mode: "100644", type: "blob", sha: e.sha, size: e.size }); continue; }
        const name = e.path.slice(0, slash);
        if (!level.has(name)) level.set(name, { path: name, mode: "040000", type: "tree", entries: [] });
        level.get(name).entries.push({ ...e, path: e.path.slice(slash + 1) });
      }
      const out = [...level.values()].map((entry) => {
        if (entry.type !== "tree") return entry;
        const id = treeId(entry.entries);
        trees.set(id, entry.entries);
        return { path: entry.path, mode: entry.mode, type: "tree", sha: id };
      });
      return json(res, 200, { sha: m[1], truncated: false, tree: out });
    }
    if (method === "GET" && (m = rest.match(/^\/git\/trees\/([0-9a-f]{40})$/))) {
      const t = trees.get(m[1]);
      if (!t) return fail(res, 404, "Not Found");
      return json(res, 200, {
        sha: m[1], truncated: false,
        tree: t.map((e) => ({ path: e.path, mode: "100644", type: "blob", sha: e.sha, size: e.size }))
      });
    }
    if (method === "GET" && (m = rest.match(/^\/git\/blobs\/([0-9a-f]{40})$/))) {
      const b = blobs.get(m[1]);
      if (!b) return fail(res, 404, "Not Found");
      if (/vnd\.github\.raw/.test(req.headers.accept || "")) {
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
        res.end(b);
        return;
      }
      return json(res, 200, { sha: m[1], size: b.length, encoding: "base64", content: b.toString("base64") });
    }
    if (method === "GET" && rest === "/commits") {
      const start = refs.get(`heads/${url.searchParams.get("sha")}`) || null;
      if (!start) return fail(res, 404, "Not Found");
      const perPage = Number(url.searchParams.get("per_page") || 30);
      const page = Number(url.searchParams.get("page") || 1);
      const chain = [];
      for (let id = start; id && chain.length < perPage * page; id = commits.get(id).parents[0]) chain.push(id);
      return json(res, 200, chain.slice(perPage * (page - 1), perPage * page).map((id) => ({
        sha: id, commit: { message: commits.get(id).message, committer: { date: commits.get(id).date },
          author: { name: commits.get(id).author || login } }
      })));
    }

    if (method === "POST" && rest === "/git/blobs") {
      const { content, encoding } = await body(req);
      const bytes = Buffer.from(content || "", encoding === "base64" ? "base64" : "utf8");
      const id = gitBlobId(bytes);
      blobs.set(id, bytes);
      return json(res, 201, { sha: id });
    }
    if (method === "POST" && rest === "/git/trees") {
      const { tree, base_tree: base } = await body(req);
      const entries = new Map();
      if (base) {
        if (!trees.has(base)) return fail(res, 422, "base_tree does not exist");
        for (const e of trees.get(base)) entries.set(e.path, e);
      }
      for (const e of tree || []) {
        // GitHub refuses the whole tree for one such component, naming no path.
        if (String(e.path).split("/").some((part) => part === "" || part === "." || part === ".." ||
            /^\.git[. ]*$/i.test(part))) {
          return fail(res, 422, "tree.path contains a malformed path component");
        }
        if (e.sha === null) { entries.delete(e.path); continue; }
        if (typeof e.content === "string") {
          const bytes = Buffer.from(e.content, "utf8");
          const id = gitBlobId(bytes);
          blobs.set(id, bytes);
          entries.set(e.path, { path: e.path, sha: id, size: bytes.length });
          continue;
        }
        if (!blobs.has(e.sha)) return fail(res, 422, `tree.sha ${e.sha} is not a valid blob`);
        entries.set(e.path, { path: e.path, sha: e.sha, size: blobs.get(e.sha).length });
      }
      const list = [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
      const id = treeId(list);
      trees.set(id, list);
      return json(res, 201, { sha: id });
    }
    if (method === "POST" && rest === "/git/commits") {
      const { message, tree, parents = [] } = await body(req);
      if (!trees.has(tree)) return fail(res, 422, "tree does not exist");
      for (const p of parents) if (!commits.has(p)) return fail(res, 422, "parent does not exist");
      clock += 1000;
      const date = new Date(clock).toISOString();
      const id = sha1(JSON.stringify([message, tree, parents, date]));
      commits.set(id, { tree, parents, message, date, author });
      return json(res, 201, { sha: id, tree: { sha: tree } });
    }
    if (method === "POST" && rest === "/git/refs") {
      const { ref, sha } = await body(req);
      const name = String(ref).replace(/^refs\//, "");
      if (refs.has(name)) return fail(res, 422, "Reference already exists");
      if (!commits.has(sha)) return fail(res, 422, "Object does not exist");
      refs.set(name, sha);
      return json(res, 201, { ref, object: { sha } });
    }
    if (method === "PATCH" && (m = rest.match(/^\/git\/refs\/(heads\/.+)$/))) {
      const name = decodeURIComponent(m[1]);
      const { sha, force } = await body(req);
      if (hold.ms && name === hold.name) {
        hold.open++;
        try { await new Promise((resolve) => setTimeout(resolve, hold.ms)); } finally { hold.open--; }
      }
      if (!refs.has(name)) return fail(res, 422, "Reference does not exist");
      if (!commits.has(sha)) return fail(res, 422, "Object does not exist");
      if (!force && !isAncestor(refs.get(name), sha)) return fail(res, 422, "Update is not a fast forward");
      refs.set(name, sha);
      if (name === "heads/main") followMain();
      return json(res, 200, { ref: `refs/${name}`, object: { sha } });
    }
    if (method === "DELETE" && (m = rest.match(/^\/git\/refs\/(heads\/.+)$/))) {
      const name = decodeURIComponent(m[1]);
      if (!refs.delete(name)) return fail(res, 422, "Reference does not exist");
      res.writeHead(204); res.end(); return;
    }

    // --- Actions ---------------------------------------------------------
    // A branch's top folder, as the contents API lists it with ?ref=: how
    // the page reads a GitHub build's outputs from <branch>-pdf. The ref
    // may be a commit id, as on GitHub: the page reads a head it has just
    // seen by its id.
    if (method === "GET" && (rest === "/contents" || rest === "/contents/") && url.searchParams.has("ref")) {
      const asked = url.searchParams.get("ref");
      const head = refs.get(`heads/${asked}`) || (commits.has(asked) ? asked : null);
      if (!head) return fail(res, 404, "No commit found for the ref");
      const listing = new Map();
      for (const e of trees.get(commits.get(head).tree)) {
        const [first, ...more] = e.path.split("/");
        if (!listing.has(first)) {
          listing.set(first, more.length
            ? { type: "dir", name: first, path: first, sha: "", size: 0 }
            : { type: "file", name: first, path: first, sha: e.sha, size: e.size ?? 0 });
        }
      }
      return json(res, 200, [...listing.values()]);
    }
    if ((m = rest.match(/^\/contents\/(.+)$/))) {
      const file = decodeURIComponent(m[1]);
      if (method === "GET") {
        if (!contents.has(file)) return fail(res, 404, "Not Found");
        const bytes = contents.get(file);
        return json(res, 200, { path: file, sha: gitBlobId(bytes), encoding: "base64", content: bytes.toString("base64") });
      }
      if (method === "PUT") {
        const { content, sha, message = "contents" } = await body(req);
        if (contents.has(file) && sha !== gitBlobId(contents.get(file))) return fail(res, 409, `${file} does not match ${sha}`);
        const bytes = Buffer.from(content || "", "base64");
        contents.set(file, bytes);
        commitToMain(message, [[file, bytes]]);
        return json(res, contents.size ? 200 : 201, { content: { path: file, sha: gitBlobId(bytes) } });
      }
    }
    if (method === "POST" && (m = rest.match(/^\/actions\/workflows\/([^/]+)\/dispatches$/))) {
      const { ref, inputs = {}, return_run_details: details } = await body(req);
      if (!contents.has(`.github/workflows/${m[1]}`)) return fail(res, 404, "Not Found");
      // The workflow's concurrency group: a newer build of a branch cancels the one running.
      for (const r of runs) {
        if (r.inputs.branch === inputs.branch && r.status !== "completed") { r.status = "completed"; r.conclusion = "cancelled"; }
      }
      const run = { id: 9000 + runs.length, ref, inputs, status: "queued", conclusion: null,
        html_url: `https://github.com/${owner}/${repo}/actions/runs/${9000 + runs.length}`,
        display_title: `${m[1] === "rrd-compile.yml" ? "rrd" : "tex"} compile ${inputs.build || ""}`, created_at: new Date().toISOString() };
      runs.push(run);
      setTimeout(() => { if (run.status === "queued") run.status = "in_progress"; }, 1000);
      setTimeout(() => {
        if (run.status === "completed") return;
        try { land(run); run.conclusion = "success"; } catch { run.conclusion = "failure"; }
        run.status = "completed";
      }, 2500);
      if (details) return json(res, 200, { workflow_run_id: run.id, run_url: run.html_url, html_url: run.html_url });
      res.writeHead(204); res.end(); return;
    }
    if (method === "GET" && /^\/actions\/workflows\/[^/]+\/runs$/.test(rest)) {
      return json(res, 200, { total_count: runs.length, workflow_runs: [...runs].reverse() });
    }
    if ((m = rest.match(/^\/actions\/runs\/(\d+)(\/cancel|\/jobs)?$/))) {
      const run = runs.find((r) => r.id === Number(m[1]));
      if (!run) return fail(res, 404, "Not Found");
      if (method === "POST" && m[2] === "/cancel") {
        if (run.status !== "completed") { run.status = "completed"; run.conclusion = "cancelled"; }
        return json(res, 202, {});
      }
      // The workflow's compile job; the rest of the run is no concern of the page's.
      if (method === "GET" && m[2] === "/jobs") {
        return json(res, 200, { total_count: run.status === "queued" ? 0 : 1, jobs: run.status === "queued" ? [] : [{
          name: "compile", status: run.status, conclusion: run.conclusion, html_url: `${run.html_url}/job/1`
        }] });
      }
      if (method === "GET" && !m[2]) return json(res, 200, run);
    }
    return fail(res, 404, `not modelled: ${method} ${rest}`);
  }

  /** The runner's work, as tex-compile.yml does it, minus the TeX. */
  function land(run) {
    const { branch, main, compiler, build } = run.inputs;
    const source = snapshot(branch);
    const text = source && source.read(`project/${main}`);
    if (!text) throw new Error(`no project/${main} on ${branch}`);
    builds.push({ inputs: run.inputs, text: text.toString("utf8") });
    const job = main.replace(/\.tex$/, "");
    const pdf = tinyPdf(`GitHub build ${build}`);
    const log = `This is pdfTeX, Version 3.141592653-2.6-1.40.29 (TeX Live 2026) (fake runner)\n` +
      `(./${main}\n)\nOutput written on ${job}.pdf (1 page, ${pdf.length} bytes).\nTranscript written on ${job}.log.\n`;
    // The image as the workflow records a tree from the Actions cache
    // (`$(image) from the Actions cache`), the page's pin in it.
    const record = { build, branch, commit: source.head, main, compiler, image: `texlive/texlive:${run.inputs.image} from the Actions cache`,
      source: "cache", cache: "hit", xref: [],
      texlive: "TeX Live (https://tug.org/texlive) version 2026", engine: "pdfTeX (fake runner)",
      latexmk: 0, pdf: true, halt: run.inputs.halt === "1", ms: { checkout: 900, pull: 400, compile: 700, job: 2100 } };
    const files = [
      ["build.json", Buffer.from(JSON.stringify(record, null, 2))],
      [`${job}.pdf`, pdf],
      [`${job}.log`, Buffer.from(log)],
      ["latexmk.txt", Buffer.from(`Rc files read:\nLatexmk: applying rule '${compiler}'...\n`)]
    ];
    const list = files.map(([path, bytes]) => {
      const id = gitBlobId(bytes);
      blobs.set(id, bytes);
      return { path, sha: id, size: bytes.length };
    }).sort((a, b) => (a.path < b.path ? -1 : 1));
    const tree = treeId(list);
    trees.set(tree, list);
    clock += 1000;
    const date = new Date(clock).toISOString();
    const message = `build: ${main} (${compiler}) from ${source.head}`;
    const id = sha1(JSON.stringify([message, tree, [], date]));
    commits.set(id, { tree, parents: [], message, date });
    refs.set(`heads/${branch}-pdf`, id);
  }

  function isAncestor(ancestor, of) {
    const seen = new Set();
    const queue = [of];
    while (queue.length) {
      const id = queue.shift();
      if (id === ancestor) return true;
      if (seen.has(id) || !commits.has(id)) continue;
      seen.add(id);
      queue.push(...commits.get(id).parents);
    }
    return false;
  }

  /** What a branch holds now: its head, its tree's paths, and its commit messages. */
  function snapshot(branch) {
    const head = refs.get(`heads/${branch}`) || null;
    if (!head) return null;
    const messages = [];
    for (let id = head; id; id = commits.get(id).parents[0]) messages.push(commits.get(id).message);
    const tree = trees.get(commits.get(head).tree);
    return {
      head, messages,
      paths: tree.map((e) => e.path),
      read: (path) => {
        const entry = tree.find((e) => e.path === path);
        return entry ? blobs.get(entry.sha) : null;
      }
    };
  }

  /**
   * Keep every update of `branch`'s ref open for `ms` before answering it
   * (0 stops); `held()` is how many are open now. Only that ref: the lease's
   * renewals still answer at once.
   */
  function holdRef(branch, ms) {
    hold.name = `heads/${branch}`;
    hold.ms = ms;
  }

  /** An invitation to this account, as another user's repository sends one. */
  function inviteMe({ repo: to, from }) {
    const invitation = { id: nextInvitation++, repo: to, from };
    toMe.push(invitation);
    return invitation;
  }

  /** Commits from now on are by `name` (another person editing); null is the signed-in login again. */
  function actAs(name) { author = name || login; }

  return { handle, snapshot, log, owner, repo, holdRef, graphqlFaults, held: () => hold.open, contents, runs, builds, created, seedMain, mainHead,
    collaborators, invitations, inviteMe, actAs, notModified: () => notModified };
}

/** A one-page PDF that says `text`, with a correct cross-reference table. */
function tinyPdf(text) {
  const content = `BT /F1 24 Tf 72 700 Td (${String(text).replace(/[()\\]/g, "")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
