// GitLab: no git object writes either, and a batch commit shaped slightly
// differently from Forgejo's.
//
// POST /projects/:id/repository/commits takes an actions array of
// {action, file_path, content, encoding} and produces one commit. Blob and tree
// endpoints exist read only. As with Forgejo, a sync costing N+4 requests on
// GitHub, N of them new chunks, costs one here, and the constraint moves from request count to request
// body size.
//
// GitLab advertises its rate limits in response headers even unauthenticated,
// at 500 per minute for anonymous API traffic, which is a different shape
// entirely from GitHub's points system. Callers should read them rather than
// assume our GitHub-derived governor settings transfer.
//
// start_sha gives a weak form of optimistic concurrency, but it is not
// fast-forward-only enforcement on the branch, so as with Forgejo the
// compare-and-swap in P7 has no direct equivalent.

import { Host, toBase64, visibilityOf } from "./adapter.js";

export class GitLabHost extends Host {
  static get defaultEndpoint() { return "https://gitlab.com/api/v4"; }

  static get capabilities() {
    return {
      orphanCommit: false,
      // Not on the reference: the commits API has no expected-parent for an
      // existing branch, and a stale commit is accepted. On the manifest: an
      // update action carrying last_commit_id is refused with "The file has
      // changed" when the file moved since, and every sync updates the
      // manifest, so that one lock is a compare-and-swap on the machine. Both
      // halves measured by src/analysis/cas-probe.mjs.
      casRef: true,
      batchCommit: true,
      replaceTree: false,
      maxBodyBytes: 32 * 1024 * 1024
    };
  }

  authHeaders() {
    return { "PRIVATE-TOKEN": this.token, Accept: "application/json" };
  }

  get projectId() {
    return encodeURIComponent(`${this.owner}/${this.repo}`);
  }

  base(suffix = "") {
    return `/projects/${this.projectId}${suffix}`;
  }

  /**
   * Project metadata the commit path needs, fetched once.
   *
   * Creating a branch requires naming an existing one to start from, so the
   * default branch is not optional information here.
   */
  async project() {
    if (!this._project) {
      const info = await this.request("GET", this.base());
      this._project = {
        defaultBranch: info.default_branch || null,
        empty: !!info.empty_repo,
        visibility: info.visibility,
        permissions: info.permissions
      };
    }
    return this._project;
  }

  async validate() {
    const user = await this.request("GET", "/user");
    const project = await this.request("GET", this.base());
    // Cache it, so the first commit does not pay for this again.
    this._project = {
      defaultBranch: project.default_branch || null,
      empty: !!project.empty_repo,
      visibility: project.visibility,
      permissions: project.permissions
    };
    const access = (project.permissions &&
      (project.permissions.project_access || project.permissions.group_access)) || null;
    return {
      login: user.username,
      name: user.name || "",
      private: project.visibility !== "public",
      visibility: visibilityOf(project),
      // 30 is Developer, the lowest level that may push to an ordinary branch
      canWrite: !!access && access.access_level >= 30
    };
  }

