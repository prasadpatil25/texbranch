// Tests for a large machine sync on GitHub as a chain of GraphQL commits
// (GitHubHost._commitInParts()), through the real adapter and Machine against
// tools/fake-git-host.mjs.
//
// Past the governor's burst a sync's blobs go at 150 a minute; measured on
// rrd-sandbox, 42 MB took 65 s as blobs and 48 s as 4 MB GraphQL commits, in
// 13 requests against 167. A chain is several commits where REST is one, so
// the suite holds it to what made REST safe: the branch never names an
// object it lacks (the manifest and the removals ride the last part), the
// other lane's files stay, a writer that moves the branch mid-chain is a
// lost race the machine replays, and a part whose answer was lost is
// neither committed twice nor taken for landed when it was not. One
// measured run sent a 499.
//
// Run with: node src/test-host-github-parts.mjs

import http from "node:http";
import { createFakeGitHost } from "../tools/fake-git-host.mjs";
import { createHost } from "./host/index.js";
import { Machine } from "./core/machine.js";
import { MemoryDevice } from "./device/memory.js";
import { Governor } from "./core/governor.js";
import { MANIFEST_PATH } from "./core/manifest.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
}
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

const K = 1024;
const CHUNK = 256 * K;
const DISK = 4 * 1024 * K;
const enc = new TextEncoder();

/** Bytes no chunk shares, so each is an object of its own. */
function noise(seed, length = CHUNK) {
  const bytes = new Uint8Array(length);
  let x = seed * 2654435761 >>> 0 || 1;
  for (let i = 0; i < length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; bytes[i] = x & 0xff; }
  return bytes;
}

/**
 * A fake GitHub on a port, a host on it with the chain's sizes scaled down
 * (parts from 1 MB, 512 KB each: two chunks a part), and a machine
 * established on `branch` with a project file beside it.
 */
async function setup(branch = "big") {
  const fake = createFakeGitHost({ owner: "me", repo: "papers", login: "me" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const make = () => {
    const host = createHost("github", { token: "t", owner: "me", repo: "papers", endpoint });
    host.partsFromBytes = 1024 * K;
    host.partBytes = 512 * K;
    host.settleMs = 1;
    return host;
  };
  const host = make();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = new Machine({ host, device, branch, governor: new Governor({ ratePerMin: 6e6, concurrency: 8 }) });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("the disk's first write"));
  await machine.sync({ message: `create machine on ${branch}` });
  // The project lane's file, which every machine commit must leave.
  const other = make();
  const head = await other.resolveRef(branch);
  await other.commitOnBranch({ branch, expectedHead: head.commit, message: "project: main.tex",
    files: [{ path: "project/main.tex", bytes: enc.encode("\\documentclass{article}\n") }] });
  const posts = (route) => fake.log.filter((r) => r.method === "POST" && r.route.endsWith(route)).length;
  return { fake, server, host, other, device, machine, posts, close: () => new Promise((r) => server.close(r)) };
}

/** Writes `count` chunks of noise from chunk `from`. */
function fill(device, from, count, seed) {
  for (let i = 0; i < count; i++) device.write((from + i) * CHUNK, noise(seed + i));
}

/** What a fresh machine hydrated from the branch reads, chunk by chunk, against `device`. */
async function restoresTo(host, branch, device) {
  const copy = new MemoryDevice({ diskSize: DISK });
  const machine = new Machine({ host, device: copy, branch, governor: new Governor({ ratePerMin: 6e6, concurrency: 8 }) });
  await machine.load();
  await machine.hydrate();
  for (let i = 0; i < DISK / CHUNK; i++) {
    const a = await device.readChunk(i, CHUNK), b = await copy.readChunk(i, CHUNK);
    if (a.length !== b.length || a.some((x, j) => x !== b[j])) return false;
  }
  return true;
}

/** Every object the branch's manifest names is in its tree, and the project file is there. */
async function consistent(fake, branch) {
  const snap = fake.snapshot(branch);
  const manifest = JSON.parse(new TextDecoder().decode(snap.read(MANIFEST_PATH)));
  const ids = Object.values(manifest.chunks);
  const paths = new Set(snap.paths);
  return ids.every((id) => paths.has(`objects/${id.slice(0, 2)}/${id.slice(2)}`)) && paths.has("project/main.tex");
}

console.log("a large sync as a chain of GraphQL commits");
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 100);
    const blobsBefore = t.posts("/git/blobs");
    const progress = [];
    const result = await t.machine.sync({ message: "autosave", onUpload: (p) => progress.push([p.done, p.total]) });
    const snap = t.fake.snapshot("big");
    // Twelve chunks, two a part, and the manifest after them: seven commits.
    eq("seven commits, the manifest's the last, in the caller's words", snap.messages.slice(0, 7),
      ["autosave", ...[6, 5, 4, 3, 2, 1].map((n) => `sync 2: part ${n} of 7`)]);
    eq("and not one blob", t.posts("/git/blobs") - blobsBefore, 0);
    check("every object the manifest names is on the branch, beside the project's file", await consistent(t.fake, "big"));
    check("which restores the disk byte for byte", await restoresTo(t.other, "big", t.device));
    eq("the upload counted by the part", progress, [[0, 12], [2, 12], [4, 12], [6, 12], [8, 12], [10, 12], [12, 12]]);
    check("the machine's head is the chain's last", t.machine.head === snap.head);
    // A sync after it that rewrites two chunks of it removes their old objects.
    fill(t.device, 1, 2, 900);
    const small = await t.machine.sync({ message: "autosave" });
    check("a small sync after it goes as blobs, and the branch holds what it names",
      t.posts("/git/blobs") - blobsBefore >= 2 && await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
    check("(the result says how)", result.chunks >= 12 && small.uploaded >= 2, JSON.stringify({ result, small }));
  } finally { await t.close(); }
}

