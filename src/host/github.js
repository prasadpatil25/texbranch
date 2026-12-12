// GitHub: the only host of the three with low-level git object writes, and
// consequently the most expensive for this workload.
//
// A commit costs N+3 requests: one blob per new object, then a tree, a commit,
// and a reference update. The measured loop's commit was eight requests and
// 5.1 seconds (traces/loop-github.json). Compaction of a 94%-full 256 MB machine
// needs 948 requests, 6.3 minutes at the 150 a minute the client paces to
// against 3.0 minutes of bandwidth (traces/occupancy.json), so it is the one
// workload here that a rate limit actually bounds.
//
// What GitHub gives in return is the two capabilities the batch-commit hosts
// lack: parentless commits, which compaction needs, and fast-forward-only
// reference updates, which are a real compare-and-swap. A stale parent is
// rejected with 422 every time.
//
// The tree below is built from exactly the files given, with no base_tree:
// replacement, not a merge. That is a capability of its own (`replaceTree` in
// adapter.js) because a caller sharing the branch with another lane must list
// that lane's paths too, and a caller that forgot to cost the branch its
// manifest -- measured on a real branch, where a project commit listing only
// project files left a branch that could not boot.

import { Host, toBase64, visibilityOf } from "./adapter.js";

/** Tree entries per create-tree request; larger trees are chained through base_tree. */
const TREE_BATCH = 1000;
/** The batch is halved on a 5xx, down to this. */
const TREE_BATCH_MIN = 50;

/**
 * A large upload that may go as a chain of GraphQL commits (_commitInParts()):
 * from this many bytes, in commits of at most PART_BYTES. Below it the git
 * data API's blobs, eight at a time, are as fast or faster: the governor lets
 * a burst of twenty through at once, five megabytes of chunks, and only past
 * it does its 150 a minute bound the upload, where a commit of sixteen chunks
 * is one request. Measured on rrd-sandbox (src/analysis/sync-speed.mjs,
 * RATES=150, 2026-12-12), the machine's whole sync of 160 random chunks
 * (42 MB), three rounds in alternating order: 41.9-45.7 s as a chain of
 * eleven 4 MB commits against 64.2-64.7 s as blobs, 14 requests against
 * 167, nothing refused and no answer lost. 480 chunks (126 MB), two runs:
 * 166.8 and 125.2 s as a chain of 31 commits against 307.7 and 342.2 s as
 * blobs (the governor halving its concurrency 5 and 3 times on GitHub's
 * latency), 38 and 34 requests against 488 and 489; the first run asked
 * four parts again and landed whole. A 4 MB commit is the size the
 * project lane measured as safe (10 MB went through, 25 MB timed out).
 */
export const PARTS_FROM_BYTES = 8 * 1024 * 1024;
export const PART_BYTES = 4 * 1024 * 1024;
/** Reads of the head, a second apart, after a part's answer was lost: GitHub's ref reads lag its writes. */
const SETTLE_READS = 5;

export class GitHubHost extends Host {
  static get defaultEndpoint() { return "https://api.github.com"; }

  static get capabilities() {
    return {
      orphanCommit: true,
      casRef: true,
      batchCommit: false,
      replaceTree: true,
      maxBodyBytes: 100 * 1024 * 1024
    };
  }

  /**
   * One blob per new object, then the tree (in batches past TREE_BATCH
   * entries), a commit and a reference update. The tree term is what the
   * portability comparison counts as one; it stays one for every machine
   * that section measured.
   */
  static requestsPerCommit(fileCount) {
    return fileCount + Math.max(1, Math.ceil(fileCount / TREE_BATCH)) + 2;
  }

  authHeaders() {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
  }

  base(suffix = "") {
    return `/repos/${this.owner}/${this.repo}${suffix}`;
  }

  /** A branch name in a path: each segment encoded, the slashes kept, since refs nest. */
  static refPath(branch) {
    return String(branch).split("/").map(encodeURIComponent).join("/");
  }

  async validate() {
    const user = await this.request("GET", "/user");
    const repo = await this.request("GET", this.base());
    return {
      login: user.login,
      name: user.name || "",
      private: !!repo.private,
      visibility: visibilityOf(repo),
      canWrite: !!(repo.permissions && repo.permissions.push)
    };
  }

