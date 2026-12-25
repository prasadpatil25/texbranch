// The projects page: the app's starting page, shaped after Overleaf's list.
//
// One project is one branch of one repository (src/tex/projects.js says why
// and what else lives on a branch). The page signs in (GitHub's own sign-in
// through the bridge, or a token), picks the repository, and lists the
// projects from one branch listing, with what the record beside them says:
// titles, tags, archived, in the trash (src/tex/meta.js, a branch of its
// own). Opening one hands over to the editor (editor.html) in the same tab,
// with the project in the URL and the token in this tab's storage, never in
// the URL, where history and referrers would keep it.
//
// A new project is not committed here. A fresh branch must be established by
// its machine first (its first commit carries the manifest; a project-only
// first commit would be born without one, AGENTS.md "two lanes"), so the
// editor makes it on its first boot. A template's or a .zip's files wait in
// this browser for that boot (src/tex/seed.js).
//
// Trash is a mark, not a delete: a project in the trash keeps its branch
// until it is deleted forever from there, which removes the branch and its
// helper refs. Archive is a mark too, that keeps a project out of the list.

import { createHost } from "../src/host/index.js";
import { DeviceLogin } from "../src/host/device-flow.js";
import { loadSignin } from "../src/host/signin.js";
import { githubAppRenewer, appFields, signinPeers } from "../src/host/session.js";
import { renewalWorker } from "../src/host/exchange.js";
import { zip, unzip, projectEntries } from "../src/tex/zip.js";
import {
  projectsOf, titleOf, slugify, branchProblem, relativeTime, refsOf,
  copyProject, deleteProject, projectFiles, readAuth, writeAuth, clearAuth,
  findProjectRepositories, suggestRepoName, DEFAULT_REPO_NAME, devEndpoint, returnTarget
} from "../src/tex/projects.js";
import { META_REF } from "../src/tex/meta.js";
import { openShare } from "./share.js";
import {
  emptyMeta, normalizeMeta, readMeta, updateMeta, withMeta, tagCounts, tagName, TAG_COLORS,
  setTitle, setArchived, setTrashed, setTagged, addTag, renameTag, deleteTag, setTagColor, forget, copySettings
} from "../src/tex/meta.js";
import { TEMPLATES, templateFiles } from "../src/tex/templates.js";
import { idbSeedStore, putSeed } from "../src/tex/seed.js";
import { idbJournalStore, pendingEdits } from "../src/tex/journal.js";
import { signOut, describeScope } from "../src/tex/signout.js";

const $ = (id) => document.getElementById(id);

function stores() {
  const out = {};
  try { out.session = sessionStorage; } catch { /* unavailable */ }
  try { out.local = localStorage; } catch { /* unavailable */ }
  return out;
}

// Back from GitHub's sign-in page (the web flow, webSignIn()): GitHub sends
// the page back with ?code=&state= (or ?error=). They come off the address
// before anything reads it, so the code is in no history entry and no
// bookmark, and the page's own query as it was when the sign-in started
// goes back on (the ?api= seam below). The tab's record of the sign-in --
// its state and PKCE verifier -- is read once and dropped.
const WEB_KEY = "rrd.signin.web";
function takeWebReturn() {
  const query = new URLSearchParams(location.search);
  if (!query.get("state") || !(query.get("code") || query.get("error"))) return null;
  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(WEB_KEY) || "null");
    sessionStorage.removeItem(WEB_KEY);
  } catch { /* no record: refused below */ }
  const answer = { code: query.get("code"), state: query.get("state"), error: query.get("error"), saved };
  const search = saved && typeof saved.search === "string" && !/[?&](code|state)=/.test(saved.search) ? saved.search : "";
  try { window.history.replaceState(window.history.state, "", location.pathname + search); } catch { /* the address stays */ }
  return answer;
}
const webReturn = takeWebReturn();

// A development seam: ?api=<url> points the page at another API, such as the
// in-memory host tools/fake-git-host.mjs serves; only on a page served from
// this computer, and only for an API there (devEndpoint()), since the token
// goes wherever it points. The editor has no such seam.
const API = devEndpoint(location.search, location.hostname);
if (!API && new URLSearchParams(location.search).has("api")) {
  console.warn("?api= is ignored: it is taken only on a page served from this computer, for an API on this computer");
}
/** signin.json's entry for this site, read once: the sign-in, and the renewal of a GitHub App's token. */
const signinReady = loadSignin();
/** tools/bridge.mjs, which runs GitHub's device flow for a page (app/app.js does the same). */
const BRIDGE = "http://localhost:9000";
/** A project's engine and compiler as the editor's menus name them. */
const ENGINE_NAMES = { github: "GitHub", wasm: "this tab", machine: "this machine" };
const COMPILER_NAMES = { pdflatex: "pdfLaTeX", xelatex: "XeLaTeX", lualatex: "LuaLaTeX", latex: "LaTeX (DVI)" };

const state = {
  auth: readAuth(stores()),
  host: null,
  listing: null,
  meta: emptyMeta(),
  rows: [],
  view: "all",
  sort: { key: "when", desc: true },
  query: "",
  selected: new Set(),
  busy: false
};

const TOKEN_HINTS = {
  // Contents for the projects; workflow (classic) or Workflows and Actions
  // (fine-grained) for the GitHub engine, which writes its workflow once and
  // then starts builds (src/tex/actions.js).
  github: 'A <a href="https://github.com/settings/tokens/new?scopes=repo,workflow&amp;description=LaTeX%20on%20git" target="_blank" rel="noopener">classic token with <b>repo</b> and <b>workflow</b></a>, or a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">fine-grained one</a> with <b>Contents</b>, <b>Workflows</b> and <b>Actions</b> set to read and write on the repository. The workflow permission is only for compiling on GitHub. No account? <a href="https://github.com/signup" target="_blank" rel="noopener">Create one at GitHub</a>, free.',
  forgejo: 'An access token with repository read and write. On Codeberg: Settings, then Applications. No account? <a href="https://codeberg.org/user/sign_up" target="_blank" rel="noopener">Sign up at Codeberg</a>, free.',
  gitlab: 'A personal access token with the <b>api</b> scope, Developer access or more. No account? <a href="https://gitlab.com/users/sign_up" target="_blank" rel="noopener">Sign up at GitLab</a>, free.'
};

// ------------------------------------------------------------------ helpers

function show(el, text, kind = "idle") {
  el.hidden = !text;
  el.textContent = text || "";
  el.className = `msg ${kind}`;
}
const banner = (text, kind) => show($("banner"), text, kind);

function hostFor(auth, { account = false } = {}) {
  const [owner, repo] = (auth.repo || "").split("/");
  return createHost(auth.kind, account
    ? { token: auth.token, account: true, endpoint: API, ...renewal(auth) }
    : { token: auth.token, owner, repo, endpoint: API, ...renewal(auth) });
}

// This tab's part in sharing a renewed sign-in with the site's other tabs
// (src/host/session.js), for the page's life.
const authPeers = signinPeers({ stores: stores(), readAuth, writeAuth });

/**
 * A GitHub App sign-in's token expires after 8 hours: the host renews it
 * (src/host/adapter.js) through the relay, under one lock for every tab
 * (src/host/session.js), and this page's copy of the sign-in follows. A
 * renewal that says the sign-in is over (`signedOut`) takes the page back
 * to the sign-in card (signinEnded()), where the list behind it failed with
 * the dead sign-in, request after request.
 */
function renewal(auth) {
  if (!auth || !auth.refresh) return {};
  return {
    expiresAt: auth.expiresAt,
    renew: async (current) => {
      const signin = await signinReady;
      let next;
      try {
        next = await githubAppRenewer({ signin, stores: stores(), readAuth, writeAuth, peers: authPeers })(current);
      } catch (err) {
        if (err && err.signedOut) signinEnded(err.message);
        throw err;
      }
      const stored = readAuth(stores());
      if (state.auth && stored && stored.refresh) Object.assign(state.auth, stored);
      return next;
    }
  };
}

/**
 * A sign-in that has ended, here or in the editor (`?signin=again`): the
 * dead record goes, and what to go back to after the next sign-in is kept
 * in this tab -- the repository, "Keep me signed in" as it was, and the
 * project when the editor sent the page here (`AGAIN_KEY`, consumed by
 * signedIn(); not secret, and an hour at most).
 */
