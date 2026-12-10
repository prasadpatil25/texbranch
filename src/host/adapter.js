// The host abstraction.
//
// We expected this to be five operations with different spellings per host. It
// is not. Only GitHub exposes low-level git object writes; Forgejo and GitLab
// serve blobs, trees and commits read only and provide a batch commit endpoint
// instead. The portable operation is therefore a single one,
// commit(files) -> ref, which GitHub implements the long way round at N+3
// requests while the others do it in one.
//
// Adapters also declare what they cannot do rather than emulating it badly.
// Fast-forward-only reference updates give a compare-and-swap on GitHub, and
// neither batch-commit host offers the same guarantee, so concurrency safety is
// a capability rather than an assumption.

import { RateLimited } from "../core/governor.js";

/** Characters a clipboard adds that are never part of a token: zero-width ones and the BOM. */
const INVISIBLE = /[​-‍⁠﻿]/g;

/**
 * A token as the hosts need it in a header, or an error that says what is
 * wrong with it.
 *
 * Every host sends the token in a request header, and a browser refuses any
 * header holding a character outside ISO-8859-1 -- with "Failed to execute
 * 'fetch' on 'Window': ... String contains non ISO-8859-1 code point", which
 * names neither the field nor the character. A token copied from a web page
 * or a chat can carry a zero-width space, a byte-order mark or a no-break
 * space at an edge; those are removed. GitHub, GitLab and Forgejo tokens are
 * printable ASCII, so anything else left is refused here, by position and
 * code point -- never by echoing the token, which is a secret.
 */
/**
 * Who can read a repository, in one word from each host's own answer:
 * GitHub's and GitLab's `visibility` ("internal" on GitHub Enterprise and
 * GitLab: every signed-in user of the instance), else Forgejo's `private`
 * and `internal` flags. "Not public" was all the hosts said once, and on
 * GitLab an internal repository was listed as private.
 * @returns {"private"|"public"|"internal"}
 */
export function visibilityOf(repo) {
  if (["private", "public", "internal"].includes(repo && repo.visibility)) return repo.visibility;
  if (repo && repo.private) return "private";
  return repo && repo.internal ? "internal" : "public";
}

export function cleanToken(token) {
  const cleaned = String(token).replace(INVISIBLE, "").replace(/^[\s ]+|[\s ]+$/g, "");
  if (!cleaned) throw new Error("a token is required");
  const bad = cleaned.search(/[^\x21-\x7E]/);
  if (bad !== -1) {
    const code = cleaned.codePointAt(bad).toString(16).toUpperCase().padStart(4, "0");
    throw new Error(
      `the token has a character no token contains (U+${code}, at position ${bad + 1} of ${cleaned.length}). ` +
      `It was probably copied with formatting or cut short with an ellipsis: copy it again from the host's ` +
      `token page and paste it as plain text.`
    );
  }
  return cleaned;
}

/**
 * @typedef {Object} FileWrite
 * @property {string} path
 * @property {Uint8Array} bytes
 * @property {string} [id] precomputed object id, when the caller knows it
 * @property {string} [replaces] prior object id at this path, if overwriting
 */

/**
 * @typedef {Object} Capabilities
 * @property {boolean} orphanCommit  can commit with no parent, for compaction
 * @property {boolean} casRef        fast-forward-only reference updates
 * @property {boolean} batchCommit   one request per commit regardless of file count
 * @property {boolean} replaceTree   a commit's tree is exactly its file list, so
 *                                   paths not listed are dropped (GitHub); absent
 *                                   or false means the commit merges into the
 *                                   branch's existing tree (the batch hosts)
 * @property {number}  maxBodyBytes  practical ceiling on a single request body
 */