  async resolveRef(branch) {
    try {
      const ref = await this.request("GET", this.base(`/git/ref/heads/${GitHubHost.refPath(branch)}`));
      const commit = await this.request("GET", this.base(`/git/commits/${ref.object.sha}`));
      return { commit: ref.object.sha, tree: commit.tree.sha, message: commit.message,
        author: (commit.author && commit.author.name) || "", when: (commit.committer && commit.committer.date) || null };
    } catch (err) {
      // A branch that is not there is a 404. A repository with nothing in it at
      // all is a 409, "Git Repository is empty" -- which is the state every
      // repository starts in, and therefore the state the first publish to one
      // meets. Both mean the same thing to a caller: there is no previous commit
      // to build on.
      if (err.status === 404 || err.status === 409) return null;
      throw err;
    }
  }

  /**
   * The heads whose names start with `prefix` -- a project's branch and its
   * helper refs, `<branch>-review` among them -- as name -> commit id, in one
   * request where resolveRef() is two a ref. Asked again with the last
   * answer's ETag (conditionalGet()), refs that have not moved cost a 304,
   * which GitHub's rate limit does not count: what the editor's 30-second
   * checks ask almost every time. `changed` is false for a 304.
   * @returns {Promise<{heads: Map<string, string>, changed: boolean}>}
   */
  async headsWithPrefix(prefix) {
    const path = this.base(`/git/matching-refs/heads/${GitHubHost.refPath(prefix)}`);
    this._watched ??= new Map();
    const last = this._watched.get(path) || null;
    const answer = await this.conditionalGet(path, last && last.etag);
    if (answer.notModified && last) return { heads: new Map(last.heads), changed: false };
    const heads = new Map();
    for (const entry of answer.json || []) {
      if (entry && typeof entry.ref === "string" && entry.ref.startsWith("refs/heads/") && entry.object) {
        heads.set(entry.ref.slice("refs/heads/".length), entry.object.sha);
      }
    }
    if (answer.etag) this._watched.set(path, { etag: answer.etag, heads });
    return { heads: new Map(heads), changed: true };
  }

  /**
   * One level of a tree, folders included: `{ path, id, type }` with type
   * "blob" or "tree". The project lane asks the root for its project/
   * folder's id, one small request where the recursive read lists every
   * chunk object of the machine as well.
   */
  async readTreeLevel(treeSha) {
    const tree = await this.request("GET", this.base(`/git/trees/${treeSha}`));
    return (tree.tree || []).map((entry) => ({ path: entry.path, id: entry.sha, type: entry.type }));
  }

  async readCommit(id) {
    const commit = await this.request("GET", this.base(`/git/commits/${id}`));
    return {
      commit: id,
      tree: commit.tree.sha,
      parents: (commit.parents || []).map((p) => p.sha),
      message: commit.message
    };
  }

  async history(branch, { limit = 100 } = {}) {
    // The endpoint pages at 100. A bisect over a long history asks for more,
    // and answering with the first page alone would silently search a
    // truncated history.
    // The page size stays fixed: the service computes a page's offset from
    // per_page, so shrinking it for the last page re-read commits already
    // returned and skipped the ones asked for (a limit of 150 gave 100
    // distinct commits). The surplus of the last page is trimmed instead.
    const perPage = Math.min(100, limit);
    const out = [];
    for (let page = 1; out.length < limit; page++) {
      const list = await this.request(
        "GET", this.base(`/commits?sha=${encodeURIComponent(branch)}&per_page=${perPage}&page=${page}`)
      );
      for (const entry of list) {
        out.push({
          commit: entry.sha,
          message: (entry.commit && entry.commit.message) || "",
          when: entry.commit && entry.commit.committer && entry.commit.committer.date,
          author: (entry.commit && entry.commit.author && entry.commit.author.name) || (entry.author && entry.author.login) || ""
        });
      }
      if (list.length < perPage) break;
    }
    return out.slice(0, limit);
  }

  async createRef(ref, commit) {
    const created = await this.request("POST", this.base("/git/refs"), {
      body: { ref, sha: commit }
    });
    return created.ref || ref;
  }

  async createBranch(branch, commit) {
    await this.request("POST", this.base("/git/refs"), {
      body: { ref: `refs/heads/${branch}`, sha: commit }
    });
    return branch;
  }

  async deleteBranch(branch) {
    await this.request("DELETE", this.base(`/git/refs/heads/${GitHubHost.refPath(branch)}`));
    return branch;
  }

