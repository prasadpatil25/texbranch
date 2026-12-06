// Sharing a repository from the app (src/host/*.js sharing(), invite(),
// removeAccess(), invitationsToMe(), answerInvitation()): the Share dialog
// in the editor and on the projects page, and the projects page's
// invitations to the signed-in account. A project is a branch, and every
// host grants access to the whole repository, so these are repository
// calls. GitHub's are checked against the in-memory GitHub the smoke tests
// drive (tools/fake-git-host.mjs), GitLab's and Forgejo's against the
// requests their APIs document, answered by a stub. And the author each
// host's resolveRef() and history() now carry, for "who edited last".

import http from "node:http";
import { createHost } from "./host/index.js";
import { createFakeGitHost } from "../tools/fake-git-host.mjs";

let passed = 0;
let failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want),
  `got ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`);

const realFetch = globalThis.fetch;
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method || "GET"} ${u.pathname}${u.search}`;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ key, body });
    let answer = routes[key];
    if (typeof answer === "function") answer = answer(body);
    if (answer === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    if (answer === null) return new Response(null, { status: 204 });
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  };
  return calls;
}

console.log("GitHub: collaborators by invitation");
{
  const fake = createFakeGitHost({ owner: "ana", repo: "papers", login: "ana" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  try {
    const host = createHost("github", { token: "t", owner: "ana", repo: "papers", endpoint });
    eq("GitHub invites by username, and the invited accept", host.constructor.sharingFeatures,
       { email: false, invitations: true });
    let shared = await host.sharing();
    eq("the owner is listed, and may manage", [shared.people.map((p) => [p.login, p.role]), shared.canManage, shared.owner],
       [[["ana", "owner"]], true, "ana"]);
    const asked = await host.invite("@ben");
    eq("an invitation is pending until they accept", asked, { login: "ben", pending: true });
    shared = await host.sharing();
    const ben = shared.people.find((p) => p.login === "ben");
    check("and listed as such, with what removes it", ben && ben.pending && ben.role === "write" && ben.id === "1", JSON.stringify(ben));
    eq("asking again changes nothing", await host.invite("ben"), { login: "ben", pending: false });
    let refused = null;
    try { await host.invite("nobody-here"); } catch (err) { refused = err; }
    check("no such user is said plainly", refused && refused.status === 404 && /no GitHub user named nobody-here/.test(refused.message), refused && refused.message);
    let malformed = null;
    try { await host.invite("not a name!"); } catch (err) { malformed = err; }
    check("a name GitHub cannot have is refused before any request", malformed && /not a GitHub username/.test(malformed.message));
    await host.removeAccess(ben);
    eq("withdrawing it", fake.invitations.length, 0);
    fake.collaborators.set("cara", "write");
    shared = await host.sharing();
    eq("a collaborator who accepted is a writer", shared.people.map((p) => [p.login, p.role, p.pending]),
       [["ana", "owner", false], ["cara", "write", false]]);
    await host.removeAccess(shared.people[1]);
    check("and removed", !fake.collaborators.has("cara"));
    eq("the page for what the app cannot do", host.accessPage(), `${endpoint}/ana/papers/settings/access`);
    eq("github.com's own", createHost("github", { token: "t", owner: "o", repo: "r" }).accessPage(), "https://github.com/o/r/settings/access");
    // The editor's status bar links the branch here: its project folder, the
    // branch's top level being mostly the machine's chunk objects.
    const site = createHost("github", { token: "t", owner: "o", repo: "r" });
    eq("a branch's project folder on github.com", site.branchPage("thesis", "project"), "https://github.com/o/r/tree/thesis/project");
    eq("a branch name's slashes kept, each part escaped", site.branchPage("ana/draft #2", "project"), "https://github.com/o/r/tree/ana/draft%20%232/project");
    eq("the branch alone", site.branchPage("thesis"), "https://github.com/o/r/tree/thesis");
    eq("on another GitHub, its own site", createHost("github", { token: "t", owner: "o", repo: "r", endpoint: "https://git.example.org/api/v3" }).branchPage("b", "project"),
       "https://git.example.org/o/r/tree/b/project");

    const account = createHost("github", { token: "t", account: true, endpoint });
    const invitation = fake.inviteMe({ repo: "dan/thesis", from: "dan" });
    const mine = await account.invitationsToMe();
    eq("invitations to the signed-in account", mine.map((i) => [i.id, i.repo, i.from]), [[String(invitation.id), "dan/thesis", "dan"]]);
    await account.answerInvitation(mine[0].id, true);
    eq("accepting answers it", [invitation.answer, (await account.invitationsToMe()).length], ["accepted", 0]);
    const second = fake.inviteMe({ repo: "eve/notes", from: "eve" });
    await account.answerInvitation(String(second.id), false);
    eq("declining too", second.answer, "declined");

    // Who edited: the head's author, from the answers resolveRef and history already read.
    const main = await host.resolveRef("main").catch(() => null);
    check("set up: no branch yet", main === null);
    const blob = await host.request("POST", host.base("/git/blobs"), { body: { content: "eA==", encoding: "base64" } });
    const tree = await host.request("POST", host.base("/git/trees"), { body: { tree: [{ path: "a", mode: "100644", type: "blob", sha: blob.sha }] } });
    fake.actAs("Ben Writer");
    const commit = await host.request("POST", host.base("/git/commits"), { body: { message: "project: a", tree: tree.sha, parents: [] } });
    await host.request("POST", host.base("/git/refs"), { body: { ref: "refs/heads/p", sha: commit.sha } });
    fake.actAs(null);
    const head = await host.resolveRef("p");
    check("resolveRef names the head's author and time", head.author === "Ben Writer" && !!head.when, JSON.stringify(head));
    eq("history names each version's author", (await host.history("p")).map((h) => h.author), ["Ben Writer"]);
    eq("the account's display name", await account.account(), { login: "ana", name: "" });
  } finally {
    server.close();
  }
}

console.log("\nGitLab: members at once, an email address invited");
{
  const calls = stubFetch({
    "GET /api/v4/projects/ana%2Fpapers": { permissions: { project_access: { access_level: 50 } }, namespace: { full_path: "ana" } },
    "GET /api/v4/projects/ana%2Fpapers/members/all?per_page=100": [
      { id: 1, username: "ana", name: "Ana", access_level: 50, state: "active" },
      { id: 2, username: "ben", name: "Ben", access_level: 30, state: "active" },
      { id: 3, username: "old", name: "Old", access_level: 30, state: "blocked" },
      { id: 4, username: "rex", name: "Rex", access_level: 20, state: "active" }],
    // Rex reaches the project through its group: not a member of its own.
    "GET /api/v4/projects/ana%2Fpapers/members?per_page=100": [
      { id: 1, username: "ana", access_level: 50 }, { id: 2, username: "ben", access_level: 30 }, { id: 3, username: "old", access_level: 30 }],
    "GET /api/v4/projects/ana%2Fpapers/invitations?per_page=100": [{ invite_email: "cara@example.org", access_level: 30 }],
    "GET /api/v4/users?username=dan": [{ id: 9, username: "dan" }],
    "GET /api/v4/users?username=ghost": [],
    "POST /api/v4/projects/ana%2Fpapers/members": { id: 9 },
    "POST /api/v4/projects/ana%2Fpapers/invitations": (body) => body.email === "bad@example.org"
      ? { status: "error", message: { "bad@example.org": "Invite email has already been taken" } } : { status: "success" },
    "DELETE /api/v4/projects/ana%2Fpapers/members/2": null,
    "DELETE /api/v4/projects/ana%2Fpapers/invitations/cara%40example.org": null,
    "GET /api/v4/projects/ana%2Fpapers/repository/branches/p": { commit: { id: "c1", message: "m", author_name: "Ben", committed_date: "2026-12-01T10:00:00Z" } }
  });
  const host = createHost("gitlab", { token: "t", owner: "ana", repo: "papers" });
  eq("GitLab invites an email address too, and adds at once", host.constructor.sharingFeatures, { email: true, invitations: false });
  const shared = await host.sharing();
  eq("members with their roles, a blocked one left out, the email invitation pending",
     shared.people.map((p) => [p.login, p.role, p.pending]),
     [["ana", "owner", false], ["ben", "write", false], ["rex", "read", false], ["cara@example.org", "write", true]]);
  check("an owner may manage", shared.canManage);
  eq("one who reaches it through its group is marked: the project's DELETE cannot remove them",
     shared.people.filter((p) => p.inherited).map((p) => p.login), ["rex"]);
  eq("a username is added as a Developer, at once", await host.invite("dan"), { login: "dan", pending: false });
  eq("by user id", calls.find((c) => c.key.endsWith("/members") && c.key.startsWith("POST")).body, { user_id: 9, access_level: 30 });
  eq("an email address is invited", await host.invite("new@example.org"), { login: "new@example.org", pending: true });
  let refused = null;
  try { await host.invite("bad@example.org"); } catch (err) { refused = err; }
  check("an invitation GitLab answers 201 with an error is an error", refused && /already been taken/.test(refused.message), refused && refused.message);
  let none = null;
  try { await host.invite("ghost"); } catch (err) { none = err; }
  check("no such user", none && /no GitLab user named ghost/.test(none.message));
  await host.removeAccess(shared.people[1]);
  await host.removeAccess(shared.people[3]);
  check("a member removed by id, an invitation by its email", calls.some((c) => c.key === "DELETE /api/v4/projects/ana%2Fpapers/members/2") &&
    calls.some((c) => c.key === "DELETE /api/v4/projects/ana%2Fpapers/invitations/cara%40example.org"));
  eq("its members page", host.accessPage(), "https://gitlab.com/ana/papers/-/project_members");
  eq("its page for a branch's folder", host.branchPage("thesis", "project"), "https://gitlab.com/ana/papers/-/tree/thesis/project");
  const head = await host.resolveRef("p");
  eq("the head's author", [head.author, head.when], ["Ben", "2026-12-01T10:00:00Z"]);
  eq("no invitations to answer in the app", await createHost("gitlab", { token: "t", account: true }).invitationsToMe(), []);
}

console.log("\nForgejo: collaborators at once, with their permission");
{
  const calls = stubFetch({
    "GET /api/v1/repos/ana/papers": { permissions: { admin: true, push: true }, owner: { login: "ana", avatar_url: "" } },
    "GET /api/v1/repos/ana/papers/collaborators?limit=50": [{ login: "ben", full_name: "Ben" }, { login: "rex" }],
    "GET /api/v1/repos/ana/papers/collaborators/ben/permission": { permission: "write" },
    "GET /api/v1/repos/ana/papers/collaborators/rex/permission": { permission: "read" },
    "PUT /api/v1/repos/ana/papers/collaborators/dan": null,
    "DELETE /api/v1/repos/ana/papers/collaborators/ben": null,
    "GET /api/v1/repos/ana/papers/branches/p": { commit: { id: "c1", message: "m", author: { name: "Ben", username: "ben" }, timestamp: "2026-12-01T10:00:00Z" } }
  });
  const host = createHost("forgejo", { token: "t", owner: "ana", repo: "papers" });
  const shared = await host.sharing();
  eq("the owner first (the listing leaves them out), each with their permission",
     shared.people.map((p) => [p.login, p.role]), [["ana", "owner"], ["ben", "write"], ["rex", "read"]]);
  eq("added at once, as a writer", await host.invite("dan"), { login: "dan", pending: false });
  eq("with write permission", calls.find((c) => c.key === "PUT /api/v1/repos/ana/papers/collaborators/dan").body, { permission: "write" });
  await host.removeAccess(shared.people[1]);
  check("removed", calls.some((c) => c.key === "DELETE /api/v1/repos/ana/papers/collaborators/ben"));
  eq("Codeberg's collaboration page", createHost("forgejo", { token: "t", owner: "ana", repo: "papers", endpoint: "https://codeberg.org/api/v1" }).accessPage(),
     "https://codeberg.org/ana/papers/settings/collaboration");
  eq("Codeberg's page for a branch's folder", createHost("forgejo", { token: "t", owner: "ana", repo: "papers", endpoint: "https://codeberg.org/api/v1" }).branchPage("thesis", "project"),
     "https://codeberg.org/ana/papers/src/branch/thesis/project");
  eq("the head's author", (await host.resolveRef("p")).author, "Ben");
}

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