const AGAIN_KEY = "rrd.signin.again";
function keepAgain({ kind = "", repo = "", remember = false, back = null, first = "" }) {
  try { sessionStorage.setItem(AGAIN_KEY, JSON.stringify({ kind, repo, remember, back, first, at: Date.now() })); } catch { /* storage refused */ }
}
function readAgain({ take = false } = {}) {
  let again = null;
  try {
    again = JSON.parse(sessionStorage.getItem(AGAIN_KEY) || "null");
    if (take) sessionStorage.removeItem(AGAIN_KEY);
  } catch { /* none */ }
  return again && Date.now() - again.at < 60 * 60 * 1000 ? again : null;
}
const AGAIN_NOTE = "Your GitHub sign-in has ended. Sign in again to carry on where you were.";
/** A first sign-in for a project (`first`, its title): what the editor sent the page here for. */
const openNote = (title) => `Sign in to open ${title}.`;

function signinEnded(message) {
  if (!state.auth) return;   // every request the dead sign-in failed says so; once is enough
  keepAgain({ kind: state.auth.kind, repo: state.auth.repo, remember: state.auth.remember });
  clearAuth(stores());
  state.auth = null;
  state.host = null;
  state.listing = null;
  showSignin("token");
  show($("signinMsg"), message || AGAIN_NOTE, "bad");
}

// Sent here by the editor, whose sign-in could not be renewed: the address
// to go back to (only the editor beside this page, editorReturn()). The
// editor removed the dead sign-in before it came (tex.js signedOutNow()):
// this page removes nothing on a link's word, so ?signin=again signs no one
// out. With no sign-in, the card asks for one and the next goes back to the
// project; with one (another tab's, made meanwhile), straight back. The
// parameters come off the address at once, so a reload or the GitHub
// sign-in's round trip does not do this again. `?signin=open` is the same
// for an editor opened with no sign-in at all (a link in a new tab or
// another browser): nothing ended, so the card says which project it opens.
// Straight back only with a sign-in to the editor's host: one to another
// would send the editor here again.
{
  const query = new URLSearchParams(location.search);
  const why = query.get("signin");
  if (why === "again" || why === "open") {
    const target = returnTarget(query.get("return"), location.href);
    const keep = query.get("keep") === "1";
    query.delete("signin");
    query.delete("return");
    query.delete("keep");
    const rest = query.toString();
    try { window.history.replaceState(window.history.state, "", location.pathname + (rest ? `?${rest}` : "")); } catch { /* the address stays */ }
    if (target && state.auth && state.auth.kind === target.kind) location.replace(target.back);
    else if (target && !state.auth) {
      const first = why === "open" ? (target.title || "the project") : "";
      keepAgain({ kind: target.kind, repo: target.repo, remember: keep, back: target.back, first });
    }
  }
}

function editorUrl(branch, { seed = null } = {}) {
  const params = new URLSearchParams({ host: state.auth.kind, repo: state.auth.repo, branch });
  const row = state.rows.find((r) => r.branch === branch);
  const title = row ? row.title : state.meta.projects[branch]?.title;
  if (title && title !== titleOf(branch)) params.set("title", title);
  // Where it was last compiled (src/tex/meta.js), ahead of the browser's
  // own choice: the editor decides from it whether the machine boots.
  const entry = state.meta.projects[branch] || {};
  if (entry.engine) params.set("engine", entry.engine);
  if (entry.compiler) params.set("compiler", entry.compiler);
  if (entry.main) params.set("main", entry.main);
  if (seed) params.set("seed", seed);
  return `./editor.html?${params}`;
}