  /** The GraphQL endpoint beside this REST one (an Enterprise server's /api/v3 is /api/graphql). */
  get graphqlUrl() {
    return `${this.endpoint.replace(/\/v3\/?$/, "")}/graphql`;
  }

  /**
   * The REST branch list carries each head's sha and nothing about it, so a
   * list with times was a request a branch. GraphQL answers a hundred refs
   * with their head commits in one. A token GraphQL refuses (or a server
   * without it) falls back to the REST list, without times.
   */
  async listBranches() {
    try {
      return await this._listBranchesGraphql();
    } catch (err) {
      if (err.status !== 401 && err.status !== 403 && err.status !== 404 && !err.graphql) throw err;
    }
    const repo = await this.request("GET", this.base());
    const branches = [];
    for (let page = 1; page <= 20; page++) {
      const list = await this.request("GET", this.base(`/branches?per_page=100&page=${page}`));
      for (const b of list || []) {
        branches.push({ name: b.name, commit: b.commit && b.commit.sha, when: null, message: "", author: "" });
      }
      if (!list || list.length < 100) break;
    }
    return { defaultBranch: repo.default_branch || null, branches };
  }

  async _listBranchesGraphql() {
    const query = `query($owner: String!, $name: String!, $after: String) {
      repository(owner: $owner, name: $name) {
        defaultBranchRef { name }
        refs(refPrefix: "refs/heads/", first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { name target { oid ... on Commit { committedDate messageHeadline author { name user { login } } } } }
        }
      }
    }`;
    let defaultBranch = null;
    const branches = [];
    let after = null;
    for (let page = 0; page < 20; page++) {
      const answer = await this.request("POST", this.graphqlUrl, {
        body: { query, variables: { owner: this.owner, name: this.repo, after } }
      });
      // GraphQL answers its own errors with a 200.
      if (!answer || answer.errors || !answer.data || !answer.data.repository) {
        const err = new Error(`GraphQL: ${answer && answer.errors ? answer.errors.map((e) => e.message).join("; ") : "no repository in the answer"}`);
        err.graphql = true;
        throw err;
      }
      const repository = answer.data.repository;
      defaultBranch = repository.defaultBranchRef ? repository.defaultBranchRef.name : null;
      for (const node of repository.refs.nodes) {
        const t = node.target || {};
        const author = t.author || {};
        branches.push({
          name: node.name,
          commit: t.oid,
          when: t.committedDate || null,
          message: t.messageHeadline || "",
          author: (author.user && author.user.login) || author.name || ""
        });
      }
      if (!repository.refs.pageInfo.hasNextPage) break;
      after = repository.refs.pageInfo.endCursor;
    }
    return { defaultBranch, branches };
  }

  /**
   * One commit of file changes onto the branch's head, in one GraphQL request
   * (createCommitOnBranch), where the git data API takes a blob a file, a
   * tree, a commit and a ref update in a row. The changes are applied to the
   * head's tree, so the other lane's paths stay without being named, and
   * `expectedHead` is the compare-and-swap: a head that moved is refused with
   * a STALE_DATA error (in a 200 answer), marked `lostRace` as the REST ref
   * update's 422 is. Measured on github.com (rrd-sandbox, 2026-12-05): a
   * one-file save 1.0 s against REST's 3.4 s; the request is the files in
   * base64, and 25 MB of it timed out (504) where 10 MB went through, so a
   * caller keeps it to GRAPHQL_COMMIT_BYTES. It cannot make a branch or a
   * parentless commit; those stay REST's.
   * @param {{branch: string, expectedHead: string, message?: string,
   *   files?: Array<{path: string, bytes: Uint8Array, id?: string}>, removed?: string[]}} options
   * @returns {Promise<{commit: string, requests: number}>}
   */
  async commitOnBranch({ branch, expectedHead, message = "", files = [], removed = [] }) {
    const before = this.requestCount;
    const [headline, ...rest] = String(message || "commit").split("\n");
    const body = rest.join("\n").trim();
    const input = {
      branch: { repositoryNameWithOwner: `${this.owner}/${this.repo}`, branchName: branch },
      expectedHeadOid: expectedHead,
      message: body ? { headline, body } : { headline },
      fileChanges: {
        additions: files.map((file) => ({ path: file.path, contents: toBase64(file.bytes) })),
        deletions: removed.map((path) => ({ path }))
      }
    };
    const query = `mutation($input: CreateCommitOnBranchInput!) {
      createCommitOnBranch(input: $input) { commit { oid } }
    }`;
    const answer = await this.governed(() =>
      this.request("POST", this.graphqlUrl, { body: { query, variables: { input } } })
    );
    const made = answer && answer.data && answer.data.createCommitOnBranch;
    if (!made || !made.commit || answer.errors) {
      const errors = (answer && answer.errors) || [];
      const err = new Error(`GraphQL commit on ${branch}: ${errors.map((e) => e.message).join("; ") || "no commit in the answer"}`);
      err.graphql = true;
      err.types = errors.map((e) => e.type).filter(Boolean);
      // The head is not the one the caller read: someone moved first, or the
      // read lagged a write. The same answer as REST's refused fast-forward.
      if (err.types.includes("STALE_DATA") || errors.some((e) => /expected.*head|is at .* but expected/i.test(e.message || ""))) {
        err.lostRace = true;
      }
      throw err;
    }
    return { commit: made.commit.oid, requests: this.requestCount - before };
  }

