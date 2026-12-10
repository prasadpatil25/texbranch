// Forgejo and Gitea: no git object writes, one batch commit instead.
//
// Confirmed against Forgejo's own OpenAPI specification as served by Codeberg:
// /git/blobs, /git/trees, /git/commits and /git/refs are GET only. What exists is
// POST /repos/{owner}/{repo}/contents, "Modify multiple files in a repository",
// taking a files array of {operation, path, content, sha} and producing a single
// commit. A sync that costs N+4 requests on GitHub, N of them new chunks, costs one here.
//
// The catch is body size rather than request count. Every object travels inline,
// so a sync moving 1.8 MB becomes a request body of roughly 2.4 MB once base64
// encoded, and compaction of a populated machine would be hundreds of megabytes
// in one request. A sync over maxBodyBytes is split into several commits.
//
// Two capabilities are missing. There is no parentless commit, so compaction has
// to delete and recreate the branch rather than orphaning it. And there is no
// fast-forward-only reference update: the per-file sha check is optimistic
// concurrency on a path, not on the branch, so the compare-and-swap in P7 has no
// direct equivalent and multi-writer safety must be re-established differently.

import { Host, toBase64, fromBase64, visibilityOf } from "./adapter.js";
import { blobId } from "../core/objectid.js";

export class ForgejoHost extends Host {
  static get defaultEndpoint() { return "https://codeberg.org/api/v1"; }

  static get capabilities() {
    return {
      orphanCommit: false,
      // The contents API requires the blob sha on every update and refuses a
      // mismatch with 409 "sha does not match". The adapter sends the manifest's
      // previous blob id, every sync updates the manifest, so the lock on that
      // one file is a compare-and-swap on the machine, and unlike GitLab's it
      // cannot be omitted. Measured by src/analysis/cas-probe.mjs: both a plain
      // stale writer and one declaring the lock were refused. Two writers that
      // pass the check together are caught one step later: the API commits in
      // a scratch clone and pushes with the head it started from, and git's
      // ref lock refuses the second push, 403 PushRejected "cannot lock ref".
      // Measured by src/analysis/contention-probe.mjs on Codeberg.
      casRef: true,
      batchCommit: true,
      replaceTree: false,
      maxBodyBytes: 32 * 1024 * 1024
    };
  }

  authHeaders() {
    return { Authorization: `token ${this.token}`, Accept: "application/json" };
  }

  base(suffix = "") {
    return `/repos/${this.owner}/${this.repo}${suffix}`;
  }

  /** Repository metadata the commit path needs, fetched once. */
  async repository() {
    if (!this._repo) {
      const info = await this.request("GET", this.base());
      this._repo = {
        defaultBranch: info.default_branch || null,
        empty: !!info.empty,
        private: !!info.private,
        permissions: info.permissions
      };
    }
    return this._repo;
  }

  async validate() {
    const user = await this.request("GET", "/user");
    const repo = await this.request("GET", this.base());
    this._repo = {
      defaultBranch: repo.default_branch || null,
      empty: !!repo.empty,
      private: !!repo.private,
      permissions: repo.permissions
    };
    return {
      login: user.login,
      name: user.full_name || "",
      private: !!repo.private,
      visibility: visibilityOf(repo),
      canWrite: !!(repo.permissions && repo.permissions.push)
    };
  }