console.log("\nan answer lost on the way back");
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 200);
    // The second part lands and its answer is a 502: asked again it is
    // refused as stale, and the head's parent and message say it landed.
    t.fake.graphqlFaults.push(null, "lost");
    await t.machine.sync({ message: "autosave" });
    const messages = t.fake.snapshot("big").messages;
    eq("the part is not committed twice", messages.filter((m) => m === "sync 2: part 2 of 7").length, 1);
    eq("and the chain goes on to the manifest", messages[0], "autosave");
    check("the branch is whole", await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
  } finally { await t.close(); }
}
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 300);
    // A 502 that applied nothing: asked again, it lands.
    t.fake.graphqlFaults.push(null, null, "failed");
    await t.machine.sync({ message: "autosave" });
    const messages = t.fake.snapshot("big").messages;
    eq("a part that did not land is sent again, once", messages.filter((m) => m === "sync 2: part 3 of 7").length, 1);
    check("and the branch is whole", messages[0] === "autosave" && await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
  } finally { await t.close(); }
}
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 400);
    // Lost twice: whether either landed is not known. The sync fails, the
    // branch still names the manifest before, and the next sync settles it.
    t.fake.graphqlFaults.push(null, "failed", "failed");
    let error = null;
    try { await t.machine.sync({ message: "autosave" }); } catch (err) { error = err; }
    check("a part lost twice fails the sync", !!error && error.status === 502, error && error.message);
    check("with the branch still whole under the manifest before", await consistent(t.fake, "big"));
    await t.machine.sync({ message: "autosave" });
    check("the next sync lands it all", t.fake.snapshot("big").messages[0] === "autosave" &&
      await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
  } finally { await t.close(); }
}

console.log("\nanother writer in the middle of the chain");
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 500);
    // The project lane commits between the third and fourth parts: the
    // fourth is refused as stale, a lost race, and the machine replays onto
    // the new head (the manifest there is still its own).
    t.fake.graphqlFaults.push(null, null, null, async () => {
      const head = await t.other.resolveRef("big");
      await t.other.commitOnBranch({ branch: "big", expectedHead: head.commit, message: "project: notes.tex",
        files: [{ path: "project/notes.tex", bytes: enc.encode("notes\n") }] });
    });
    const result = await t.machine.sync({ message: "autosave" });
    const snap = t.fake.snapshot("big");
    check("the sync replays and lands", snap.messages[0] === "autosave" && result.rebased >= 1, JSON.stringify(snap.messages.slice(0, 4)));
    check("keeping the other writer's file", snap.paths.includes("project/notes.tex"));
    check("and the branch is whole", await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
  } finally { await t.close(); }
}

console.log("\nGraphQL refused");
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 600);
    const blobsBefore = t.posts("/git/blobs");
    t.fake.graphqlFaults.push("forbidden");
    await t.machine.sync({ message: "autosave" });
    eq("a token without GraphQL sends the whole commit the REST way", t.posts("/git/blobs") - blobsBefore, 13);
    check("and is not asked again this session", t.host.graphqlCommits === false);
    check("the branch is whole", t.fake.snapshot("big").messages[0] === "autosave" &&
      await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
  } finally { await t.close(); }
}
{
  const t = await setup();
  try {
    fill(t.device, 1, 12, 700);
    const blobsBefore = t.posts("/git/blobs");
    // Refused at the last part: the rest goes the REST way from the chain,
    // the chunks it committed carried by id, not sent again.
    t.fake.graphqlFaults.push(null, null, null, null, null, null, "forbidden");
    await t.machine.sync({ message: "autosave" });
    const snap = t.fake.snapshot("big");
    eq("only the manifest goes up as a blob", t.posts("/git/blobs") - blobsBefore, 1);
    eq("on top of the six parts that landed", snap.messages.slice(0, 2), ["autosave", "sync 2: part 6 of 7"]);
    check("and the branch is whole", await consistent(t.fake, "big") && await restoresTo(t.other, "big", t.device));
  } finally { await t.close(); }
}

console.log("\nwhat stays as it was");
{
  const t = await setup();
  try {
    fill(t.device, 1, 3, 800);
    const blobsBefore = t.posts("/git/blobs");
    const graphqlBefore = t.fake.log.filter((r) => r.route === "/graphql").length;
    await t.machine.sync({ message: "autosave" });
    eq("a sync under the threshold is blobs, as ever", t.posts("/git/blobs") - blobsBefore, 4);
    eq("and no GraphQL", t.fake.log.filter((r) => r.route === "/graphql").length - graphqlBefore, 0);
  } finally { await t.close(); }
}
{
  // A new branch has no head to apply onto: its first commit is REST's.
  const fake = createFakeGitHost({ owner: "me", repo: "papers", login: "me" });
  const server = http.createServer((req, res) => fake.handle(req, res, req.url));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const host = createHost("github", { token: "t", owner: "me", repo: "papers", endpoint: `http://127.0.0.1:${server.address().port}` });
    host.partsFromBytes = 1024 * K;
    host.partBytes = 512 * K;
    const device = new MemoryDevice({ diskSize: DISK });
    const machine = new Machine({ host, device, branch: "fresh", governor: new Governor({ ratePerMin: 6e6, concurrency: 8 }) });
    await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
    fill(device, 0, 12, 1000);
    await machine.sync({ message: "create machine on fresh" });
    eq("a branch's first commit is REST's, however large", fake.log.filter((r) => r.route === "/graphql").length, 0);
  } finally { await new Promise((r) => server.close(r)); }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