export class Host {
  /**
   * @param {Object} options
   * @param {string} options.token
   * @param {string} options.owner
   * @param {string} options.repo
   * @param {string} [options.endpoint] API base, for self-hosted instances
   * @param {import("../core/governor.js").Governor} [options.governor]
   * @param {"reads"|"all"|"none"} [options.bypassCache] which requests skip a
   *   browser's HTTP cache. Reads must: GitHub lets a reference be cached for
   *   60 s and an update goes to another URL, so in Chrome, with "none", a
   *   rebuild after six syncs restored the state before them. Writes are never
   *   answered from that cache, and skipping it costs them a CORS preflight
   *   each, since Chrome then skips its preflight cache too. "all" and "none"
   *   exist for the harness that measures both.
   */
  constructor({ token, owner, repo, endpoint, governor, maxBodyBytes, bypassCache = "reads", account = false,
                renew = null, expiresAt = 0, renewMarginMs = 5 * 60 * 1000, now = () => Date.now() }) {
    if (!token) throw new Error("a token is required");
    // `account`: a host for the token alone, before a repository is chosen --
    // the projects page asks it who the token is and which repositories it
    // can write to, and nothing that names a repository.
    if (!account && (!owner || !repo)) throw new Error("owner and repo are required");
    this.token = cleanToken(token);
    this.owner = owner;
    this.repo = repo;
    this.endpoint = endpoint || this.constructor.defaultEndpoint;
    this.governor = governor || null;
    // Our own ceiling, not the service's. We picked it, we have never asked the
    // service what it accepts, and a measurement that runs into this number is
    // measuring us. Overridable so a probe can find the real one.
    this.maxBodyBytes = maxBodyBytes || this.constructor.capabilities.maxBodyBytes;
    if (!["reads", "all", "none"].includes(bypassCache)) throw new Error(`bypassCache must be reads, all or none, not ${bypassCache}`);
    this.bypassCache = bypassCache;
    this.requestCount = 0;
    /** The first pause before asking again; each later one is longer by as much. */
    this.retryDelayMs = 2000;
    // A token that expires (a GitHub App's user token, 8 hours): `renew`
    // returns the next {token, expiresAt}. It is asked shortly before the
    // token expires, and once when the host answers 401 -- an editor can be
    // open for longer than a token lives, and a clock can be wrong. One
    // renewal at a time: requests that need it wait for the same one
    // (src/host/session.js does the renewing, across tabs).
    this.renew = renew;
    this.expiresAt = Number(expiresAt) || 0;
    this.renewMarginMs = renewMarginMs;
    this.now = now;
    this._renewing = null;
  }

  /**
   * Renew the token when it is about to expire, or now with `force`. Resolves
   * whether it renewed; a host without `renew` never does.
   */
  renewToken({ force = false } = {}) {
    if (!this.renew) return Promise.resolve(false);
    const due = this.expiresAt && this.now() >= this.expiresAt - this.renewMarginMs;
    if (!force && !due) return Promise.resolve(false);
    this._renewing ??= (async () => {
      const next = await this.renew({ token: this.token, force });
      this.token = cleanToken(next.token);
      this.expiresAt = Number(next.expiresAt) || 0;
      // A token that lives less than the margin (a test's, a short-lived
      // one) would otherwise be renewed before every request: at most half
      // of its life.
      if (this.expiresAt) this.renewMarginMs = Math.min(this.renewMarginMs, Math.max(0, (this.expiresAt - this.now()) / 2));
      return true;
    })().finally(() => { this._renewing = null; });
    return this._renewing;
  }

  static get defaultEndpoint() {
    throw new Error("subclass must define defaultEndpoint");
  }

  /** @returns {Capabilities} */
  static get capabilities() {
    throw new Error("subclass must declare capabilities");
  }

  /** Requests this host needs to commit `fileCount` new objects. */
  static requestsPerCommit(fileCount) {
    return this.capabilities.batchCommit ? 1 : fileCount + 3;
  }

  // --- to be implemented per host -------------------------------------------

  /**
   * Who signed in, and the repository as the editor shows it: `visibility`
   * is who can read it -- "private", "public", or "internal" (every signed-in
   * user of the instance: GitLab, Forgejo, GitHub Enterprise) -- read from
   * the answer this already fetches. `private` is "not public", as the
   * projects page's list has it.
   * @returns {Promise<{login: string, private: boolean,
   *   visibility: "private"|"public"|"internal", canWrite: boolean}>}
   */
  async validate() { throw new Error("not implemented"); }