  async account() {
    const user = await this.request("GET", "/user");
    return { login: user.login, name: user.name || "" };
  }

  /**
   * With `installed` (a GitHub App's user token): the repositories the app is
   * installed on, from its installations. `/user/repos` answers such a token
   * with every repository the user can reach, installed or not (measured on
   * github.com: 16 listed, the app installed on 1), and a repository the app
   * is not installed on refuses every request after it is picked.
   */
  async repositories({ limit = 300, installed = false } = {}) {
    if (installed) return this.installedRepositories({ limit });
    const out = [];
    for (let page = 1; out.length < limit; page++) {
      const list = await this.request("GET", `/user/repos?per_page=100&sort=pushed&page=${page}`);
      for (const r of list || []) {
        out.push({
          fullName: r.full_name,
          private: !!r.private,
          visibility: visibilityOf(r),
          canWrite: !!(r.permissions && r.permissions.push),
          when: r.pushed_at || r.updated_at || null
        });
      }
      if (!list || list.length < 100) break;
    }
    return out.slice(0, limit);
  }

  /**
   * A new repository of the signed-in user's, for one who has none: private
   * unless asked otherwise, and with a first commit (a README), since a
   * project's branch starts from an existing commit and GitHub
   * refuses most writes to a repository with no commits.
   * @returns {Promise<{fullName: string, private: boolean}>}
   */
  async createRepository({ name, private: isPrivate = true } = {}) {
    try {
      const r = await this.request("POST", "/user/repos", { body: {
        name, private: isPrivate, auto_init: true, description: "LaTeX projects, one branch each (TeXBranch)" } });
      return { fullName: r.full_name, private: !!r.private, visibility: visibilityOf(r) };
    } catch (err) {
      if (err.status === 422 || err.status === 409 || err.status === 400) {
        err.message = `a repository named ${name} could not be created: ${err.message.replace(/^\S+ \S+ -> /, "")}`;
      }
      throw err;
    }
  }

  // --- sharing (see src/host/adapter.js) -------------------------------------
  //
  // GitHub adds a collaborator by invitation, which they accept; the
  // permission choice exists only on an organization's repositories (a
  // personal repository's collaborators can always write), so none is sent.
  // Inviting needs admin rights on the repository, and a GitHub App's token
  // the Administration permission, which TeXBranch's app does not ask for:
  // it answers 403, and the page sends the user to accessPage().

  static get sharingFeatures() { return { email: false, invitations: true }; }

  async sharing() {
    const repo = await this.request("GET", this.base());
    const canManage = !!(repo.permissions && repo.permissions.admin);
    const owner = (repo.owner && repo.owner.login) || this.owner;
    let people = [];
    try {
      const list = await this.request("GET", this.base("/collaborators?affiliation=all&per_page=100"));
      people = (list || []).map((u) => ({
        id: u.login, login: u.login, avatar: u.avatar_url || "", pending: false,
        role: u.login === owner ? "owner" : roleOf(u.permissions)
      }));
    } catch (err) {
      // A token that may not list them (a GitHub App without the permission).
      if (err.status !== 403 && err.status !== 404) throw err;
    }
    if (!people.some((p) => p.login === owner)) people.unshift({ id: owner, login: owner, role: "owner", pending: false });
    if (canManage) {
      try {
        const invites = await this.request("GET", this.base("/invitations?per_page=100"));
        for (const i of invites || []) {
          const login = (i.invitee && i.invitee.login) || i.email || "someone";
          people.push({ id: String(i.id), login, avatar: (i.invitee && i.invitee.avatar_url) || "", role: "write", pending: true });
        }
      } catch (err) {
        if (err.status !== 403 && err.status !== 404) throw err;
      }
    }
    return { people, canManage, owner };
  }