  async resolveRef(branch) {
    try {
      const info = await this.request(
        "GET", this.base(`/repository/branches/${encodeURIComponent(branch)}`)
      );
      return { commit: info.commit.id, tree: info.commit.id, message: info.commit.message,
        author: info.commit.author_name || "", when: info.commit.committed_date || null };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async readCommit(id) {
    const commit = await this.request("GET", this.base(`/repository/commits/${id}`));
    return {
      commit: id,
      // GitLab does not expose a tree id, so the tree is addressed by the commit
      // itself and readTree takes that instead.
      tree: id,
      parents: commit.parent_ids || [],
      message: commit.message
    };
  }

  async history(branch, { limit = 100 } = {}) {
    // The service caps a page at 100 and offsets pages by per_page, so the
    // size stays fixed and the last page is trimmed. Asking for the whole
    // limit in one request returned at most 100, and bisect asks for 200.
    const perPage = Math.min(100, limit);
    const out = [];
    for (let page = 1; out.length < limit; page++) {
      const list = await this.request(
        "GET",
        this.base(`/repository/commits?ref_name=${encodeURIComponent(branch)}&per_page=${perPage}&page=${page}`)
      );
      for (const entry of list || []) {
        out.push({
          commit: entry.id,
          message: entry.message || entry.title || "",
          when: entry.committed_date,
          author: entry.author_name || ""
        });
      }
      if (!list || list.length < perPage) break;
    }
    return out.slice(0, limit);
  }

  async createRef(ref, commit) {
    // GitLab has no generic reference endpoint; a tag is the closest thing to a
    // reference that does not move.
    const name = ref.replace(/^refs\/tags\//, "");
    const created = await this.request("POST", this.base("/repository/tags"), {
      body: { tag_name: name, ref: commit }
    });
    return created.name || name;
  }

  async createBranch(branch, commit) {
    await this.request("POST", this.base("/repository/branches"), {
      body: { branch, ref: commit }
    });
    return branch;
  }

  async deleteBranch(branch) {
    await this.request(
      "DELETE", this.base(`/repository/branches/${encodeURIComponent(branch)}`)
    );
    return branch;
  }

  /** The branch list carries each head commit and marks the default branch. */
  async listBranches() {
    let defaultBranch = null;
    const branches = [];
    for (let page = 1; page <= 50; page++) {
      const list = await this.request("GET", this.base(`/repository/branches?per_page=100&page=${page}`));
      for (const b of list || []) {
        if (b.default) defaultBranch = b.name;
        const c = b.commit || {};
        branches.push({
          name: b.name,
          commit: c.id,
          when: c.committed_date || null,
          message: c.title || (c.message || "").split("\n")[0],
          author: c.author_name || ""
        });
      }
      if (!list || list.length < 100) break;
    }
    if (!defaultBranch) defaultBranch = (await this.project()).defaultBranch;
    return { defaultBranch, branches };
  }

  async account() {
    const user = await this.request("GET", "/user");
    return { login: user.username, name: user.name || "" };
  }

  /**
   * A new repository of the signed-in user's, for one who has none: private
   * unless asked otherwise, and with a first commit (a README), since a
   * project's branch starts from an existing commit and GitLab
   * refuses most writes to a repository with no commits.
   * @returns {Promise<{fullName: string, private: boolean}>}
   */
  async createRepository({ name, private: isPrivate = true } = {}) {
    try {
      const p = await this.request("POST", "/projects", { body: {
        name, path: name, visibility: isPrivate ? "private" : "public", initialize_with_readme: true,
        description: "LaTeX projects, one branch each (TeXBranch)" } });
      return { fullName: p.path_with_namespace, private: p.visibility !== "public", visibility: visibilityOf(p) };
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
      // 30 is Developer, the level validate() asks for.
      const list = await this.request("GET",
        `/projects?membership=true&min_access_level=30&order_by=last_activity_at&per_page=100&page=${page}`);
      for (const p of list || []) {
        out.push({
          fullName: p.path_with_namespace,
          private: p.visibility !== "public",
          visibility: visibilityOf(p),
          canWrite: true,
          when: p.last_activity_at || null
        });
      }
      if (!list || list.length < 100) break;
    }
    return out.slice(0, limit);
  }

  // --- sharing (see src/host/adapter.js) -------------------------------------
  //
  // GitLab adds a member at once (no acceptance), by user id, and invites an
  // email address that has no account yet. Developer (30) is the writer:
  // the lowest level that pushes to an ordinary branch. Maintainer (40)
  // manages members.

  static get sharingFeatures() { return { email: true, invitations: false }; }

  async sharing() {
    const project = await this.request("GET", this.base());
    const access = project.permissions &&
      Math.max((project.permissions.project_access || {}).access_level || 0, (project.permissions.group_access || {}).access_level || 0);
    const canManage = access >= 40;
    const owner = (project.namespace && project.namespace.full_path) || this.owner;
    const members = await this.request("GET", this.base("/members/all?per_page=100"));
    // /members/all lists those who reach the project through its group too,
    // whom the project's own DELETE /members/:id cannot remove (GitLab
    // answers 404). A manager is told which they are, from the project's
    // direct members: one more request, only where Remove is offered.
    let direct = null;
    if (canManage) {
      try {
        direct = new Set((await this.request("GET", this.base("/members?per_page=100")) || []).map((m) => String(m.id)));
      } catch (err) {
        if (err.status !== 403 && err.status !== 404) throw err;
      }
    }
    const people = (members || []).filter((m) => m.state !== "blocked").map((m) => ({
      id: String(m.id), login: m.username, name: m.name || "", avatar: m.avatar_url || "", pending: false,
      role: m.access_level >= 50 ? "owner" : m.access_level >= 40 ? "admin" : m.access_level >= 30 ? "write" : "read",
      ...(direct && !direct.has(String(m.id)) ? { inherited: true } : {})
    }));
    if (canManage) {
      try {
        const invites = await this.request("GET", this.base("/invitations?per_page=100"));
        for (const i of invites || []) {
          people.push({ id: i.invite_email, login: i.invite_email, role: i.access_level >= 30 ? "write" : "read", pending: true, email: true });
        }
      } catch (err) {
        if (err.status !== 403 && err.status !== 404) throw err;
      }
    }
    return { people, canManage, owner };
  }

  async invite(who) {
    const name = String(who || "").trim().replace(/^@/, "");
    if (name.includes("@")) {
      // 201 either way: the body says whether it worked.
      const answer = await this.request("POST", this.base("/invitations"), { body: { email: name, access_level: 30 } });
      if (answer && answer.status === "error") {
        const detail = typeof answer.message === "string" ? answer.message : Object.values(answer.message || {}).join("; ");
        throw Object.assign(new Error(`${name} could not be invited: ${detail}`), { status: 422 });
      }
      return { login: name, pending: true };
    }
    const users = await this.request("GET", `/users?username=${encodeURIComponent(name)}`);
    if (!users || !users.length) throw Object.assign(new Error(`there is no GitLab user named ${name}`), { status: 404 });
    try {
      await this.request("POST", this.base("/members"), { body: { user_id: users[0].id, access_level: 30 } });
    } catch (err) {
      if (err.status === 409) return { login: users[0].username, pending: false };
      throw err;
    }
    return { login: users[0].username, pending: false };
  }

  async removeAccess(person) {
    if (person.pending) await this.request("DELETE", this.base(`/invitations/${encodeURIComponent(person.id)}`));
    else await this.request("DELETE", this.base(`/members/${encodeURIComponent(person.id)}`));
  }

  accessPage() { return `${this.webBase()}/${this.owner}/${this.repo}/-/project_members`; }

  webPath(branch) { return `-/tree/${branch}`; }

  async readTree(ref) {
    // The tree comes 100 entries a page, and a machine of a few hundred live
    // chunks already needs several. GitHub answers the whole tree in one call;
    // here the reference plus tree costs 1 + ceil(entries / 100) requests,
    // which restore pays on every boot.
    const out = [];
    for (let page = 1; ; page++) {
      const entries = await this.request(
        "GET", this.base(`/repository/tree?ref=${encodeURIComponent(ref)}&recursive=true&per_page=100&page=${page}`)
      );
      for (const entry of entries || []) {
        if (entry.type === "blob") out.push({ path: entry.path, id: entry.id, size: 0 });
      }
      if (!entries || entries.length < 100) break;
    }
    return out;
  }

  async readObject(id) {
    // The JSON form of this endpoint returned 233,593 of a 262,144-byte chunk
    // of random content, measured on the 1 GB machine, where the object under
    // that id is intact (its git id is over the full content). The raw form
    // serves the bytes as they are, and without the base64 inflation.
    return this.request("GET", this.base(`/repository/blobs/${id}/raw`), { binary: true });
  }

  async commit({ branch, message, files, removed = [], parent = null, orphan = false, branchExists, onUpload = null }) {
    const before = this.requestCount;

    if (orphan) {
      throw new Error(
        "GitLab cannot create a parentless commit through the commits API. " +
        "Compaction on this host must delete and recreate the branch."
      );
    }

    // Only what actually has to change. A batch commit inherits the previous
    // tree and applies actions to it. Entries the engine marks create:false
    // are already in that tree (they exist so that GitHub's tree can name
    // every live object), and sending them would ask the host to create files
    // that are there. Without a create flag, a file is sent unless skipUpload.
    const toCommit = files.filter((file) => (file.create !== undefined ? file.create : !file.skipUpload));
    // What the tree holds and the next manifest no longer names. Inheritance
    // keeps it otherwise, and a tree of every object ever written makes the
    // listing restore pays for grow with history: at sync 600 of the captured
    // session, 46 pages where the live objects need 7.
    const deletions = removed.map((r) => ({ action: "delete", file_path: r.path }));

    const toAction = (file) => ({
      action: file.replaces ? "update" : "create",
      file_path: file.path,
      content: toBase64(file.bytes),
      encoding: "base64",
      // The one field this API offers that refuses a stale writer: "last known
      // file commit id". The engine sends it on the manifest with every sync.
      // cas-probe.mjs measured that it refuses a writer already stale on
      // arrival, and contention-probe.mjs that it is checked before the commit
      // is made, so two writers arriving together can both pass it.
      ...(file.lastCommit ? { last_commit_id: file.lastCommit } : {})
    });
    const actions = toCommit.map(toAction);
    const limit = this.maxBodyBytes;

    // One commit when it fits, which is every sync the portability comparison
    // measured. A sync larger than the ceiling becomes several: the objects
    // go first, in commits that each fit, and the manifest goes last, so the
    // branch's machine state changes only when everything it names is there.
    // The manifest is the caller's last file, by the engine's convention.
    const batches = [];
    let current = [];
    let size = 256;
    for (const action of actions) {
      const cost = action.content.length + action.file_path.length + 64;
      if (current.length && size + cost > limit) { batches.push(current); current = []; size = 256; }
      current.push(action);
      size += cost;
    }
    if (current.length) batches.push(current);
    // Deletions go with the manifest, in the last commit, so the tree never
    // lacks an object the branch's current manifest names. They carry no
    // content, so they do not move the batch boundary in any measured sync.
    if (deletions.length) {
      if (batches.length) batches[batches.length - 1].push(...deletions);
      else batches.push(deletions);
    }
    if (batches.some((b) => b.length === 1 && estimateBody({ actions: b }) > limit)) {
      throw new Error(
        `a single object of about ${(estimateBody({ actions: batches.find((b) => b.length === 1) }) / 1048576).toFixed(1)} MB ` +
        `is over the ${(limit / 1048576).toFixed(0)} MB ceiling we set for this host, which is our own ` +
        `figure and not something the service told us; raise it to find out what the service accepts.`
      );
    }

    // A branch has to be started from a branch that already exists. Naming the
    // target itself, which this adapter used to do, is rejected with "You can
    // only create or edit files when you are on a branch": at that moment the
    // target is exactly what does not exist.
    const exists = branchExists === undefined ? parent !== null : branchExists;
    const payload = { branch, commit_message: message };
    if (exists) {
      // Nothing. start_sha and start_branch both mean "create this branch from
      // there", so naming either for a branch that already exists is refused
      // outright with "A branch called X already exists". We had read start_sha
      // as a parent pin, which is what it is when the branch is being created
      // and not what it is afterwards.
      //
      // The cost is real and is in the paper: on this host a commit carries no
      // statement about the parent it expected, so the fast-forward check that
      // phase P7 relies on has no equivalent here. last_commit_id on the
      // manifest supplies a narrower one, check-then-act, which loses updates
      // to simultaneous writers (traces/contention-gitlab.json).
    } else {
      const project = await this.project();
      if (!project.empty) {
        if (!project.defaultBranch) {
          throw new Error(
            `${this.owner}/${this.repo} reports no default branch, so there is ` +
            `nothing to start ${branch} from. Push an initial commit first.`
          );
        }
        payload.start_branch = project.defaultBranch;
      }
      // An empty repository has no branch to start from, and GitLab accepts the
      // very first commit with the target branch named alone.
    }

    // Progress a batch at a time, in the files whose bytes it carries.
    const carried = (batch) => batch.filter((a) => a.content !== undefined).length;
    const total = actions.length;
    let done = 0;
    if (onUpload) onUpload({ done, total });
    let result = null;
    for (let i = 0; i < batches.length; i++) {
      const body = {
        ...payload,
        actions: batches[i],
        commit_message: batches.length === 1 ? message : `${message} (${i + 1}/${batches.length})`
      };
      // Only the first commit starts the branch; the rest are on it.
      if (i > 0) delete body.start_branch;
      result = await this.governed(() =>
        this.request("POST", this.base("/repository/commits"), { body })
      );
      if (onUpload) onUpload({ done: done += carried(batches[i]), total });
    }
    return { commit: result.id, requests: this.requestCount - before, commits: batches.length };
  }
}

function estimateBody(payload) {
  let total = 256;
  for (const action of payload.actions) {
    total += (action.content || "").length + action.file_path.length + 64;
  }
  return total;
}