  /**
   * Create one commit containing these files and move `branch` to it.
   *
   * On a `replaceTree` host `files` is the complete content of the commit's
   * tree, so a caller that shares the branch with another lane must list that
   * lane's paths too (as `skipUpload` references); the others merge into the
   * existing tree and ignore them.
   *
   * @param {Object} options
   * @param {string} options.branch
   * @param {string} options.message
   * @param {FileWrite[]} options.files
   * @param {string|null} [options.parent] previous head, null for a first or orphan commit
   * @param {boolean} [options.orphan] discard history, used only by compaction
   * @param {string|null} [options.expectedHead] for an orphan commit, the head the
   *   caller last saw; the forced move is refused (status 409, moved: true) if
   *   the branch no longer points there
   * @param {(progress: {done: number, total: number}) => void} [options.onUpload]
   *   told as the files whose bytes are sent go up (a blob a file on GitHub,
   *   a batch at a time on the others), from done 0 to done = total; the page
   *   shows a large machine sync's progress with it. It costs no request.
   * @returns {Promise<{commit: string, requests: number}>}
   */
  async commit() { throw new Error("not implemented"); }

  /**
   * @returns {Promise<{commit: string, tree: string, message?: string}|null>} null if
   *   the branch is absent. `message` is the head commit's, which every host's
   *   answer already carries; boot's pull reads it to tell which lane wrote last.
   */
  async resolveRef() { throw new Error("not implemented"); }

  /** @returns {Promise<Array<{path: string, id: string, size: number}>>} */
  async readTree() { throw new Error("not implemented"); }

  /** @returns {Promise<Uint8Array>} */
  async readObject() { throw new Error("not implemented"); }

  /**
   * A commit's tree and parents. Reaching a state other than the newest starts
   * here, because a branch resolves only to the tip.
   */
  async readCommit() { throw new Error("not implemented"); }

  /**
   * A branch's commits, newest first. Bounded by `limit`, because a machine's
   * history is long and a caller searching it does not need all of it.
   */
  async history() { throw new Error("not implemented"); }

  /**
   * Point a new reference at an existing commit. Naming a state costs one
   * request and no storage, since the commit already exists.
   */
  async createRef() { throw new Error("not implemented"); }

  /**
   * Start a branch at an existing commit. A fork after a refused sync: the
   * epoch that could not land on one branch lands on this one, whose tip is
   * the commit it was prepared against.
   * @returns {Promise<string>} the branch name
   */
  async createBranch() { throw new Error("not implemented"); }

  /**
   * Remove a branch. Exists so a tool that creates a branch can remove it;
   * callers are expected to delete only what they made.
   */
  async deleteBranch() { throw new Error("not implemented"); }

  /**
   * Every branch with its head commit's time, headline and author, for the
   * projects page: one project is one branch. One request a page on every
   * host (GitHub's GraphQL, the others' branch lists carry the head commit),
   * where reading each head separately was a request a branch.
   * @returns {Promise<{defaultBranch: string|null, branches: Array<{name: string,
   *   commit: string, when: string|null, message: string, author: string}>}>}
   */
  async listBranches() { throw new Error("not implemented"); }

  /** Who the token is. Works on an `account` host. @returns {Promise<{login: string}>} */
  async account() { throw new Error("not implemented"); }

  /**
   * The repositories the token can see, most recently changed first, at most
   * `limit`. Works on an `account` host.
   * @returns {Promise<Array<{fullName: string, private: boolean,
   *   visibility: "private"|"public"|"internal", canWrite: boolean, when: string|null}>>}
   */
  async repositories() { throw new Error("not implemented"); }

  // --- sharing ---------------------------------------------------------------
  //
  // A project is a branch, and a git host grants access to a repository, not
  // to a branch: whoever is added can open every project in it. Each host
  // says what it can do (`static sharingFeatures`): invite by email (GitLab),
  // invitations the invited accept (GitHub; GitLab's and Forgejo's adds take
  // effect at once). Every project needs write access to open, so people are
  // added as writers ("Editor"); a reader role is a later step.