function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function svg(path) {
  return `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
}
const ICON = {
  copy: svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
  zip: svg('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'),
  archive: svg('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11h14V8M10 12h4"/>'),
  unarchive: svg('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11h14V8M12 17v-6M9.5 13.5L12 11l2.5 2.5"/>'),
  trash: svg('<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>'),
  restore: svg('<path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5"/>'),
  more: svg('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
  tag: svg('<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.2"/>'),
  pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  share: svg('<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5M17 8v6M14 11h6"/>')
};

// Pop-up menus: one open at a time, closed by a click elsewhere or Escape.
function closePops(except = null) {
  for (const p of document.querySelectorAll(".pop.open")) if (p !== except) p.classList.remove("open");
}
document.addEventListener("click", (e) => { if (!e.target.closest(".pop")) closePops(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePops(); });
function togglePop(pop) {
  const open = !pop.classList.contains("open");
  closePops(pop);
  pop.classList.toggle("open", open);
}

// ------------------------------------------------------------------ dialogs

/**
 * Ask for a name. Resolves with the text, or null when cancelled.
 * `preview(text)` returns [line, ok] to show under the field.
 */
function ask({ heading, label, value = "", go, note = "", preview = null, swatches = null, deletable = false }) {
  const dialog = $("askDialog");
  $("askHeading").textContent = heading;
  $("askLabel").textContent = label;
  $("askInput").value = value;
  $("askGo").textContent = go;
  $("askNote").textContent = note;
  $("askDelete").hidden = !deletable;
  let color = swatches ? swatches.value : null;
  const box = $("askSwatches");
  box.hidden = !swatches;
  box.replaceChildren();
  if (swatches) {
    for (const c of TAG_COLORS) {
      const b = document.createElement("button");
      b.type = "button";
      b.style.background = c;
      b.title = c;
      b.classList.toggle("on", c === color);
      b.addEventListener("click", () => { color = c; for (const x of box.children) x.classList.toggle("on", x === b); });
      box.append(b);
    }
  }
  const update = () => {
    const text = $("askInput").value.trim();
    const [line, ok] = preview ? preview(text) : ["", !!text];
    $("askPreview").textContent = line;
    $("askPreview").className = `preview${ok ? "" : " bad"}`;
    $("askGo").disabled = !ok;
  };
  $("askInput").oninput = update;
  update();
  // Escape closes without a value and leaves the last one standing.
  dialog.returnValue = "";
  dialog.showModal();
  $("askInput").select();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      if (dialog.returnValue === "delete") resolve({ delete: true });
      else resolve(dialog.returnValue === "go" ? { text: $("askInput").value.trim(), color } : null);
    }, { once: true });
  });
}

/** A yes-or-no question. Resolves true for yes. */
function confirmBox({ heading, body, list = [], note = "", go }) {
  const dialog = $("confirmDialog");
  $("confirmHeading").textContent = heading;
  $("confirmBody").textContent = body;
  $("confirmNote").textContent = note;
  $("confirmGo").textContent = go;
  const ul = $("confirmList");
  ul.replaceChildren(...list.map((t) => { const li = document.createElement("li"); li.textContent = t; return li; }));
  ul.hidden = !list.length;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "go"), { once: true }));
}

// ------------------------------------------------------------------ sign-in

function showSignin(step) {
  $("app").hidden = true;
  $("signin").hidden = false;
  $("tokenStep").hidden = step !== "token";
  $("repoStep").hidden = step !== "repo";
  if (step === "token") {
    if (state.auth) {
      $("hostKind").value = state.auth.kind;
      $("remember").checked = state.auth.remember;
    }
    $("tokenHint").innerHTML = TOKEN_HINTS[$("hostKind").value] || "";
    // Before checkBridge() knows whether GitHub's sign-in is offered (the box
    // starts hidden), only this browser's last way in may open the fold.
    openTokenFold({ offerKnown: false });
    checkBridge();
  }
}

/**
 * The access token's way in is folded while Sign in with GitHub is offered:
 * most people never use it, and it took half the card. It opens by itself
 * when it is the way in -- GitHub's sign-in not offered here (a local run
 * without the bridge), or this browser's last sign-in was a token's
 * (`rrd.signinWith`) -- and never closes on its own once opened.
 */
const SIGNIN_WITH = "rrd.signinWith";
function openTokenFold({ offerKnown = true } = {}) {
  let last = null;
  try { last = localStorage.getItem(SIGNIN_WITH); } catch { /* storage refused */ }
  if ((offerKnown && $("oauthBox").hidden) || last === "token") $("tokenFold").open = true;
}
function rememberSigninWith(way) {
  try { localStorage.setItem(SIGNIN_WITH, way); } catch { /* storage refused: the fold starts as for anyone */ }
}
$("tokenFold").addEventListener("toggle", () => { if ($("tokenFold").open) $("token").focus(); });

$("hostKind").addEventListener("change", () => {
  $("tokenHint").innerHTML = TOKEN_HINTS[$("hostKind").value] || "";
});

/**
 * GitHub's own sign-in is offered when something can relay its device flow:
 * the relay signin.json names for this hostname (src/host/signin.js; the
 * static site's), or the bridge on loopback when it runs and can do it.
 */
async function checkBridge() {
  state.signin = await signinReady;
  // Sign in with GitHub is the OAuth App; the GitHub App, where the site names one, is a link below it.
  $("githubAppSignIn").hidden = !(state.signin && state.signin.app && state.signin.web);
  if (state.signin) { $("oauthBox").hidden = false; openTokenFold(); return; }
  try {
    const status = await (await fetch(`${BRIDGE}/_bridge/status`, { signal: AbortSignal.timeout(1500) })).json();
    $("oauthBox").hidden = !status.github;
  } catch {
    $("oauthBox").hidden = true;
  }
  openTokenFold();
}

/** A token in hand, from either way in: who it is, then which repository. */
async function signedIn(kind, token, extra = {}) {
  const host = createHost(kind, { token, account: true, endpoint: API });
  const { login } = await host.account();
  state.auth = { kind, token: host.token, login, repo: "", remember: $("remember").checked, ...extra };
  writeAuth(stores(), state.auth);
  // Which way this browser came in, for the token fold next time.
  rememberSigninWith(state.signingWithToken ? "token" : "github");
  $("token").value = "";
  show($("signinMsg"), "");
  // A sign-in made again after one ended: back to the repository it had,
  // and to the project when the editor sent the page here, its host the
  // same as the one just signed in to.
  const again = readAgain({ take: true });
  if (again && again.kind === kind && again.repo) {
    state.auth.repo = again.repo;
    writeAuth(stores(), state.auth);
    if (again.back) { location.assign(again.back); return; }
    openProjects();
    return;
  }
  showSignin("repo");
  // From the sign-in as kept, so a GitHub App's expiring token is renewed for
  // the list as for everything after it (the host above only asked who it is).
  loadRepositories(hostFor(state.auth, { account: true }));
}

$("tokenStep").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!$("token").value.trim()) { show($("signinMsg"), "Paste an access token, or sign in with GitHub.", "bad"); return; }
  $("signinGo").disabled = true;
  show($("signinMsg"), "Checking the token...");
  state.signingWithToken = true;
  try {
    await signedIn($("hostKind").value, $("token").value);
  } catch (err) {
    show($("signinMsg"), err.status === 401
      ? "The host did not accept that token. Check it was copied whole and has not expired."
      : err.message, "bad");
  } finally {
    state.signingWithToken = false;
    $("signinGo").disabled = false;
  }
});

/** Bytes as base64url, without padding (PKCE's and state's alphabet). */
function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The web flow: this tab goes to GitHub's own sign-in page (a password and
 * two-factor there, or nothing when already signed in at github.com, then
 * Authorize once) and GitHub sends it back here with a code. The tab keeps
 * a random state, which the answer must carry back (no other page can
 * start a sign-in that ends in this one), and a PKCE verifier, whose hash
 * goes to GitHub: the relay exchanges a code only with its verifier, so a
 * code seen on the way is useless. Both stay in this tab's sessionStorage,
 * with "Keep me signed in" as it was ticked, which the page loses when it
 * leaves for GitHub.
 */
async function webSignIn({ viaApp = false } = {}) {
  // The OAuth App (every repository you can reach) unless asked for the
  // GitHub App (only the repositories you install it on, tokens renewed),
  // when the site names one.
  const app = viaApp && state.signin.app ? state.signin.app : null;
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const st = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const redirect = location.origin + location.pathname;
  sessionStorage.setItem(WEB_KEY, JSON.stringify({
    state: st, verifier, redirect, remember: $("remember").checked, search: location.search, at: Date.now(), app: !!app
  }));
  const url = new URL(state.signin.authorize);
  // A GitHub App's reach is its permissions and installations; it takes no scope.
  url.search = new URLSearchParams({
    client_id: app ? app.clientId : state.signin.clientId, redirect_uri: redirect,
    ...(app ? {} : { scope: state.signin.scope }),
    state: st, code_challenge: challenge, code_challenge_method: "S256"
  }).toString();
  show($("signinMsg"), "Going to GitHub to sign in...");
  location.assign(url.href);
}

/** Back from GitHub: the answer checked against this tab's record, then the code exchanged at the relay. */
async function finishWebSignIn({ code, state: st, error, saved }) {
  showSignin("token");
  $("hostKind").value = "github";
  if (saved && typeof saved.remember === "boolean") $("remember").checked = saved.remember;
  try {
    if (!saved || saved.state !== st || !(Date.now() - saved.at < 15 * 60 * 1000)) {
      throw new Error("This sign-in did not start in this tab, or took too long. Press Sign in with GitHub again.");
    }
    if (error) throw new Error(error === "access_denied" ? "You declined it at GitHub." : `GitHub did not sign you in (${error}).`);
    show($("signinMsg"), "Finishing the sign-in with GitHub...");
    const signin = state.signin || await loadSignin();
    if (!signin || !signin.web) throw new Error("This site cannot finish a sign-in with GitHub. Press Sign in with GitHub again.");
    const response = await fetch(`${signin.relay}/login/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: saved.app && signin.app ? signin.app.clientId : signin.clientId,
        code, redirect_uri: saved.redirect, code_verifier: saved.verifier })
    });
    const answer = await response.json().catch(() => ({}));
    if (!answer.access_token) {
      throw new Error(answer.error === "bad_verification_code"
        ? "GitHub's sign-in code had expired. Press Sign in with GitHub again."
        : answer.error === "web_flow_not_configured"
          ? "The sign-in relay has no client secret yet, so it cannot finish a sign-in with GitHub."
          : `GitHub did not sign you in (${answer.error_description || answer.error || `HTTP ${response.status}`}).`);
    }
    // The GitHub App only if it was its client that signed in.
    await signedIn("github", answer.access_token, appFields(answer, Date.now(), !!(saved.app && signin.app)));
  } catch (err) {
    show($("signinMsg"), err.message, "bad");
  }
}

$("githubAppSignIn").addEventListener("click", () => {
  webSignIn({ viaApp: true }).catch((err) => show($("signinMsg"), err.message, "bad"));
});

/**
 * GitHub's device flow, one of two ways: run in this page against the relay
 * (DeviceLogin, the same client the bridge runs), or asked of the bridge.
 * Either answers start() with a code to type and poll() with the same
 * statuses.
 */
function deviceFlow() {
  if (state.signin) {
    const login = new DeviceLogin({ clientId: state.signin.clientId, scope: state.signin.scope, base: state.signin.relay });
    return { start: () => login.start(), poll: (handle) => login.poll(handle), forgotten: "This sign-in was lost. Press Sign in with GitHub again." };
  }
  return {
    start: async () => (await fetch(`${BRIDGE}/_bridge/github/start`)).json(),
    poll: async (handle) => (await fetch(`${BRIDGE}/_bridge/github/poll?handle=${encodeURIComponent(handle)}`)).json(),
    forgotten: "The bridge has forgotten this sign-in. Press Sign in with GitHub again."
  };
}

// A code to type at github.com, and this page asks until GitHub says yes,
// no, or the code expires.
$("githubSignIn").addEventListener("click", async () => {
  // GitHub's own sign-in page, when the relay holds the secret for it.
  if (state.signin && state.signin.web) {
    webSignIn().catch((err) => show($("signinMsg"), err.message, "bad"));
    return;
  }
  const button = $("githubSignIn");
  button.disabled = true;
  const flow = deviceFlow();
  try {
    const started = await flow.start();
    if (started.error) throw new Error(started.detail ? `${started.error}: ${started.detail}` : started.error);
    $("deviceUserCode").textContent = started.userCode;
    $("deviceLink").href = started.verificationUri;
    $("deviceLink").textContent = started.verificationUri;
    $("deviceCode").hidden = false;
    show($("signinMsg"), "Waiting for you to sign in at GitHub.");
    window.open(started.verificationUri, "_blank", "noopener");
    const every = Math.max(1, Number(started.interval) || 5) * 1000;
    const until = Date.now() + (Number(started.expiresIn) || 900) * 1000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, every));
      const result = await flow.poll(started.handle);
      if (result.status === "pending") continue;
      if (result.status === "done") {
        $("deviceCode").hidden = true;
        $("hostKind").value = "github";
        await signedIn("github", result.token);
        return;
      }
      throw new Error({
        denied: "You declined it at GitHub.",
        expired: "The code expired. Press Sign in with GitHub again.",
        unknown: flow.forgotten
      }[result.status] || `${result.error || result.status}${result.description ? ": " + result.description : ""}`);
    }
    throw new Error("The code expired before it was entered.");
  } catch (err) {
    $("deviceCode").hidden = true;
    show($("signinMsg"), err.message, "bad");
  } finally {
    button.disabled = false;
  }
});

let repositories = [];

