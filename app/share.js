// The Share dialog: who can reach the repository a project lives in, adding
// and removing them, and the project's link. One module for both pages that
// offer it -- the projects page (a project's menu) and editor.html (tex.js
// opens it on the shell's "rrd-share" event, with the host it signed in
// with) -- so it makes its own markup and styles, from the tokens both pages
// define (--surface, --ink, --accent, ...).
//
// What it can promise follows from the hosts (src/host/adapter.js): access
// is to the whole repository, never one project, and people are added as
// writers, since every project needs write access to open. GitHub invites
// (the person accepts), GitLab and Codeberg add at once, and GitLab invites
// an email address. A sign-in that may not manage people -- not an admin of
// the repository, or the GitHub App, which does not ask for that permission
// -- is sent to the host's own page for it. The link carries no token: the
// person it is sent to signs in with their own account.

const STYLE = `
dialog.share { width: min(520px, calc(100vw - 32px)); padding: 0; border: 1px solid var(--rule); border-radius: 10px;
  background: var(--surface); color: var(--ink); box-shadow: var(--shadow, 0 10px 40px rgba(0,0,0,.25)); }
/* Left-aligned whatever the page does with its own dialogs' forms (editor.html right-aligns them, for their buttons). */
dialog.share form { margin: 0; padding: 20px 22px 18px; display: flex; flex-direction: column; gap: 12px; text-align: left; }
dialog.share h2 { margin: 0; font-size: 18px; }
dialog.share .share-lead { margin: 0; color: var(--ink-2); font-size: 13px; line-height: 1.5; }
dialog.share h3 { margin: 6px 0 0; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--ink-3); font-weight: 600; }
dialog.share .share-people { list-style: none; margin: 0; padding: 0; border: 1px solid var(--rule); border-radius: 8px; max-height: 240px; overflow: auto; }
dialog.share .share-people li { display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-top: 1px solid var(--rule-soft, var(--rule)); font-size: 13px; }
dialog.share .share-people li:first-child { border-top: 0; }
dialog.share .share-people .empty { color: var(--ink-3); }
dialog.share .share-face { width: 26px; height: 26px; border-radius: 50%; flex: none; background: var(--accent-soft); color: var(--accent);
  display: grid; place-items: center; font-weight: 700; font-size: 12px; overflow: hidden; }
dialog.share .share-face img { width: 100%; height: 100%; }
dialog.share .share-who { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
dialog.share .share-who small { color: var(--ink-3); margin-left: 6px; }
dialog.share .share-role { color: var(--ink-3); font-size: 12px; white-space: nowrap; }
dialog.share .share-row { display: flex; gap: 8px; }
dialog.share .share-row input { flex: 1; min-width: 0; padding: 7px 10px; border: 1px solid var(--rule); border-radius: 6px;
  background: var(--bg, var(--surface)); color: var(--ink); font: inherit; font-size: 13px; }
dialog.share .share-row input:focus { outline: none; border-color: var(--accent); }
dialog.share button { font: inherit; font-size: 13px; cursor: pointer; border-radius: 6px; padding: 6px 12px;
  border: 1px solid var(--rule); background: var(--surface); color: var(--ink); }
dialog.share button:hover { background: var(--surface-2, var(--surface)); }
dialog.share button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
dialog.share button.linkish { border: 0; background: none; padding: 2px 4px; color: var(--ink-3); font-size: 12px; }
dialog.share button.linkish:hover { color: var(--crit, var(--ink)); background: none; }
dialog.share button:disabled { opacity: .55; cursor: default; }
dialog.share .share-hint { margin: 0; color: var(--ink-3); font-size: 12px; line-height: 1.45; }
dialog.share .share-msg { margin: 0; padding: 8px 10px; border-radius: 6px; font-size: 13px; background: var(--surface-2, var(--surface)); }
dialog.share .share-msg.bad { background: var(--crit-soft, var(--surface-2)); color: var(--crit, var(--ink)); }
dialog.share .share-msg.ok { background: var(--accent-soft); color: var(--accent); }
dialog.share a { color: var(--accent); }
dialog.share .share-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 4px; }
`;

const HOSTS = { github: "GitHub", gitlab: "GitLab", forgejo: "Codeberg" };
const ROLES = { owner: "Owner", admin: "Admin", write: "Can edit", read: "Can view" };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child != null) node.append(child);
  return node;
}

