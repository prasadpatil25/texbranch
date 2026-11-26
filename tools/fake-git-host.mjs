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
// Not modelled: eventual consistency (the suites' `staleReads` do that), rate
// limits, the contents API's empty-repository seed. State lives for the life
// of the process; `snapshot()` lets a driver look at it. Latency is modelled
// in one place, on demand: `holdRef()` keeps a branch's ref updates open for
// a while, so a driver can act while a commit is still out.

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
  let clock = Date.UTC(2026, 9, 19, 9, 0, 0);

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
      return json(res, 200, { full_name: `${owner}/${repo}`, private: true, permissions: { push: true }, default_branch: "main" });
    }
    if (method === "GET" && route === "/user/repos") {
      return json(res, 200, Number(url.searchParams.get("page") || 1) > 1 ? [] : [{
        full_name: `${owner}/${repo}`, private: true, permissions: { push: true }, pushed_at: new Date(clock).toISOString()
      }]);
    }
    // The projects page's one query (GitHubHost.listBranches): every ref under
    // refs/heads/ with its head commit, in one page. The query's text is not
    // read; its answer is shaped as GitHub's.
    if (method === "POST" && route === "/graphql") {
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
    if (!route.startsWith(`${prefix}/`)) return fail(res, 404, "Not Found");
    const rest = route.slice(prefix.length);
    let m;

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
        parents: c.parents.map((sha) => ({ sha })), committer: { date: c.date }
      });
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
        sha: id, commit: { message: commits.get(id).message, committer: { date: commits.get(id).date } }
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
      commits.set(id, { tree, parents, message, date });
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
      return json(res, 200, { ref: `refs/${name}`, object: { sha } });
    }
    if (method === "DELETE" && (m = rest.match(/^\/git\/refs\/(heads\/.+)$/))) {
      const name = decodeURIComponent(m[1]);
      if (!refs.delete(name)) return fail(res, 422, "Reference does not exist");
      res.writeHead(204); res.end(); return;
    }
    return fail(res, 404, `not modelled: ${method} ${rest}`);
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

  return { handle, snapshot, log, owner, repo, holdRef, held: () => hold.open };
}