async function loadRepositories(host = hostFor(state.auth, { account: true })) {
  // No repository remembered in this browser: a first sign-in here, offered
  // to make one or to open one that already holds projects (repoMode()).
  const first = !state.auth.repo;
  $("repoList").innerHTML = `<div class="empty">${first ? "Looking for your projects..." : "Loading your repositories..."}</div>`;
  closeCreate();
  repoMode("loading");
  showInvitations($("repoInvites"));
  // A GitHub App sees only the repositories it is installed on: where to add more.
  const signin = await signinReady;
  const install = state.auth.app && signin && signin.app ? signin.app.install : null;
  $("repoInstall").hidden = !install;
  if (install) $("repoInstallLink").href = install;
  $("repoFilter").value = state.auth.repo || "";
  $("repoFilter").focus();
  try {
    // A GitHub App sign-in: only where the app is installed (GitHubHost.repositories()).
    repositories = (await host.repositories({ installed: !!state.auth.app }))
      .filter((r) => r.canWrite)
      .sort((a, b) => String(b.when || "").localeCompare(String(a.when || "")));
  } catch (err) {
    repositories = [];
    show($("repoMsg"), `Could not list repositories (${err.message}). Type owner/repo instead.`, "idle");
    renderRepositories();
    repoMode("list");
    return;
  }
  renderRepositories();
  if (first) {
    // One that already holds projects (another browser, another device): open
    // it, rather than make a second. One lookup each, in parallel.
    const found = await findProjectRepositories(repositories, {
      login: state.auth.login,
      has: async (fullName) => !!(await hostFor({ ...state.auth, repo: fullName }).resolveRef(META_REF))
    });
    if (found.length) repoMode("welcome", { found: found[0] });
    else repoMode(state.auth.app ? "start-app" : "start");
    return;
  }
  repoMode("list");
  // Nothing to choose from: the way to make one, open already.
  if (!repositories.length && !state.auth.app) {
    openCreate("You have no repository yet. Make one here: it holds all your projects, one branch each, and most people need only one.");
  }
}

/**
 * The repository step's way in:
 * - "start": a first sign-in with no repository holding projects -- the
 *   form to make one (named DEFAULT_REPO_NAME, or numbered when the account
 *   has that name already), the list one fold away;
 * - "start-app": the same through the GitHub App, which cannot make a
 *   repository it would then reach: GitHub's own page, the name and Private
 *   filled in, then install the app on it and refresh the list;
 * - "welcome": one already holds projects -- Open it, the rest one fold away;
 * - "list": every repository, as when it is chosen again from the project list.
 */
function repoMode(mode, { found = "" } = {}) {
  const count = repositories.length;
  const titles = { start: "Where your projects will live", "start-app": "Where your projects will live", welcome: "Welcome back" };
  $("repoTitle").textContent = titles[mode] || "Choose a repository";
  $("repoLead").textContent = mode === "start"
    ? "One repository holds all your projects, one branch each. Most people need only one; private is best for papers and CVs."
    : mode === "start-app" ? "Make it on GitHub, then install TeXBranch on it and refresh the list below."
    : mode === "welcome" ? `${found} already holds your projects.`
    : "Your projects live here, one branch each. Use a repository you keep for papers; a private one is best.";
  const name = suggestRepoName(repositories, state.auth.login || "", DEFAULT_REPO_NAME);
  $("repoFound").hidden = !(mode === "welcome" || mode === "start-app");
  $("repoOpenFound").textContent = mode === "welcome" ? `Open ${found}` : `Create ${name} on GitHub`;
  $("repoOpenFound").dataset.repo = mode === "welcome" ? found : "";
  $("repoOpenFound").dataset.name = name;
  $("repoBrowse").open = mode === "list" || mode === "loading" || mode === "start-app";
  $("repoBrowseSummary").textContent = mode === "welcome" ? `Or choose another repository${count ? ` (${count})` : ""}`
    : mode === "list" || mode === "loading" ? `Your repositories${count ? ` (${count})` : ""}`
    : `Or use one of your repositories${count ? ` (${count})` : ""}`;
  if (mode === "start") {
    $("repoNewName").value = name;
    openCreate("Its name is up to you.");
  }
}

$("repoOpenFound").addEventListener("click", () => {
  const repo = $("repoOpenFound").dataset.repo;
  if (repo) { chooseRepository(repo); return; }
  // Through the GitHub App: GitHub's page, filled in (name, visibility).
  const url = `${NEW_REPO_PAGE}?${new URLSearchParams({ name: $("repoOpenFound").dataset.name, visibility: "private",
    description: "LaTeX projects, one branch each (TeXBranch)" })}`;
  window.open(url, "_blank", "noopener");
  show($("repoMsg"), "Make it on GitHub, then add TeXBranch to it with “Add or remove repositories” below and refresh this list.");
});

// ------------------------------------------------------------------ a new repository

// Where a GitHub App sign-in makes one: the app cannot create a repository it
// would then reach, unless it is installed on all of the user's.
const NEW_REPO_PAGE = "https://github.com/new";

function openCreate(lead = "One repository holds all your projects, one branch each. Most people need only one.") {
  $("repoCreateLead").textContent = lead;
  $("repoCreate").hidden = false;
  $("repoNew").hidden = true;
  // One green button at a time: the form's own.
  $("repoGo").hidden = true;
  $("repoNewName").focus();
  $("repoNewName").select();
}

function closeCreate() {
  $("repoCreate").hidden = true;
  $("repoNew").hidden = false;
  $("repoGo").hidden = false;
}

$("repoNew").addEventListener("click", () => {
  if (state.auth.app) {
    window.open(NEW_REPO_PAGE, "_blank", "noopener");
    show($("repoMsg"), "Make it on GitHub, then add TeXBranch to it with \u201cAdd or remove repositories\u201d below and refresh this list.");
    return;
  }
  openCreate();
});
$("repoCreateCancel").addEventListener("click", closeCreate);
$("repoRefresh").addEventListener("click", () => loadRepositories());
// Enter in the name makes the repository; left alone it would submit the
// step's form, which opens whatever the filter names.
$("repoNewName").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); $("repoCreateGo").click(); }
});
$("repoCreateGo").addEventListener("click", async () => {
  const name = $("repoNewName").value.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(name) || /^\.+$/.test(name)) {
    show($("repoMsg"), "A repository's name is letters, digits, dots, dashes and underscores.", "bad");
    return;
  }
  $("repoCreateGo").disabled = true;
  show($("repoMsg"), `Making ${name}...`);
  try {
    const made = await hostFor(state.auth, { account: true }).createRepository({ name, private: $("repoNewPrivate").checked });
    repositories.unshift({ fullName: made.fullName, private: made.private, visibility: made.visibility, canWrite: true, when: new Date().toISOString() });
    closeCreate();
    renderRepositories();
    await chooseRepository(made.fullName);
  } catch (err) {
    show($("repoMsg"), err.message, "bad");
  } finally {
    $("repoCreateGo").disabled = false;
  }
});

/** Yours first, then the ones someone else owns and lets you write to: Overleaf's "Shared with you". */
function renderRepositories() {
  const q = $("repoFilter").value.trim().toLowerCase();
  const list = repositories.filter((r) => !q || r.fullName.toLowerCase().includes(q));
  const box = $("repoList");
  box.replaceChildren();
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = q.includes("/")
      ? `Press Open to use ${$("repoFilter").value.trim()}.`
      : repositories.length ? "No repository matches."
        : state.auth.app ? "TeXBranch is not installed on a repository you can write to yet: add one with the link below."
          : "No repository you can write to yet: make one below.";
    box.append(empty);
    return;
  }
  const login = (state.auth.login || "").toLowerCase();
  const mine = list.filter((r) => r.fullName.split("/")[0].toLowerCase() === login);
  const shared = list.filter((r) => !mine.includes(r));
  for (const [label, group] of [["Your repositories", mine], ["Shared with you", shared]]) {
    if (!group.length) continue;
    const head = document.createElement("div");
    head.className = "grp";
    head.textContent = label;
    box.append(head);
    for (const r of group.slice(0, 200)) {
      const b = document.createElement("button");
      b.type = "button";
      // Who can read it, unless anyone can: "internal" (every signed-in user
      // of the host) was listed as private on GitLab.
      const visibility = r.visibility || (r.private ? "private" : "public");
      b.innerHTML = `<span class="mono"></span>${visibility !== "public" ? '<span class="tag-pill"></span>' : ""}<span class="when"></span>`;
      b.querySelector(".mono").textContent = r.fullName;
      if (visibility !== "public") b.querySelector(".tag-pill").textContent = visibility;
      b.querySelector(".when").textContent = r.when ? relativeTime(Date.parse(r.when)) : "";
      b.addEventListener("click", () => chooseRepository(r.fullName));
      box.append(b);
    }
  }
}