/** The host's display name: Codeberg for a Forgejo on codeberg.org, Forgejo otherwise. */
export function hostName(kind, host) {
  if (kind === "forgejo" && host && !/codeberg\.org/.test(host.endpoint || "")) return "Forgejo";
  return HOSTS[kind] || kind;
}

/**
 * The project's link: the editor's URL, naming the project and nothing
 * secret. With where it compiles (`settings`: engine, compiler, main, from
 * the projects record), as the projects page's own links have it: without
 * them, a project compiled on GitHub opened from the link on the opener's
 * own engine, and booted the machine where that was theirs.
 */
export function projectLink(base, { kind, repo, branch, title, settings = null }) {
  const url = new URL("editor.html", base);
  url.searchParams.set("host", kind);
  url.searchParams.set("repo", repo);
  url.searchParams.set("branch", branch);
  if (title && title !== branch) url.searchParams.set("title", title);
  for (const key of ["engine", "compiler", "main"]) {
    if (settings && settings[key]) url.searchParams.set(key, settings[key]);
  }
  return url.href;
}

/** What one person's row says about them. */
export function describe(person, { features = {}, me = "" } = {}) {
  if (person.pending) {
    return person.email || /@/.test(person.login) ? "Invited by email" : "Invited, not accepted yet";
  }
  const role = ROLES[person.role] || person.role;
  if (person.login === me) return `${role} (you)`;
  // GitLab: through the project's group, changed there and not here.
  return person.inherited ? `${role}, through the group` : role;
}

let dialog = null;

/**
 * Open the dialog for one project.
 * @param {Object} o
 * @param {import("../src/host/adapter.js").Host} o.host a repository's host, signed in
 * @param {string} o.kind github | gitlab | forgejo
 * @param {string} o.repo owner/repo
 * @param {string} o.branch the project's branch
 * @param {string} [o.title]
 * @param {string} [o.me] the signed-in login
 * @param {boolean} [o.app] signed in through the GitHub App, which may not add people
 * @param {string} [o.base] where editor.html is (this page's folder by default)
 * @param {{engine?: string, compiler?: string, main?: string}} [o.settings] where the project compiles
 */