  async resolveRef(branch) {
    try {
      const info = await this.request("GET", this.base(`/branches/${branch}`));
      return { commit: info.commit.id, tree: info.commit.id, message: info.commit.message,
        author: (info.commit.author && (info.commit.author.name || info.commit.author.username)) || "",
        when: info.commit.timestamp || null };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async readCommit(id) {
    const commit = await this.request("GET", this.base(`/git/commits/${id}`));
    return {
      commit: id,
      tree: (commit.commit && commit.commit.tree && commit.commit.tree.sha) || id,
      parents: (commit.parents || []).map((p) => p.sha),
      message: (commit.commit && commit.commit.message) || ""
    };
  }

  async history(branch, { limit = 100 } = {}) {
    // Forgejo caps a page at its configured maximum, 50 by default, and an
    // instance may set it lower, in which case a page comes back short without
    // being the last. So paging stops on an empty page rather than a short
    // one, at the cost of one request at the end. Asking for the whole limit
    // in one request returned at most 50, and bisect asks for 200.
    const perPage = Math.min(50, limit);
    const out = [];
    for (let page = 1; out.length < limit; page++) {
      const list = await this.request(
        "GET", this.base(`/commits?sha=${encodeURIComponent(branch)}&limit=${perPage}&page=${page}`)
      );
      if (!list || !list.length) break;
      for (const entry of list) {
        out.push({
          commit: entry.sha,
          message: (entry.commit && entry.commit.message) || "",
          when: entry.commit && entry.commit.committer && entry.commit.committer.date,
          author: (entry.commit && entry.commit.author && entry.commit.author.name) || ""
        });
      }
    }
    return out.slice(0, limit);
  }

  async createRef(ref, commit) {
    const name = ref.replace(/^refs\/tags\//, "");
    const created = await this.request("POST", this.base("/tags"), {
      body: { tag_name: name, target: commit }
    });
    return created.name || name;
  }

  async createBranch(branch, commit) {
    // old_ref_name takes a commit; old_branch_name, the older spelling, does
    // not, and a fork starts from the commit this device was synced against.
    await this.request("POST", this.base("/branches"), {
      body: { new_branch_name: branch, old_ref_name: commit }
    });
    return branch;
  }

  async deleteBranch(branch) {
    await this.request("DELETE", this.base(`/branches/${encodeURIComponent(branch)}`));
    return branch;
  }

  /**
   * The branch list carries each head commit. Pages stop on an empty one, as
   * history() does: an instance's page maximum may be below what was asked.
   */
  async listBranches() {
    const branches = [];
    for (let page = 1; page <= 100; page++) {
      const list = await this.request("GET", this.base(`/branches?limit=50&page=${page}`));
      if (!list || !list.length) break;
      for (const b of list) {
        const c = b.commit || {};
        branches.push({
          name: b.name,
          commit: c.id,
          when: c.timestamp || null,
          message: (c.message || "").split("\n")[0],
          author: (c.author && (c.author.username || c.author.name)) || ""
        });
      }
    }
    return { defaultBranch: (await this.repository()).defaultBranch, branches };
  }

  async account() {
    const user = await this.request("GET", "/user");
    return { login: user.login, name: user.full_name || "" };
  }

  /**
   * A new repository of the signed-in user's, for one who has none: private
   * unless asked otherwise, and with a first commit (a README), since a
   * project's branch starts from an existing commit and Forgejo
   * refuses most writes to a repository with no commits.
   * @returns {Promise<{fullName: string, private: boolean}>}
   */
  async createRepository({ name, private: isPrivate = true } = {}) {
    try {
      const r = await this.request("POST", "/user/repos", { body: {
        name, private: isPrivate, auto_init: true, default_branch: "main", readme: "Default",
        description: "LaTeX projects, one branch each (TeXBranch)" } });
      return { fullName: r.full_name, private: !!r.private, visibility: visibilityOf(r) };
    } catch (err) {
      if (err.status === 422 || err.status === 409 || err.status === 400) {
        err.message = `a repository named ${name} could not be created: ${err.message.replace(/^\S+ \S+ -> /, "")}`;
      }
      throw err;
    }
  }

  async repositories({ limit = 300 } = {}) {
    const out = [];
    for (let page = 1; out.length < limit; page++) {
      const list = await this.request("GET", `/user/repos?limit=50&page=${page}`);
      if (!list || !list.length) break;
      for (const r of list) {
        out.push({
          fullName: r.full_name,
          private: !!r.private,
          visibility: visibilityOf(r),
          canWrite: !!(r.permissions && r.permissions.push),
          when: r.updated_at || null
        });
      }
    }
    return out.slice(0, limit);
  }

  // --- sharing (see src/host/adapter.js) -------------------------------------
  //
  // Forgejo (Codeberg) adds a collaborator at once, by username, with a
  // permission (write here). Its listing leaves out the owner and carries no
  // permission, which is one more request each; a repository is shared with
  // a handful of people.

  static get sharingFeatures() { return { email: false, invitations: false }; }

  async sharing() {
    const repo = await this.request("GET", this.base());
    const canManage = !!(repo.permissions && repo.permissions.admin);
    const owner = (repo.owner && repo.owner.login) || this.owner;
    const list = await this.request("GET", this.base("/collaborators?limit=50"));
    const people = await Promise.all((list || []).map(async (u) => {
      let role = "write";
      try {
        const p = await this.request("GET", this.base(`/collaborators/${encodeURIComponent(u.login)}/permission`));
        role = p.permission === "admin" || p.permission === "owner" ? "admin" : p.permission === "read" ? "read" : "write";
      } catch { /* the listing's default */ }
      return { id: u.login, login: u.login, name: u.full_name || "", avatar: u.avatar_url || "", role, pending: false };
    }));
    people.unshift({ id: owner, login: owner, avatar: (repo.owner && repo.owner.avatar_url) || "", role: "owner", pending: false });
    return { people, canManage, owner };
  }

  async invite(who) {
    const login = String(who || "").trim().replace(/^@/, "");
    try {
      await this.request("PUT", this.base(`/collaborators/${encodeURIComponent(login)}`), { body: { permission: "write" } });
    } catch (err) {
      if (err.status === 404 || err.status === 422) err.message = `there is no user named ${login}, or you cannot add people to ${this.owner}/${this.repo}`;
      throw err;
    }
    return { login, pending: false };
  }

  async removeAccess(person) {
    await this.request("DELETE", this.base(`/collaborators/${encodeURIComponent(person.login)}`));
  }

  accessPage() { return `${this.webBase()}/${this.owner}/${this.repo}/settings/collaboration`; }

  webPath(branch) { return `src/branch/${branch}`; }

  async readTree(treeIsh) {
    // The recursive listing comes in pages, a server setting deep (1,000
    // entries by default), and says how many entries the whole tree has. A
    // first page taken for the whole tree would read as a machine missing
    // objects, so every page is read; a listing cut short with no way to ask
    // for the rest is refused, as on GitHub.
    const entries = [];
    let firstOfLast = null;
    for (let page = 1; ; page++) {
      const tree = await this.request("GET", this.base(`/git/trees/${treeIsh}?recursive=true&page=${page}`));
      const got = tree.tree || [];
      const total = Number(tree.total_count);
      // A server that ignored the page would answer the same page again.
      const first = got.length ? got[0].path : null;
      const repeated = page > 1 && first !== null && first === firstOfLast;
      if (!repeated) entries.push(...got);
      firstOfLast = first;
      if (!tree.truncated || (Number.isFinite(total) && total > 0 && entries.length >= total)) break;
      if (got.length === 0 || repeated) {
        throw new Error(
          `the tree ${treeIsh} is larger than the service would list (${entries.length} entries, ` +
          `truncated, and the next page added nothing); this machine is beyond what the Forgejo ` +
          `adapter can restore`
        );
      }
    }
    return entries
      .filter((entry) => entry.type === "blob")
      .map((entry) => ({ path: entry.path, id: entry.sha, size: entry.size || 0 }));
  }

  async readObject(id) {
    // Forgejo's blob endpoint returns base64 in JSON with no raw media type, so
    // the 33% inflation is unavoidable here.
    const blob = await this.request("GET", this.base(`/git/blobs/${id}`));
    return fromBase64(blob.content);
  }

  async commit({ branch, message, files, removed = [], parent = null, orphan = false, branchExists, onUpload = null }) {
    const before = this.requestCount;

    if (orphan && !this.constructor.capabilities.orphanCommit) {
      throw new Error(
        "Forgejo cannot create a parentless commit. Compaction on this host must " +
        "delete and recreate the branch, which is not the same operation and loses " +
        "the atomicity the orphan commit provides."
      );
    }

    // See the note in the GitLab adapter: a batch commit inherits the previous
    // tree, so it is sent only the files that tree lacks, and the deletions
    // that keep it to the objects the next manifest names.
    const toCommit = files.filter((file) => (file.create !== undefined ? file.create : !file.skipUpload));

    const toOperation = (file) => ({
      operation: file.replaces ? "update" : "create",
      path: file.path,
      content: toBase64(file.bytes),
      // Unlike GitLab, this API does take the blob it expects to replace, so
      // an update carries an optimistic lock on that one file.
      ...(file.replaces ? { sha: file.replaces } : {})
    });
    const operations = toCommit.map(toOperation);
    // The bytes of each create, by path, for a retry that finds it landed.
    const bytesOf = new Map(toCommit.filter((f) => !f.replaces).map((f) => [f.path, f.bytes]));
    const limit = this.maxBodyBytes;

    // One commit when it fits. A sync larger than the ceiling becomes several,
    // as on GitLab: the files go first, in commits that each fit, and the
    // manifest -- the caller's last file, by the engine's convention -- goes
    // last, so the branch's machine changes only when everything it names is
    // there. A machine's first sync after a large install, or a project of
    // fonts and images, was 46 MB in one body and was refused on every try.
    const batches = [];
    let current = [];
    let size = 256;
    for (const operation of operations) {
      const cost = operation.content.length + operation.path.length + 64;
      if (cost + 256 > limit) {
        throw new Error(
          `${operation.path} is about ${(cost / 1048576).toFixed(1)} MB as a request body, over the ` +
          `${(limit / 1048576).toFixed(0)} MB ceiling we set for this host, which is our own figure ` +
          `and not something the service told us; raise it to find out what the service accepts.`
        );
      }
      if (current.length && size + cost > limit) { batches.push(current); current = []; size = 256; }
      current.push(operation);
      size += cost;
    }
    if (current.length) batches.push(current);
    // A deletion names the blob it removes, which is the object's id. They go
    // with the manifest, in the last commit, so the tree never lacks an object
    // the branch's current manifest names.
    const deletions = removed.map((r) => ({ operation: "delete", path: r.path, sha: r.id }));
    if (deletions.length) {
      if (batches.length) batches[batches.length - 1].push(...deletions);
      else batches.push(deletions);
    }

    // This API commits onto `branch` and, given `new_branch`, creates that from
    // it. Sending only `branch` for a branch that does not exist yet cannot work,
    // which meant a machine's first commit never had a path here.
    let exists = branchExists === undefined ? parent !== null : branchExists;
    let from = null;
    if (!exists) {
      const repo = await this.repository();
      if (repo.empty) {
        throw new Error(
          `${this.owner}/${this.repo} has no commits yet, and this API can only ` +
          `branch from an existing one. Initialise the repository first.`
        );
      }
      if (!repo.defaultBranch) {
        throw new Error(
          `${this.owner}/${this.repo} reports no default branch, so there is ` +
          `nothing to start ${branch} from.`
        );
      }
      from = repo.defaultBranch;
    }

    // Progress a batch at a time, in the files whose bytes it carries.
    const carried = (batch) => batch.filter((o) => o.content !== undefined).length;
    const total = operations.length;
    let done = 0;
    if (onUpload) onUpload({ done, total });
    let result = null;
    for (let i = 0; i < batches.length; i++) {
      const send = (files) => this.governed(() => this.request("POST", this.base("/contents"), { body: {
        branch: exists ? branch : from,
        ...(exists ? {} : { new_branch: branch }),
        message: batches.length === 1 ? message : `${message} (${i + 1}/${batches.length})`,
        files
      } }));
      try {
        result = await send(batches[i]);
      } catch (err) {
        // A split sync that failed part-way left its first commits on the
        // branch, and the caller sends the same files again, so their creates
        // are refused for paths that exist. Those the branch holds with the
        // same bytes are dropped and the rest sent; anything else is the
        // refusal it was.
        const left = exists && (err.status === 422 || err.status === 409) ? await this._notYetThere(branch, batches[i], bytesOf) : null;
        if (!left) throw err;
        if (left.length) result = await send(left);
      }
      if (onUpload) onUpload({ done: done += carried(batches[i]), total });
      exists = true;
    }
    const sha = (result && result.commit && (result.commit.sha || result.commit.id)) || null;
    return { commit: sha, requests: this.requestCount - before, commits: batches.length };
  }

  /** A refused batch's files less the creates the branch already holds byte for byte, or null if none are. */
  async _notYetThere(branch, files, bytesOf) {
    const creates = files.filter((f) => f.operation === "create");
    if (!creates.length) return null;
    const head = await this.resolveRef(branch);
    if (!head) return null;
    const held = new Map((await this.readTree(head.tree)).map((e) => [e.path, e.id]));
    const landed = new Set();
    for (const f of creates) {
      if (held.has(f.path) && held.get(f.path) === await blobId(bytesOf.get(f.path))) landed.add(f.path);
    }
    return landed.size ? files.filter((f) => !landed.has(f.path)) : null;
  }
}