$("repoFilter").addEventListener("input", renderRepositories);
$("repoBack").addEventListener("click", () => showSignin("token"));
$("repoStep").addEventListener("submit", (event) => {
  event.preventDefault();
  const typed = $("repoFilter").value.trim().replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
  const q = typed.toLowerCase();
  const only = repositories.filter((r) => r.fullName.toLowerCase().includes(q));
  chooseRepository(typed.includes("/") ? typed : only.length === 1 ? only[0].fullName : typed);
});

async function chooseRepository(fullName) {
  const [owner, repo, extra] = String(fullName).split("/");
  if (!owner || !repo || extra) {
    show($("repoMsg"), "Name the repository as owner/repo.", "bad");
    return;
  }
  $("repoGo").disabled = true;
  show($("repoMsg"), `Opening ${owner}/${repo}...`);
  try {
    const host = hostFor({ ...state.auth, repo: `${owner}/${repo}` });
    const info = await host.validate();
    if (!info.canWrite) throw new Error(`the token cannot write to ${owner}/${repo}; projects need write access`);
    state.auth = { ...state.auth, repo: `${owner}/${repo}`, login: info.login || state.auth.login };
    writeAuth(stores(), state.auth);
    show($("repoMsg"), "");
    openProjects();
  } catch (err) {
    show($("repoMsg"), err.status === 404 ? `${owner}/${repo} was not found, or the token cannot see it.` : err.message, "bad");
  } finally {
    $("repoGo").disabled = false;
  }
}

// ------------------------------------------------------------------ the list

function openProjects() {
  $("signin").hidden = true;
  $("app").hidden = false;
  $("repoName").textContent = state.auth.repo;
  $("whoami").textContent = state.auth.login ? `signed in as ${state.auth.login}` : "";
  state.host = hostFor(state.auth);
  state.listing = null;
  state.rows = [];
  state.selected.clear();
  writes.confirmed = emptyMeta();
  state.meta = shownMeta();
  refresh();
  showInvitations($("appInvites"));
}

/**
 * Invitations to the signed-in account (GitHub's: the other hosts add people
 * at once), with Accept and Decline, so an invited person need not find the
 * host's email. Accepted, the repository can be opened from here. Quiet when
 * there are none or they cannot be read.
 */
async function showInvitations(box) {
  box.hidden = true;
  let list = [];
  try { list = await hostFor(state.auth, { account: true }).invitationsToMe(); } catch { return; }
  // Emptied once the answer is here: asked for twice, each listed them all.
  box.replaceChildren();
  for (const invitation of list) {
    const row = document.createElement("div");
    row.className = "invite";
    const what = document.createElement("span");
    what.className = "what";
    what.textContent = `${invitation.from || "Someone"} invited you to ${invitation.repo}: its projects open here once you accept.`;
    const yes = Object.assign(document.createElement("button"), { type: "button", className: "btn primary", textContent: "Accept" });
    const no = Object.assign(document.createElement("button"), { type: "button", className: "btn", textContent: "Decline" });
    const answer = async (accept) => {
      yes.disabled = no.disabled = true;
      try {
        await hostFor(state.auth, { account: true }).answerInvitation(invitation.id, accept);
      } catch (err) {
        what.textContent = `The invitation to ${invitation.repo} could not be answered: ${err.message}`;
        yes.disabled = no.disabled = false;
        return;
      }
      if (!accept) { row.remove(); box.hidden = !box.children.length; return; }
      what.textContent = `You can now open the projects in ${invitation.repo}.`;
      yes.remove();
      no.remove();
      const open = Object.assign(document.createElement("button"), { type: "button", className: "btn primary", textContent: `Open ${invitation.repo}` });
      open.addEventListener("click", () => chooseRepository(invitation.repo));
      row.append(open);
    };
    yes.addEventListener("click", () => answer(true));
    no.addEventListener("click", () => answer(false));
    row.append(what, yes, no);
    box.append(row);
  }
  box.hidden = !list.length;
}

function rebuildRows() {
  state.rows = state.listing ? withMeta(projectsOf(state.listing), state.meta) : [];
  const live = new Set(state.rows.map((p) => p.branch));
  for (const b of [...state.selected]) if (!live.has(b)) state.selected.delete(b);
}

async function refresh() {
  // Another repository can be opened while this one is listed. The late
  // answer then replaced its list, and Delete forever on a row of it would
  // have gone to the repository open now.
  const host = state.host;
  const current = () => host === state.host;
  state.busy = true;
  $("refresh").disabled = true;
  if (!state.listing) $("rows").innerHTML = '<tr class="skeleton"><td></td><td colspan="3">Loading projects...</td></tr>';
  try {
    const [listing, record] = await Promise.all([
      host.listBranches(),
      // Titles and tags are a hint: a record that cannot be read leaves the
      // list with branch names, and says so.
      readMeta(host).catch((err) => { if (current()) banner(`Titles and tags could not be read: ${err.message}`, "bad"); return null; })
    ]);
    if (!current()) return;
    state.listing = listing;
    if (record) writes.confirmed = record.meta;
    state.meta = shownMeta();
    rebuildRows();
    if (listing.branches.length && !listing.branches.some((b) => b.when)) {
      banner("This token cannot ask for the branches' times, so the list is sorted by name.");
    }
  } catch (err) {
    if (current()) banner(`Could not list the projects: ${err.message}`, "bad");
  } finally {
    // A repository opened since has a reading of its own under way.
    if (current()) {
      state.busy = false;
      $("refresh").disabled = false;
      render();
    }
  }
}

/**
 * The record's writes, one at a time, and what the list shows meanwhile:
 * the record as the branch last confirmed it, with every change not yet
 * written laid over it in order. On github.com a write takes 3-4.5 s (eight
 * requests), and writes made side by side each showed their own answer when
 * it came: an archive finishing after the trash clicked behind it put the
 * project back in Archived, and the trash vanished from the page though both
 * landed on the branch. Measured in tools/smoke-projects.mjs --real.
 */
const writes = { confirmed: emptyMeta(), pending: [], chain: Promise.resolve() };

function shownMeta() {
  return writes.pending.filter((entry) => entry.host === state.host)
    .reduce((m, entry) => normalizeMeta(entry.change(m)), writes.confirmed);
}

function showMeta() {
  state.meta = shownMeta();
  rebuildRows();
  render();
}

/**
 * Change the record: shown at once, then written after the writes before it.
 * A write that fails is said, and its change taken off the page.
 */
function changeMeta(change, message) {
  // The repository it was made in, whichever is open when its turn comes.
  const host = state.host;
  const entry = { change, host };
  writes.pending.push(entry);
  showMeta();
  const done = writes.chain.then(async () => {
    try {
      const record = await updateMeta(host, change, { message });
      if (host === state.host) writes.confirmed = record;
      return true;
    } catch (err) {
      banner(`Could not save that: ${err.message}`, "bad");
      return false;
    } finally {
      writes.pending.splice(writes.pending.indexOf(entry), 1);
      showMeta();
    }
  });
  writes.chain = done;
  return done;
}

// Leaving with a change not yet on the branch would lose it.
addEventListener("beforeunload", (event) => {
  if (writes.pending.length) { event.preventDefault(); event.returnValue = ""; }
});

const VIEW_TITLES = { all: "All projects", open: "Open in a tab", archived: "Archived projects", trash: "Trash" };

function inView(p, view = state.view) {
  if (view === "trash") return !!p.trashed;
  if (p.trashed) return false;
  if (view === "archived") return p.archived;
  if (p.archived) return false;
  if (view === "open") return p.open;
  if (view.startsWith("tag:")) return p.tags.includes(view.slice(4));
  return true;
}

function visible() {
  const q = state.query.toLowerCase();
  const list = state.rows.filter((p) => inView(p) &&
    (!q || p.title.toLowerCase().includes(q) || p.branch.toLowerCase().includes(q) || p.tags.some((t) => t.toLowerCase().includes(q))));
  const { key, desc } = state.sort;
  return [...list].sort((a, b) => {
    const r = key === "title"
      ? a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true })
      : (a.when ?? -Infinity) - (b.when ?? -Infinity);
    return desc ? -r : r;
  });
}

