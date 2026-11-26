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
// in one request. Callers should split against maxBodyBytes.
//
// Two capabilities are missing. There is no parentless commit, so compaction has
// to delete and recreate the branch rather than orphaning it. And there is no
// fast-forward-only reference update: the per-file sha check is optimistic
// concurrency on a path, not on the branch, so the compare-and-swap in P7 has no
// direct equivalent and multi-writer safety must be re-established differently.

import { Host, toBase64, fromBase64 } from "./adapter.js";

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
      private: !!repo.private,
      canWrite: !!(repo.permissions && repo.permissions.push)
    };
  }

  async resolveRef(branch) {
    try {
      const info = await this.request("GET", this.base(`/branches/${branch}`));
      return { commit: info.commit.id, tree: info.commit.id, message: info.commit.message };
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
          when: entry.commit && entry.commit.committer && entry.commit.committer.date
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
    return { login: user.login };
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
          canWrite: !!(r.permissions && r.permissions.push),
          when: r.updated_at || null
        });
      }
    }
    return out.slice(0, limit);
  }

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

  async commit({ branch, message, files, removed = [], parent = null, orphan = false, branchExists }) {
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

    const payload = {
      branch,
      message,
      files: [
        ...toCommit.map((file) => ({
          operation: file.replaces ? "update" : "create",
          path: file.path,
          content: toBase64(file.bytes),
          // Unlike GitLab, this API does take the blob it expects to replace, so
          // an update carries an optimistic lock on that one file.
          ...(file.replaces ? { sha: file.replaces } : {})
        })),
        // A deletion names the blob it removes, which is the object's id.
        ...removed.map((r) => ({ operation: "delete", path: r.path, sha: r.id }))
      ]
    };

    const estimated = estimateBody(payload);
    const limit = this.maxBodyBytes;
    if (estimated > limit) {
      throw new Error(
        `batch commit body is about ${(estimated / 1048576).toFixed(1)} MB, over the ` +
        `${(limit / 1048576).toFixed(0)} MB ceiling we set for this host, which is ` +
        `our own figure and not something the service told us. Split the sync into ` +
        `several commits, or raise it to find out what the service really accepts.`
      );
    }

    // This API commits onto `branch` and, given `new_branch`, creates that from
    // it. Sending only `branch` for a branch that does not exist yet cannot work,
    // which meant a machine's first commit never had a path here.
    const exists = branchExists === undefined ? parent !== null : branchExists;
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
      payload.branch = repo.defaultBranch;
      payload.new_branch = branch;
    }


    const result = await this.governed(() =>
      this.request("POST", this.base("/contents"), { body: payload })
    );

    const sha = (result && result.commit && (result.commit.sha || result.commit.id)) || null;
    return { commit: sha, requests: this.requestCount - before };
  }
}

function estimateBody(payload) {
  let total = 256;
  for (const file of payload.files) total += (file.content || "").length + file.path.length + 64;
  return total;
}