export function openShare({ host, kind, repo, branch, title = branch, me = "", app = false, base = location.href, settings = null }) {
  if (!document.getElementById("share-style")) document.head.append(el("style", { id: "share-style", textContent: STYLE }));
  dialog?.remove();
  const name = hostName(kind, host);
  const features = host.constructor.sharingFeatures || {};
  const link = projectLink(base, { kind, repo, branch, title, settings });
  const accessPage = host.accessPage();

  const msg = el("p", { class: "share-msg", hidden: true, role: "status" });
  const say = (text, kind = "") => {
    msg.hidden = !text;
    msg.className = `share-msg ${kind}`;
    msg.replaceChildren();
    if (Array.isArray(text)) msg.append(...text); else msg.textContent = text || "";
  };
  const people = el("ul", { class: "share-people", "aria-label": "People with access" },
    el("li", { class: "empty", textContent: "Looking up who has access..." }));
  const who = el("input", { type: "text", spellcheck: false, autocomplete: "off",
    placeholder: features.email ? `${name} username or email` : `${name} username`, "aria-label": "Who to add" });
  const add = el("button", { type: "submit", class: "primary", textContent: "Invite" });
  const inviteRow = el("div", { class: "share-row", hidden: true }, who, add);
  const inviteHint = el("p", { class: "share-hint", hidden: true, textContent: features.invitations
    ? `${name} sends them an invitation; they have access once they accept it.`
    : features.email ? `Added at once. An email address with no ${name} account gets an invitation.` : "Added at once." });
  const manageNote = el("p", { class: "share-hint", hidden: true });
  const linkBox = el("input", { type: "text", readOnly: true, value: link, "aria-label": "Link to this project" });
  const copy = el("button", { type: "button", textContent: "Copy link" });
  const close = el("button", { type: "button", textContent: "Done" });
  const foot = el("div", { class: "share-foot" },
    accessPage ? el("a", { href: accessPage, target: "_blank", rel: "noopener", textContent: `Manage access on ${name} ↗` }) : el("span"),
    close);

  const form = el("form", { method: "dialog" },
    el("h2", { textContent: `Share ${title}` }),
    el("p", { class: "share-lead", textContent: `Everyone you add can open and edit every project in ${repo}, not only this one: ` +
      `${name} gives access to a whole repository. To share one project alone, keep it in a repository of its own.` }),
    msg,
    el("h3", { textContent: "People with access" }),
    people, inviteRow, inviteHint, manageNote,
    el("h3", { textContent: "Link to this project" }),
    el("div", { class: "share-row" }, linkBox, copy),
    el("p", { class: "share-hint", textContent: `Whoever opens it signs in with their own ${name} account, ` +
      "and sees the project only if they have access above. The link itself grants nothing." }),
    foot);
  dialog = el("dialog", { class: "share", id: "shareDialog", "aria-label": `Share ${title}` }, form);
  document.body.append(dialog);

  let state = null;
  const render = () => {
    people.replaceChildren();
    if (!state.people.length) people.append(el("li", { class: "empty", textContent: "Nobody is listed." }));
    for (const person of state.people) {
      const face = el("span", { class: "share-face", "aria-hidden": "true" });
      if (person.avatar) face.append(el("img", { src: person.avatar, alt: "", loading: "lazy", referrerPolicy: "no-referrer" }));
      else face.textContent = (person.login || "?").slice(0, 1).toUpperCase();
      const label = el("span", { class: "share-who", title: person.login }, person.login,
        person.name && person.name !== person.login ? el("small", { textContent: person.name }) : null);
      const row = el("li", {}, face, label, el("span", { class: "share-role", textContent: describe(person, { features, me }) }));
      if (state.canManage && person.role !== "owner" && person.login !== me && !person.inherited) {
        const remove = el("button", { type: "button", class: "linkish",
          textContent: person.pending ? "Withdraw" : "Remove", title: person.pending ? `Withdraw the invitation to ${person.login}` : `Remove ${person.login}'s access to ${repo}` });
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          try {
            await host.removeAccess(person);
            state.people = state.people.filter((p) => p !== person);
            render();
            say(person.pending ? `Withdrew the invitation to ${person.login}.` : `${person.login} no longer has access to ${repo}.`, "ok");
          } catch (err) {
            remove.disabled = false;
            say(refusal(err, `${person.login} could not be removed`), "bad");
          }
        });
        row.append(remove);
      }
      people.append(row);
    }
  };

  const refusal = (err, what) => {
    if ((err.status === 403 || err.status === 404) && accessPage) {
      const why = app ? `The ${name} App TeXBranch signs in with cannot change who has access.`
        : `This sign-in cannot change who has access to ${repo}.`;
      return [`${what}. ${why} `, el("a", { href: accessPage, target: "_blank", rel: "noopener", textContent: `Do it on ${name} ↗` })];
    }
    return `${what}: ${err.message.replace(/^\S+ \S+ -> \d+ /, "")}`;
  };

  form.addEventListener("submit", async (event) => {
    if (event.submitter !== add) return;
    event.preventDefault();
    const asked = who.value.trim();
    if (!asked) { who.focus(); return; }
    add.disabled = true;
    say("");
    try {
      const done = await host.invite(asked);
      who.value = "";
      say(done.pending ? `Invited ${done.login}. They have access once they accept.` : `${done.login} can now open and edit the projects in ${repo}.`, "ok");
      state = await host.sharing().catch(() => state);
      render();
    } catch (err) {
      say(refusal(err, `${asked} could not be added`), "bad");
    } finally {
      add.disabled = false;
      who.focus();
    }
  });
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(link); copy.textContent = "Copied"; }
    catch { linkBox.select(); copy.textContent = "Press Ctrl+C"; }
    setTimeout(() => { copy.textContent = "Copy link"; }, 2000);
  });
  close.addEventListener("click", () => dialog.close());
  linkBox.addEventListener("focus", () => linkBox.select());

  dialog.showModal();
  copy.focus();
  host.sharing().then((answer) => {
    state = answer;
    render();
    inviteRow.hidden = !state.canManage;
    inviteHint.hidden = !state.canManage;
    if (state.canManage) who.focus();
    else {
      manageNote.hidden = false;
      manageNote.textContent = `Only ${state.owner || "the repository's owner"} or an admin of ${repo} can add people. ` +
        "Ask them, or send the link to someone who already has access.";
    }
  }, (err) => {
    people.replaceChildren(el("li", { class: "empty", textContent: "Could not read who has access." }));
    say(refusal(err, `Who has access to ${repo} could not be read`), "bad");
  });
  return dialog;
}