  /** @returns {{email: boolean, invitations: boolean}} */
  static get sharingFeatures() { return { email: false, invitations: false }; }

  /**
   * Who can reach the repository, and pending invitations.
   * @returns {Promise<{people: Array<{id: string, login: string, name?: string, avatar?: string,
   *   role: "owner"|"admin"|"write"|"read", pending: boolean}>, canManage: boolean, owner: string}>}
   */
  async sharing() { throw new Error("not implemented"); }

  /** Add a person as a writer, by username (or email where the host invites by email). @returns {Promise<{login: string, pending: boolean}>} */
  async invite() { throw new Error("not implemented"); }

  /** Remove a person, or withdraw an invitation, as `sharing()` listed it. */
  async removeAccess() { throw new Error("not implemented"); }

  /** Invitations to repositories waiting for this account's answer. Works on an `account` host. */
  async invitationsToMe() { return []; }

  /** Accept or decline one. */
  async answerInvitation() { throw new Error("not implemented"); }

  /** The host's own page for the repository's access, for what the app cannot do. */
  accessPage() { return null; }

  /** The host's web address, from its API endpoint. */
  webBase() { return this.endpoint.replace(/\/api\/v\d+\/?$/, ""); }

  /**
   * A branch's folder on the host's own website (the editor's status bar
   * links its branch name there, to `project/`: the branch's top level is
   * mostly the machine lane's chunk objects). Each host spells the address
   * its own way (`webPath()`); a branch name's slashes stay, each part
   * escaped.
   */
  branchPage(branch, path = "") {
    const parts = (value) => String(value).split("/").filter(Boolean).map(encodeURIComponent).join("/");
    const tail = path ? `/${parts(path)}` : "";
    return `${this.webBase()}/${this.owner}/${this.repo}/${this.webPath(parts(branch))}${tail}`;
  }

  /** The part of a branch's address between the repository and the branch's own path. */
  webPath(branch) { return `tree/${branch}`; }

  // --- shared plumbing -------------------------------------------------------

  /**
   * One HTTP request. With `retryOn5xx`, a 5xx answer is retried a few times
   * with backoff: a content-addressed write (blob, tree, commit) is safe to
   * repeat, and a service that answers 502 to a large tree is not refusing it.
   * Each attempt counts as a request, since each one was made.
   */
  async request(method, path, { body, headers = {}, binary = false, raw = false, retryOn5xx = false } = {}) {
    await this.renewToken();
    let response = await this._send(method, path, { body, headers, retryOn5xx });
    // An expired or revoked token: renewed once, and the request asked again
    // (a 401 is no answer to the request, so asking again cannot repeat it).
    if (response.status === 401 && this.renew && await this.renewToken({ force: true })) {
      response = await this._send(method, path, { body, headers, retryOn5xx });
    }
    return this._answer(response, method, path, { binary, raw });
  }

  /**
   * A GET asked again with the ETag its last answer carried. A host that
   * has not moved what it lists answers 304 Not Modified, and GitHub does
   * not count an authorized 304 against its rate limit (measured
   * 2026-12-03: three in a row left X-RateLimit-Used where it was; an
   * anonymous one counts). The browser leaves the header alone: a GET here
   * is sent no-store (bypassCache), and fetch passes a 304 through.
   * @returns {Promise<{notModified: boolean, json: any, etag: string|null}>} `json` is null when not modified
   */
  async conditionalGet(path, etag = null) {
    await this.renewToken();
    const headers = etag ? { "If-None-Match": etag } : {};
    let response = await this._send("GET", path, { headers });
    if (response.status === 401 && this.renew && await this.renewToken({ force: true })) {
      response = await this._send("GET", path, { headers });
    }
    if (response.status === 304) return { notModified: true, json: null, etag };
    const json = await this._answer(response, "GET", path);
    return { notModified: false, json, etag: response.headers.get("etag") };
  }