  async invite(who) {
    const login = String(who || "").trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) {
      throw Object.assign(new Error(`${who} is not a GitHub username`), { status: 422 });
    }
    try {
      // 201 with the invitation; 204 when they already have access.
      const answer = await this.request("PUT", this.base(`/collaborators/${encodeURIComponent(login)}`), { body: {} });
      return { login, pending: !!answer };
    } catch (err) {
      if (err.status === 404) err.message = `there is no GitHub user named ${login}, or you cannot add people to ${this.owner}/${this.repo}`;
      throw err;
    }
  }

  async removeAccess(person) {
    if (person.pending) await this.request("DELETE", this.base(`/invitations/${encodeURIComponent(person.id)}`));
    else await this.request("DELETE", this.base(`/collaborators/${encodeURIComponent(person.login)}`));
  }

  async invitationsToMe() {
    const list = await this.request("GET", "/user/repository_invitations?per_page=100");
    return (list || []).map((i) => ({
      id: String(i.id), repo: i.repository && i.repository.full_name,
      from: (i.inviter && i.inviter.login) || "", when: i.created_at || null
    }));
  }

  async answerInvitation(id, accept) {
    await this.request(accept ? "PATCH" : "DELETE", `/user/repository_invitations/${encodeURIComponent(id)}`);
  }

  accessPage() { return `${this.webBase()}/${this.owner}/${this.repo}/settings/access`; }

  webBase() {
    return this.endpoint === GitHubHost.defaultEndpoint ? "https://github.com" : this.endpoint.replace(/\/api\/v3\/?$/, "");
  }

  /** The repositories a GitHub App's installations reach, with the user's access, newest first. */
  async installedRepositories({ limit = 300 } = {}) {
    const out = [];
    const listed = await this.request("GET", "/user/installations?per_page=100");
    for (const installation of (listed && listed.installations) || []) {
      for (let page = 1; out.length < limit; page++) {
        const answer = await this.request("GET", `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`);
        const list = (answer && answer.repositories) || [];
        for (const r of list) {
          out.push({
            fullName: r.full_name,
            private: !!r.private,
            visibility: visibilityOf(r),
            // The user's own access to it; the app's write access is a given.
            canWrite: !r.permissions || !!r.permissions.push,
            when: r.pushed_at || r.updated_at || null
          });
        }
        if (list.length < 100) break;
      }
    }
    return out.sort((x, y) => String(y.when || "").localeCompare(String(x.when || ""))).slice(0, limit);
  }

  async readTree(treeSha) {
    const tree = await this.request("GET", this.base(`/git/trees/${treeSha}?recursive=1`));
    // The endpoint caps a recursive listing at 100,000 entries or 7 MB and
    // says so with a flag. A listing missing entries would read as a machine
    // missing chunks, or as a commit with no manifest, silently.
    if (tree.truncated) {
      throw new Error(
        `the tree ${treeSha} is larger than the service will list in one call ` +
        `(${tree.tree.length} entries returned, truncated); this machine is beyond what the ` +
        `GitHub adapter can restore`
      );
    }
    return tree.tree
      .filter((entry) => entry.type === "blob")
      .map((entry) => ({ path: entry.path, id: entry.sha, size: entry.size || 0 }));
  }

  async readObject(id) {
    // The default media type returns base64 inside JSON and inflates a 65,536
    // byte blob to 90,615. Raw sends the bytes as they are. reads.mjs found it
    // buys no throughput eight-wide on 256 KB chunks (traces/reads-github.json),
    // but it moves a quarter fewer bytes and skips a decode, which matters on
    // private repositories where the CDN is unavailable and every read comes
    // through here.
    return this.request("GET", this.base(`/git/blobs/${id}`), {
      headers: { Accept: "application/vnd.github.raw" },
      binary: true
    });
  }

  /**
   * Commit, seeding the repository first if it has never had one.
   *
   * A repository with no commits at all refuses every write to the git data
   * API -- blobs included -- with 409 "Git Repository is empty". That is the
   * state every new repository starts in, so it is the state the first publish
   * to one meets, and telling somebody to go and add a README by hand is a poor
   * answer. The contents API does work on an empty repository, so one file goes
   * in that way and the ordinary path takes it from there.
   */
  async commit(options) {
    if (this._inParts(options)) return await this._commitInParts(options);
    try {
      return await this._commit(options);
    } catch (err) {
      if (err.status !== 409 || !/empty/i.test(err.message)) throw err;
      if (!options.files || !options.files.length) throw err;
      await this._seed(options.branch, options.files[0], options.message);
      const head = await this.resolveRef(options.branch);
      const result = await this._commit({
        ...options, parent: head ? head.commit : null, branchExists: !!head
      });
      // The seed is a commit too, and a caller counting requests should see it.
      return { ...result, requests: result.requests + 1, seeded: true };
    }
  }

  /**
   * Whether a commit goes as a chain of GraphQL commits: the caller says the
   * parent's tree already holds every path it carries without bytes
   * (`incremental`: the machine lane, whose tree is its chunk objects and
   * the project's files, which a commit applied onto the head keeps), the
   * branch exists, nothing is to be forced, GraphQL has not been refused this
   * session, and the bytes to send are past PARTS_FROM_BYTES.
   */
  _inParts({ incremental, parent, orphan, branchExists, files = [] }) {
    if (!incremental || !parent || orphan || branchExists === false) return false;
    if (this.graphqlCommits === false || typeof this.commitOnBranch !== "function") return false;
    const bytes = files.reduce((sum, f) => sum + (sends(f) ? f.bytes.length : 0), 0);
    return bytes >= (this.partsFromBytes ?? PARTS_FROM_BYTES);
  }

  /**
   * A large commit as a chain of GraphQL commits onto `parent`, each one
   * request carrying up to PART_BYTES of the files to send, the last one
   * carrying the rest, the last file (the machine's manifest) and the
   * removals. Until the last lands the branch's manifest is the one before,
   * whose objects are all still there: each part only adds. Each part names
   * the head the one before it made, so a writer that moves the branch in
   * between is refused at the next part, a lost race as the ref update's
   * 422 is, and the caller's conflict path decides; what landed of the chain
   * are objects no manifest names yet, which the next commit removes or uses.
   *
   * A part whose answer is lost (a 5xx, GitHub's 499, no answer at all) may
   * have landed. It is asked again on the same head: answered, it had not;
   * refused as stale, the head is read (a second apart while it still reads
   * as the old one) and the part has landed if the head's parent is the head
   * it was sent on and its message is the part's. Anything else GraphQL
   * refuses -- a token without it, a deletion the tree does not have -- sends
   * the rest the REST way from where the chain stands, its fast-forward
   * keeping it safe: the files the chain committed are carried by id.
   */
  async _commitInParts(options) {
    const { branch, message, files, removed = [], parent, onUpload = null, partMessage = null } = options;
    const before = this.requestCount;
    const last = files[files.length - 1];
    const additions = files.filter((f) => f !== last && sends(f));
    const limit = this.partBytes ?? PART_BYTES;
    const parts = [];
    for (const file of additions) {
      const part = parts[parts.length - 1];
      if (part && part.bytes + file.bytes.length <= limit) { part.files.push(file); part.bytes += file.bytes.length; }
      else parts.push({ files: [file], bytes: file.bytes.length });
    }
    // The last file (the manifest) and the removals go in the last commit, so
    // the branch never names an object it lacks; with room, the last part takes them.
    if (parts.length && parts[parts.length - 1].bytes + last.bytes.length <= limit) parts[parts.length - 1].files.push(last);
    else parts.push({ files: [last], bytes: last.bytes.length });
    const total = additions.length;
    const sent = new Set();
    let head = parent;
    if (onUpload) onUpload({ done: 0, total });
    for (let i = 0; i < parts.length; i++) {
      const final = i === parts.length - 1;
      const text = final ? message : partMessage ? partMessage(i + 1, parts.length) : `${message} (part ${i + 1} of ${parts.length})`;
      const request = {
        branch, expectedHead: head, message: text, files: parts[i].files,
        removed: final ? removed.map((r) => r.path) : []
      };
      let made;
      try {
        made = await this._part(request);
      } catch (err) {
        if (err.lostRace || err.name === "RateLimited" || !err.refused) throw err;
        // Refused outright: nothing of this part landed. A token or server
        // without GraphQL is not asked again this session.
        if (refusesGraphql(err)) this.graphqlCommits = false;
        const rest = await this._commit({
          ...options, parent: head,
          files: files.map((f) => (sent.has(f) ? { ...f, skipUpload: true, create: false } : f)),
          onUpload: onUpload && ((p) => onUpload({ done: sent.size + p.done, total: sent.size + p.total }))
        });
        return { ...rest, requests: this.requestCount - before, parts: i };
      }
      head = made;
      const had = sent.size;
      for (const file of parts[i].files) if (file !== last) sent.add(file);
      if (onUpload && sent.size > had) onUpload({ done: sent.size, total });
    }
    return { commit: head, requests: this.requestCount - before, parts: parts.length };
  }

  /** One part of a chain, sent again once if its answer was lost; returns the commit. Errors carry `refused` when nothing landed. */
  async _part(request) {
    try {
      return (await this.commitOnBranch(request)).commit;
    } catch (err) {
      if (err.lostRace || err.name === "RateLimited") throw err;
      if (!inDoubt(err)) { err.refused = true; throw err; }
    }
    try {
      return (await this.commitOnBranch(request)).commit;
    } catch (err) {
      if (err.name === "RateLimited") throw err;
      if (!err.lostRace) {
        // Lost twice: whether either landed is not known, and the caller's
        // in-doubt handling reads the branch at its next sync.
        if (inDoubt(err)) throw err;
        err.refused = true;
        throw err;
      }
      // Stale: the first one may be what moved the head.
      const landed = await this._landedOn(request);
      if (landed) return landed;
      throw err;
    }
  }

  /** The commit a lost answer made on `request.expectedHead`, if the head is it; null otherwise. */
  async _landedOn({ branch, expectedHead, message }) {
    for (let read = 0; read < SETTLE_READS; read++) {
      if (read) await new Promise((resolve) => setTimeout(resolve, this.settleMs ?? 1000));
      const ref = await this.resolveRef(branch);
      if (!ref) return null;
      if (ref.commit === expectedHead) continue;
      const commit = await this.request("GET", this.base(`/git/commits/${ref.commit}`));
      const parents = (commit.parents || []).map((p) => p.sha);
      return parents.length === 1 && parents[0] === expectedHead && commit.message === message ? ref.commit : null;
    }
    return null;
  }

  /** One file, through the API that works on a repository with no commits. */
  async _seed(branch, file, message) {
    // One encode per path segment: encodeURI leaves "#" and "?" alone, and the
    // contents API reads those as fragment and query -- a first file named
    // "#notes" would land somewhere else entirely.
    const encodedPath = file.path.split("/").map(encodeURIComponent).join("/");
    await this.governed(() =>
      this.request("PUT", this.base(`/contents/${encodedPath}`), {
        body: {
          message: `${message || "publish"} (first commit)`,
          content: toBase64(file.bytes),
          branch
        }
      })
    );
  }

  async _commit({ branch, message, files, removed = [], parent = null, orphan = false, branchExists, expectedHead = null, onUpload = null }) {
    const before = this.requestCount;
    const toUpload = files.filter((f) => !f.skipUpload);
    let uploaded = 0;
    if (onUpload) onUpload({ done: 0, total: toUpload.length });

    await this.governedAll(
      toUpload.map((file) => async () => {
        const result = await this.request("POST", this.base("/git/blobs"), {
          body: { content: toBase64(file.bytes), encoding: "base64" }, retryOn5xx: true
        });
        if (file.id && result.sha !== file.id) {
          throw new Error(
            `object id mismatch for ${file.path}: computed ${file.id}, server ${result.sha}`
          );
        }
        file.id = result.sha;
        if (onUpload) onUpload({ done: ++uploaded, total: toUpload.length });
        return result.sha;
      })
    );

    // One tree request for the usual sync. A machine with thousands of live
    // chunks exceeds what the endpoint answers in one call (a 502 at 2,460
    // entries, where 941 succeeded), so a large tree is built in batches,
    // each chained onto the previous through base_tree. That costs
    // ceil(n / TREE_BATCH) requests where the portability comparison counts
    // one; a 256 KB chunk machine reaches the second batch at 250 MB of live
    // disk, past every machine that comparison measured.
    const entries = files.map((f) => ({ path: f.path, mode: "100644", type: "blob", sha: f.id }));
    let tree = null;
    let batchSize = TREE_BATCH;
    for (let at = 0; at < entries.length;) {
      const batch = entries.slice(at, at + batchSize);
      const body = tree ? { base_tree: tree.sha, tree: batch } : { tree: batch };
      try {
        tree = await this.governed(() =>
          this.request("POST", this.base("/git/trees"), { body, retryOn5xx: true })
        );
        at += batch.length;
      } catch (err) {
        // A 502, or a 422 that says the request timed out and asks for the
        // tree to be built incrementally, is the endpoint timing out on the
        // batch, not refusing the entries: halve and go again, down to a floor.
        const timedOut = err.status >= 500
          || (err.status === 422 && /timed out|too large|incrementally/i.test(err.message || ""));
        if (timedOut && batchSize > TREE_BATCH_MIN) {
          batchSize = Math.max(TREE_BATCH_MIN, Math.floor(batchSize / 2));
          continue;
        }
        throw err;
      }
    }

    const commit = await this.governed(() =>
      this.request("POST", this.base("/git/commits"), {
        body: {
          message,
          tree: tree.sha,
          parents: orphan || !parent ? [] : [parent]
        },
        retryOn5xx: true
      })
    );

    // Whether the branch exists is already known to the caller, which resolved
    // the ref to obtain `parent`. Probing for it here would cost an extra
    // request per commit and make the cost N+4 rather than the N+3 the
    // portability comparison reports.
    const existing = branchExists !== undefined ? branchExists : parent !== null;
    if (existing) {
      // A parentless commit is not a fast-forward of anything, so compaction
      // has to force the move, and the refs API takes no expected value for a
      // forced update. Without a look first, a sync another writer landed
      // since the caller last read the branch was discarded without a word.
      // Re-reading it here narrows that to the gap between this request and
      // the next; it cannot close it, which the paper says.
      if (orphan && expectedHead) {
        const now = await this.resolveRef(branch);
        if (!now || now.commit !== expectedHead) {
          const err = new Error(
            `${branch} moved to ${now ? now.commit : "nothing"} since ${expectedHead}; ` +
            `a forced move would discard what landed there`
          );
          err.status = 409;
          err.moved = true;
          throw err;
        }
      }
      // force is correct only when deliberately discarding history. Otherwise
      // force:false gives fast-forward-only semantics, which is the
      // compare-and-swap P7 depends on: a rejection means someone moved first.
      try {
        await this.governed(() =>
          this.request("PATCH", this.base(`/git/refs/heads/${GitHubHost.refPath(branch)}`), {
            body: { sha: commit.sha, force: !!orphan }
          })
        );
      } catch (err) {
        // The service answers 422 to any validation failure. Here, with force
        // off and a commit created a moment ago on the parent the caller read,
        // the one check left to fail is that the branch still points there, so
        // a 422 is the refused fast-forward. Nowhere else in a commit is it.
        if (err.status === 422 && !orphan) err.lostRace = true;
        throw err;
      }
    } else {
      // A commit created a moment ago is sometimes not yet visible to the refs
      // endpoint, which then answers 422 "Object does not exist". That is
      // replication lag, not a refusal, and a short retry resolves it.
      for (let attempt = 1; ; attempt++) {
        try {
          await this.governed(() =>
            this.request("POST", this.base("/git/refs"), {
              body: { ref: `refs/heads/${branch}`, sha: commit.sha }
            })
          );
          break;
        } catch (err) {
          const lagging = err.status === 422 && /object does not exist/i.test(err.message || "");
          if (!lagging || attempt >= 5) throw err;
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
      }
    }

    return { commit: commit.sha, requests: this.requestCount - before };
  }

}

/** A file a commit sends the bytes of: one to upload, or one the tree is to get back. */
function sends(file) {
  return !file.skipUpload || !!file.create;
}

/** No answer, or one that does not say whether the request was applied: a 5xx, the 499 GitHub has sent. */
function inDoubt(err) {
  return !!err.network || err.status === 499 || err.status >= 500 || (!err.status && !err.graphql);
}

/** GraphQL itself refused for this token or server, not this commit. */
function refusesGraphql(err) {
  return [401, 403, 404].includes(err.status) || (err.types || []).some((t) => /FORBIDDEN|INSUFFICIENT_SCOPES/.test(t));
}

/** A collaborator's role, from GitHub's permissions on them. */
function roleOf(permissions = {}) {
  if (permissions.admin) return "admin";
  if (permissions.maintain || permissions.push) return "write";
  return "read";
}