function render() {
  const count = (view) => state.rows.filter((p) => inView(p, view)).length || "";
  $("countAll").textContent = count("all");
  $("countOpen").textContent = count("open");
  $("countArchived").textContent = count("archived");
  $("countTrash").textContent = count("trash");
  for (const b of document.querySelectorAll(".nav [data-view]")) b.classList.toggle("active", b.dataset.view === state.view);
  renderTagNav();
  const tag = state.view.startsWith("tag:") ? state.view.slice(4) : null;
  if (tag) {
    $("viewTitle").innerHTML = '<span class="dot"></span><span></span>';
    $("viewTitle").firstChild.style.background = state.meta.tags[tag]?.color || "var(--ink-3)";
    $("viewTitle").lastChild.textContent = tag;
  } else {
    $("viewTitle").textContent = VIEW_TITLES[state.view];
  }
  for (const b of document.querySelectorAll("th button.sort")) {
    const on = b.dataset.sort === state.sort.key;
    b.classList.toggle("on", on);
    b.querySelector(".arrow").textContent = on && !state.sort.desc ? "↑" : "↓";
  }

  const list = visible();
  const rows = $("rows");
  rows.replaceChildren();
  if (!state.listing) return;
  if (!list.length) rows.append(emptyRow());
  const now = Date.now();
  for (const p of list) rows.append(row(p, now));

  $("foot").textContent = list.length
    ? `Showing ${list.length} project${list.length === 1 ? "" : "s"}${state.view === "trash" ? ". Projects stay in the trash until they are deleted forever." : "."}`
    : "";
  const chosen = state.selected.size;
  const trash = state.view === "trash";
  $("bulk").hidden = chosen === 0;
  $("bulkCount").textContent = `${chosen} selected`;
  $("bulkRestore").hidden = !trash;
  $("bulkTag").hidden = trash;
  $("bulkArchive").hidden = trash;
  $("bulkArchive").lastChild.textContent = state.view === "archived" ? "Unarchive" : "Archive";
  $("bulkTrash").lastChild.textContent = trash ? "Delete forever" : "Move to trash";
  $("selectAll").checked = list.length > 0 && list.every((p) => state.selected.has(p.branch));
  $("selectAll").indeterminate = !$("selectAll").checked && list.some((p) => state.selected.has(p.branch));
}

function emptyRow() {
  const tr = document.createElement("tr");
  const td = document.createElement("td");
  td.colSpan = 4;
  const words = {
    archived: ["Nothing archived", "Archived projects are kept out of the list without being deleted."],
    trash: ["The trash is empty", "Projects moved to the trash wait here until they are restored or deleted forever."],
    open: ["No project is open", "A project shows here while a tab holds its machine."]
  }[state.view] || (state.view.startsWith("tag:")
    ? ["No project has this tag", "Tag a project from its menu, or select several and press Tags."]
    : state.query ? ["No project matches", "Nothing here matches what you searched for."] : null);
  if (words && (state.rows.length || state.view !== "all")) {
    td.innerHTML = '<div class="empty-state"><h3></h3><p></p></div>';
    td.querySelector("h3").textContent = words[0];
    td.querySelector("p").textContent = words[1];
  } else {
    td.innerHTML = '<div class="empty-state"><h3>No projects yet</h3><p></p><button class="btn primary" type="button" data-first>Create your first project</button></div>';
    td.querySelector("p").textContent = `A project is a branch of ${state.auth.repo} holding your files and the machine that compiles them.`;
    td.querySelector("[data-first]").addEventListener("click", () => newProject("blank"));
  }
  tr.append(td);
  return tr;
}

function renderTagNav() {
  const box = $("tagNav");
  box.replaceChildren();
  const counts = tagCounts(state.rows.filter((p) => !p.trashed));
  const names = Object.keys(state.meta.tags).sort((a, b) => a.localeCompare(b));
  if (!names.length) {
    const none = document.createElement("div");
    none.className = "none";
    none.textContent = "Tags group projects. Make one with New tag.";
    box.append(none);
    return;
  }
  for (const name of names) {
    const rowEl = document.createElement("div");
    rowEl.className = "tagrow";
    rowEl.innerHTML = `<button class="go"><span class="dot"></span><span class="nm"></span><span class="count"></span></button><button class="icon-btn edit" title="Edit tag">${ICON.pencil}</button>`;
    const go = rowEl.querySelector(".go");
    go.classList.toggle("active", state.view === `tag:${name}`);
    go.querySelector(".dot").style.background = state.meta.tags[name].color;
    go.querySelector(".nm").textContent = name;
    go.querySelector(".count").textContent = counts[name] || "";
    go.addEventListener("click", () => { state.view = `tag:${name}`; state.selected.clear(); render(); });
    rowEl.querySelector(".edit").addEventListener("click", () => editTag(name));
    box.append(rowEl);
  }
}

function chip(name) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "chip";
  b.title = `Show the projects tagged ${name}`;
  b.innerHTML = '<span class="dot"></span><span></span>';
  b.firstChild.style.background = state.meta.tags[name]?.color || "var(--ink-3)";
  b.lastChild.textContent = name;
  b.addEventListener("click", () => { state.view = `tag:${name}`; state.selected.clear(); render(); });
  return b;
}

function row(p, now) {
  const tr = document.createElement("tr");
  if (state.selected.has(p.branch)) tr.classList.add("chosen");
  const trash = !!p.trashed;
  tr.innerHTML = `
    <td class="sel"><input type="checkbox" aria-label="Select"></td>
    <td><div class="title-cell"><a class="title"></a></div><div class="branch mono"></div></td>
    <td class="when"></td>
    <td class="acts"></td>`;
  const box = tr.querySelector("input");
  box.checked = state.selected.has(p.branch);
  box.addEventListener("change", () => {
    if (box.checked) state.selected.add(p.branch); else state.selected.delete(p.branch);
    render();
  });
  const a = tr.querySelector("a.title");
  a.textContent = p.title;
  a.href = editorUrl(p.branch);
  a.title = p.message ? `Last change: ${p.message}` : "";
  const cell = tr.querySelector(".title-cell");
  for (const t of p.tags) cell.append(chip(t));
  // Where it was last compiled (the projects record, src/tex/meta.js): it opens that way.
  if (p.engine && ENGINE_NAMES[p.engine]) {
    const pill = document.createElement("span");
    pill.className = `tag-pill engine ${p.engine}`;
    pill.textContent = ENGINE_NAMES[p.engine];
    pill.title = `Compiles on ${ENGINE_NAMES[p.engine]}${p.compiler ? ` with ${COMPILER_NAMES[p.compiler] || p.compiler}` : ""}` +
      `${p.main ? `, ${p.main} as the main document` : ""}; it opens that way`;
    cell.append(pill);
  }
  if (p.open) {
    const pill = document.createElement("span");
    pill.className = "tag-pill open";
    pill.textContent = "open in a tab";
    pill.title = "A tab holds this project's machine now. Opening it here waits for that tab to let go (up to 10 minutes after it closes).";
    cell.append(pill);
  }
  tr.querySelector(".branch").textContent = p.title === p.branch ? "" : p.branch;
  const when = tr.querySelector(".when");
  if (trash) {
    when.textContent = `trashed ${relativeTime(p.trashed, now)}`;
  } else if (p.when != null) {
    when.textContent = `${relativeTime(p.when, now)}${p.author ? ` by ${p.author === state.auth.login ? "you" : p.author}` : ""}`;
    when.title = new Date(p.when).toLocaleString();
  }

  const acts = tr.querySelector(".acts");
  const icon = (label, svgText, run, cls = "") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `icon-btn ${cls}`;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = svgText;
    b.addEventListener("click", run);
    acts.append(b);
  };
  const items = trash
    ? [["Restore", () => setBin([p], false)], ["Delete forever", () => deleteForever([p]), "danger"]]
    : [
        ["Share", () => share(p)],
        ["Rename", () => rename(p)],
        ["Tags", () => editTags([p])],
        ["Make a copy", () => copy(p)],
        ["Download .zip", () => downloadProjects([p])],
        null,
        [p.archived ? "Unarchive" : "Archive", () => setArchive([p], !p.archived)],
        ["Move to trash", () => setBin([p], true), "danger"]
      ];
  if (trash) {
    icon("Restore", ICON.restore, () => setBin([p], false));
    icon("Delete forever", ICON.trash, () => deleteForever([p]), "danger");
  } else {
    icon("Share", ICON.share, () => share(p));
    icon("Make a copy", ICON.copy, () => copy(p));
    icon("Download .zip", ICON.zip, () => downloadProjects([p]));
    icon(p.archived ? "Unarchive" : "Archive", p.archived ? ICON.unarchive : ICON.archive, () => setArchive([p], !p.archived));
    icon("Move to trash", ICON.trash, () => setBin([p], true), "danger");
  }
  const pop = document.createElement("span");
  pop.className = "pop right";
  pop.innerHTML = `<button type="button" class="icon-btn more" title="More" aria-label="More">${ICON.more}</button><div class="pop-menu"></div>`;
  const menu = pop.querySelector(".pop-menu");
  for (const item of items) {
    if (!item) { menu.append(document.createElement("hr")); continue; }
    const [label, run, cls] = item;
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener("click", () => { closePops(); run(); });
    menu.append(b);
  }
  pop.firstChild.addEventListener("click", (e) => { e.stopPropagation(); togglePop(pop); });
  acts.append(pop);
  return tr;
}