  async _send(method, path, { body, headers = {}, retryOn5xx = false } = {}) {
    const url = path.startsWith("http") ? path : this.endpoint + path;
    // A machine's state is a mutable reference read at one URL and written at
    // another, so no read may be answered from a browser's cache. Node has none.
    const noStore = this.bypassCache === "all" || (this.bypassCache === "reads" && method === "GET");
    const init = { method, headers: { ...this.authHeaders(), ...headers }, cache: noStore ? "no-store" : "default" };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    for (let attempt = 1; ; attempt++) {
      this.requestCount++;
      try {
        response = await fetch(url, init);
      } catch (err) {
        // A connection dropped mid-request is not an answer at all. On a
        // content-addressed write it is safe to ask again, and on a read it
        // always is: a read changes nothing. Reads were not retried, and the
        // first request of an idle sync is a read -- the ref -- on whatever
        // connection the browser kept from minutes ago, which a network that
        // closed it meanwhile answers with nothing. One such read failed the
        // whole sync as a bare "Failed to fetch". A write that is not
        // content-addressed (a commit, a ref update, a lease) still is not
        // asked again: no answer may mean it landed.
        if (!(retryOn5xx || method === "GET") || attempt >= 4) {
          throw unanswered(err, method, url);
        }
        await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
        continue;
      }
      if (response.status < 500 || !retryOn5xx || attempt >= 4) break;
      await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
    }
    return response;
  }

  async _answer(response, method, path, { binary = false, raw = false } = {}) {
    // 429 is a refusal to be waited out. 403 is one only when the service
    // says so: GitHub's secondary limit answers 403 with retry-after or an
    // exhausted budget, but so does a token without the scope, and waiting a
    // minute three times over for that would only delay the real message.
    if (response.status === 429 || (response.status === 403 && await isRateLimit(response))) {
      const retryAfter = Number(response.headers.get("retry-after")) || 60;
      throw new RateLimited(retryAfter);
    }
    if (binary) {
      if (!response.ok) throw await this.error(response, method, path);
      return new Uint8Array(await response.arrayBuffer());
    }
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!response.ok) throw await this.error(response, method, path, json, text);
    return raw ? text : json;
  }

  authHeaders() {
    return { Authorization: `Bearer ${this.token}` };
  }

  async error(response, method, path, json, text) {
    const detail = (json && (json.message || json.error)) || (text || "").slice(0, 120);
    const err = new Error(`${method} ${path} -> ${response.status} ${detail}`);
    err.status = response.status;
    return err;
  }

  /** Run a write through the governor when one is attached. */
  governed(fn) {
    return this.governor ? this.governor.write(fn) : fn();
  }

  governedAll(fns) {
    return this.governor ? this.governor.all(fns) : Promise.all(fns.map((f) => f()));
  }
}

/**
 * A request that got no response, said as one. The browser's own words are
 * "Failed to fetch" whatever the request was; this names the method, the path
 * (never the token, which travels in a header) and the host, and keeps the
 * original as the cause. `network` marks it, so a caller can tell "the host
 * said no" from "nothing came back".
 */
function unanswered(err, method, url) {
  let where = url;
  try { const u = new URL(url); where = `${u.host}${u.pathname}`; } catch { /* a relative URL stays as it is */ }
  const wrapped = new Error(`${method} ${where} got no response (${err && err.message || err}): ` +
    "the network or the host dropped the connection");
  wrapped.network = true;
  wrapped.cause = err;
  return wrapped;
}

/**
 * Whether a 403 is the service pacing us rather than refusing us. The body is
 * read on a clone so the caller can still report it as an ordinary error.
 */
async function isRateLimit(response) {
  if (response.headers.get("retry-after")) return true;
  if (response.headers.get("x-ratelimit-remaining") === "0") return true;
  try {
    const text = await response.clone().text();
    return /rate limit|abuse|secondary|too many requests/i.test(text);
  } catch {
    return false;
  }
}

const CHUNK = 0x8000;

export function toBase64(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

export function fromBase64(text) {
  const binary = atob(text.replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