// ------------------------------------------------------------------ actions

const taken = () => new Set((state.listing?.branches || []).map((b) => b.name));

/**
 * A free branch for a title: its slug, or "project" for a title with no
 * letters git takes, then -2, -3... past the names in use. A reserved name
 * (a helper's suffix, the record's branch) gets "-project" first.
 */
function branchFor(title) {
  const names = taken();
  let base = slugify(title) || "project";
  if (branchProblem(base, new Set())) base = `${base}-project`;
  if (!branchProblem(base, names)) return base;
  for (let n = 2; ; n++) if (!branchProblem(`${base}-${n}`, names)) return `${base}-${n}`;
}

function branchPreview(text) {
  if (!text) return ["", false];
  return [`Branch: ${branchFor(text)}`, true];
}

/**
 * Make a project: a branch name, the title if the branch name does not say
 * it, the first files left for the editor, and the editor opened on it.
 */
async function createProject(title, seed = null) {
  const branch = branchFor(title);
  banner(`Creating ${title}...`);
  if (title !== titleOf(branch)) {
    // A title the branch cannot spell (another script, punctuation) is kept
    // in the record; a failure leaves the branch name as the title.
    if (!await changeMeta((m) => setTitle(m, branch, title, titleOf(branch)), `projects: name ${branch}`)) {
      banner(`The title could not be saved; the project is named ${branch}.`, "bad");
    }
  }
  let id = null;
  if (seed) {
    try { id = await putSeed(idbSeedStore(), { branch, files: seed.files, main: seed.main }); }
    catch (err) { banner(`The files could not be handed to the editor: ${err.message}`, "bad"); return; }
  }
  location.href = editorUrl(branch, { seed: id });
}

async function newProject(kind, { title = "", seed = null, heading = "New project" } = {}) {
  const answer = await ask({
    heading, label: "Project name", value: title, go: "Create", preview: branchPreview,
    note: seed
      ? `The project starts with ${seed.files.length} file${seed.files.length === 1 ? "" : "s"}. They reach the repository with the first sync.`
      : "Opens the editor on a new machine with a one-page document. The branch is created by its first sync."
  });
  if (!answer) return;
  await createProject(answer.text, seed);
}

for (const b of document.querySelectorAll("[data-new]")) {
  b.addEventListener("click", () => {
    closePops();
    if (b.dataset.new === "blank") newProject("blank");
    else if (b.dataset.new === "template") openTemplates();
    else $("zipInput").click();
  });
}
$("newProject").addEventListener("click", (e) => { e.stopPropagation(); togglePop($("newWrap")); });

function openTemplates() {
  const gallery = $("gallery");
  gallery.replaceChildren();
  for (const t of TEMPLATES) {
    const b = document.createElement("button");
    b.type = "button";
    b.innerHTML = `<span class="glyph"></span><b></b><span></span>`;
    b.querySelector(".glyph").textContent = t.title.slice(0, 2).toUpperCase();
    b.querySelector("b").textContent = t.title;
    b.querySelector("span:last-child").textContent = t.description;
    b.addEventListener("click", () => {
      $("templateDialog").close("cancel");
      newProject("template", { title: t.title === "CV" ? "My CV" : `My ${t.title.toLowerCase()}`, seed: templateFiles(t.id), heading: `New project from the ${t.title.toLowerCase()} template` });
    });
    gallery.append(b);
  }
  $("templateDialog").showModal();
}

$("zipInput").addEventListener("change", async () => {
  const file = $("zipInput").files[0];
  $("zipInput").value = "";
  if (!file) return;
  try {
    const files = projectEntries(await unzip(new Uint8Array(await file.arrayBuffer())));
    if (!files.length) throw new Error(`${file.name} holds no files`);
    await newProject("zip", { title: file.name.replace(/\.zip$/i, ""), seed: { files, main: null }, heading: `New project from ${file.name}` });
  } catch (err) {
    banner(`Could not use ${file.name}: ${err.message}`, "bad");
  }
});

async function rename(p) {
  const answer = await ask({
    heading: "Rename project", label: "Project name", value: p.title, go: "Rename",
    note: `The branch stays ${p.branch}; only the name shown here and in the editor changes.`
  });
  if (!answer || answer.text === p.title) return;
  await changeMeta((m) => setTitle(m, p.branch, answer.text, titleOf(p.branch)), `projects: rename ${p.branch}`);
}

/** Who can reach the repository this project lives in, and its link (app/share.js). */
function share(p) {
  closePops();
  openShare({ host: state.host, kind: state.auth.kind, repo: state.auth.repo, branch: p.branch, title: p.title,
    me: state.auth.login || "", app: !!state.auth.app, settings: state.meta.projects[p.branch] || null });
}

async function copy(p) {
  const answer = await ask({
    heading: `Copy "${p.title}"`, label: "Name of the copy", value: `${p.title} (copy)`, go: "Copy", preview: branchPreview,
    note: "The copy starts as this project is on the branch now: its files, its history and its machine, with any packages it installed."
  });
  if (!answer) return;
  const branch = branchFor(answer.text);
  banner(`Copying ${p.title}...`);
  try {
    await copyProject(state.host, p.branch, branch);
    // Its title, and where it compiles: the original's engine and compiler.
    const settled = (m) => copySettings(m, p.branch, branch);
    const named = answer.text !== titleOf(branch);
    if (named || p.engine || p.compiler || p.main) {
      await changeMeta((m) => named ? setTitle(settled(m), branch, answer.text, titleOf(branch)) : settled(m), `projects: name ${branch}`);
    }
    banner(`Copied ${p.title} to ${answer.text}.`, "ok");
    await refresh();
  } catch (err) {
    banner(`Could not copy ${p.title}: ${err.message}`, "bad");
  }
}

async function downloadProjects(list) {
  const label = list.length === 1 ? list[0].title : `${list.length} projects`;
  banner(`Reading ${label} from the repository...`);
  try {
    const files = [];
    for (const p of list) {
      const own = await projectFiles(state.host, p.branch);
      for (const f of own) files.push(list.length === 1 ? f : { path: `${p.branch}/${f.path}`, bytes: f.bytes });
    }
    if (!files.length) {
      banner(`${label} has no files on the branch yet: they reach it with the first sync.`);
      return;
    }
    download(await zip(files), list.length === 1 ? `${list[0].branch}.zip` : "projects.zip");
    banner("");
  } catch (err) {
    banner(`Could not download ${label}: ${err.message}`, "bad");
  }
}

function setArchive(list, on) {
  for (const p of list) state.selected.delete(p.branch);
  return changeMeta((m) => list.reduce((acc, p) => setArchived(acc, p.branch, on), m),
    `projects: ${on ? "archive" : "unarchive"} ${list.map((p) => p.branch).join(", ")}`);
}

function setBin(list, on) {
  for (const p of list) state.selected.delete(p.branch);
  const when = Date.now();
  return changeMeta((m) => list.reduce((acc, p) => setTrashed(acc, p.branch, on ? when : null), m),
    `projects: ${on ? "trash" : "restore"} ${list.map((p) => p.branch).join(", ")}`);
}

async function deleteForever(list) {
  const open = list.filter((p) => p.open);
  if (open.length) {
    banner(`${open.map((p) => p.title).join(", ")} ${open.length === 1 ? "is" : "are"} open in a tab. Close ${open.length === 1 ? "it" : "them"} there first.`, "bad");
    return;
  }
  const yes = await confirmBox({
    heading: list.length === 1 ? `Delete "${list[0].title}" forever?` : `Delete ${list.length} projects forever?`,
    body: "These branches are removed from the repository:",
    list: list.flatMap(refsOf),
    note: "Their commits stay reachable on the host only until it collects them. Download a .zip first if you may want the files back.",
    go: "Delete forever"
  });
  if (!yes) return;
  banner(`Deleting ${list.length === 1 ? list[0].title : `${list.length} projects`}...`);
  const failed = [];
  const gone = [];
  for (const p of list) {
    try { await deleteProject(state.host, p); gone.push(p.branch); state.selected.delete(p.branch); }
    catch (err) { failed.push(`${p.title}: ${err.message}`); }
  }
  if (gone.length) await changeMeta((m) => gone.reduce(forget, m), `projects: forget ${gone.join(", ")}`);
  banner(failed.length ? `Not deleted: ${failed.join("; ")}` : "Deleted.", failed.length ? "bad" : "ok");
  await refresh();
}

/** Tags for one or more projects: a box per tag, ticked where every project has it. */
function editTags(list) {
  const dialog = $("tagsDialog");
  $("tagsHeading").textContent = list.length === 1 ? `Tags for "${list[0].title}"` : `Tags for ${list.length} projects`;
  const box = $("tagList");
  const initial = new Map();
  const draw = (names) => {
    box.replaceChildren();
    if (!names.length) {
      const none = document.createElement("div");
      none.className = "none";
      none.textContent = "No tags yet. Add one below.";
      box.append(none);
    }
    for (const name of names) {
      const label = document.createElement("label");
      label.innerHTML = '<input type="checkbox"><span class="dot"></span><span></span>';
      const input = label.firstChild;
      const have = list.filter((p) => p.tags.includes(name)).length;
      if (!initial.has(name)) initial.set(name, have === list.length ? "all" : have ? "some" : "none");
      input.checked = initial.get(name) === "all";
      input.indeterminate = initial.get(name) === "some";
      input.dataset.tag = name;
      label.querySelector(".dot").style.background = state.meta.tags[name]?.color || TAG_COLORS[0];
      label.lastChild.textContent = name;
      box.append(label);
    }
  };
  const names = Object.keys(state.meta.tags).sort((a, b) => a.localeCompare(b));
  draw(names);
  $("tagNewName").value = "";
  $("tagNewAdd").onclick = () => {
    const name = tagName($("tagNewName").value);
    if (!name) return;
    if (!names.includes(name)) { names.push(name); initial.set(name, "none"); }
    draw(names);
    const input = box.querySelector(`input[data-tag="${CSS.escape(name)}"]`);
    if (input) input.checked = true;
    $("tagNewName").value = "";
  };
  $("tagNewName").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("tagNewAdd").click(); } };
  dialog.returnValue = "";
  dialog.showModal();
  dialog.addEventListener("close", () => {
    if (dialog.returnValue !== "go") return;
    const changes = [];
    for (const input of box.querySelectorAll("input[data-tag]")) {
      const was = initial.get(input.dataset.tag);
      if (input.indeterminate) continue;
      if (input.checked && was !== "all") changes.push([input.dataset.tag, true]);
      if (!input.checked && was !== "none") changes.push([input.dataset.tag, false]);
    }
    if (!changes.length) return;
    changeMeta((m) => changes.reduce((acc, [tag, on]) => list.reduce((a, p) => setTagged(a, p.branch, tag, on), acc), m),
      `projects: tag ${list.map((p) => p.branch).join(", ")}`);
  }, { once: true });
}

async function editTag(name) {
  const answer = await ask({
    heading: "Edit tag", label: "Tag name", value: name, go: "Save", deletable: true,
    swatches: { value: state.meta.tags[name]?.color }
  });
  if (!answer) return;
  if (answer.delete) {
    const yes = await confirmBox({ heading: `Delete the tag "${name}"?`, body: "It is taken off every project. The projects themselves stay.", go: "Delete tag" });
    if (!yes) return;
    if (state.view === `tag:${name}`) state.view = "all";
    await changeMeta((m) => deleteTag(m, name), `projects: delete tag ${name}`);
    return;
  }
  const to = answer.text;
  if (state.view === `tag:${name}`) state.view = `tag:${to}`;
  await changeMeta((m) => setTagColor(renameTag(m, name, to), to, answer.color), `projects: edit tag ${to}`);
}

$("newTag").addEventListener("click", async () => {
  const answer = await ask({ heading: "New tag", label: "Tag name", go: "Create", swatches: { value: TAG_COLORS[Object.keys(state.meta.tags).length % TAG_COLORS.length] } });
  if (!answer) return;
  await changeMeta((m) => setTagColor(addTag(m, answer.text), tagName(answer.text), answer.color), `projects: new tag ${answer.text}`);
});

const selectedRows = () => state.rows.filter((p) => state.selected.has(p.branch));
$("bulkZip").addEventListener("click", () => downloadProjects(selectedRows()));
$("bulkTag").addEventListener("click", () => editTags(selectedRows()));
$("bulkArchive").addEventListener("click", () => setArchive(selectedRows(), state.view !== "archived"));
$("bulkRestore").addEventListener("click", () => setBin(selectedRows(), false));
$("bulkTrash").addEventListener("click", () => (state.view === "trash" ? deleteForever(selectedRows()) : setBin(selectedRows(), true)));

$("selectAll").addEventListener("change", () => {
  for (const p of visible()) {
    if ($("selectAll").checked) state.selected.add(p.branch); else state.selected.delete(p.branch);
  }
  render();
});

for (const b of document.querySelectorAll("th button.sort")) {
  b.addEventListener("click", () => {
    const key = b.dataset.sort;
    state.sort = state.sort.key === key ? { key, desc: !state.sort.desc } : { key, desc: key === "when" };
    render();
  });
}

for (const b of document.querySelectorAll(".nav [data-view]")) {
  b.addEventListener("click", () => { state.view = b.dataset.view; state.selected.clear(); render(); });
}

$("search").addEventListener("input", () => { state.query = $("search").value.trim(); render(); });
$("refresh").addEventListener("click", () => { if (!state.busy) refresh(); });

$("changeRepo").addEventListener("click", () => {
  state.listing = null;
  state.rows = [];
  state.selected.clear();
  showSignin("repo");
  loadRepositories();
});

// Signing out takes the sign-in, the Suggest fix key and this browser's
// copies of the projects (src/tex/signout.js). Edits a closed or crashed
// editor left unsent exist nowhere else, so they are named and asked about.
$("signOut").addEventListener("click", async () => {
  const journalStore = idbJournalStore();
  const owed = journalStore ? await pendingEdits(journalStore).catch(() => []) : [];
  if (owed.length) {
    const shown = owed.slice(0, 8).map((e) => { const { repo, branch } = describeScope(e.scope); return `${repo} ${branch}: ${e.path}`; });
    if (owed.length > shown.length) shown.push(`and ${owed.length - shown.length} more`);
    const yes = await confirmBox({
      heading: "Remove edits that never reached their branch?",
      body: `This browser keeps ${owed.length === 1 ? "an edit" : `${owed.length} edits`} from an editor closed or stopped before it synced. Signing out removes ${owed.length === 1 ? "it" : "them"} with the rest of this browser's copies of your projects.`,
      list: shown,
      note: "To keep one, cancel and open its project: the editor offers it back, and it then syncs.",
      go: "Sign out and remove"
    });
    if (!yes) return;
  }
  // A renewal still on its way must not bring the sign-in back.
  await renewalWorker().forget();
  const { failed } = await signOut({ ...stores(), idb: globalThis.indexedDB || null });
  state.auth = null;
  state.host = null;
  state.listing = null;
  state.rows = [];
  state.selected.clear();
  showSignin("token");
  show($("signinMsg"), failed.length
    ? `Signed out, but this browser's copies in ${failed.join(", ")} could not be removed. Clearing this site's data in the browser's settings removes them.`
    : "Signed out, and this browser's copies of your projects are removed. An editor tab still open stays signed in until it is closed.",
    failed.length ? "bad" : "idle");
});

// The editor's theme key and toggle: light or dark, following the system
// until chosen.
function themeMode() {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function showTheme() {
  $("themeLabel").textContent = themeMode() === "dark" ? "Light theme" : "Dark theme";
}
$("themeBtn").addEventListener("click", () => {
  const next = themeMode() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("tex.theme", next); } catch { /* ignore */ }
  showTheme();
});
showTheme();

// Back from the editor (or another tab's change), the list is read again.
addEventListener("pageshow", (event) => { if (event.persisted && state.host) refresh(); });

// ------------------------------------------------------------------ start

if (webReturn) finishWebSignIn(webReturn);
else if (!state.auth) {
  showSignin("token");
  // Here because a sign-in ended: say so, with the choices it was made with.
  const again = readAgain();
  if (again) {
    if (again.kind && TOKEN_HINTS[again.kind]) { $("hostKind").value = again.kind; $("tokenHint").innerHTML = TOKEN_HINTS[again.kind]; }
    $("remember").checked = !!again.remember;
    if (again.first) show($("signinMsg"), openNote(again.first));
    else show($("signinMsg"), AGAIN_NOTE, "bad");
  }
}
else if (!state.auth.repo) { showSignin("repo"); loadRepositories(); }
else openProjects();
