// Offline test suite for the storage core and host adapters.
//
// Runs entirely against a mock fetch, so it needs no token, no network and no
// rate budget. Run with: node src/test.mjs

import { blobId, objectPath } from "./core/objectid.js";
import { dirtyChunks, chunkExtent, chunkCount, alignmentCost } from "./core/chunker.js";
import * as manifest from "./core/manifest.js";
import { Governor, RateLimited } from "./core/governor.js";
import { positionAad, AAD_INDEX } from "./core/crypto.js";
import { deriveCipher, randomSaltHex, plaintextCipher, describe } from "./core/crypto.js";
import { createHost, compareHosts, GitHubHost, ForgejoHost, GitLabHost } from "./host/index.js";

let passed = 0, failed = 0;
const failures = [];

function check(name, condition, detail = "") {
  if (condition) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}

function eq(name, actual, expected) {
  check(name, Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

const enc = new TextEncoder();

// --------------------------------------------------------------- object ids

console.log("\nobject identity");
eq("blobId of empty matches git", await blobId(new Uint8Array(0)),
   "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
eq('blobId of "hello\\n" matches git', await blobId(enc.encode("hello\n")),
   "ce013625030ba8dba906f756967f9e9ca394464a");
eq("objectPath fans out by prefix", objectPath("ce013625030ba8dba906f756967f9e9ca394464a"),
   "objects/ce/013625030ba8dba906f756967f9e9ca394464a");

// ----------------------------------------------------------------- chunking

console.log("\nchunking");
const K = 1024;
eq("a write inside one chunk dirties one",
   dirtyChunks([{ offset: 100, length: 50 }], 256 * K, 16 * 1024 * K), [0]);
eq("a write spanning a boundary dirties both",
   dirtyChunks([{ offset: 256 * K - 10, length: 20 }], 256 * K, 16 * 1024 * K), [0, 1]);
eq("overlapping writes coalesce",
   dirtyChunks([{ offset: 0, length: 10 }, { offset: 20, length: 10 }], 256 * K, 1024 * K), [0]);
eq("indices come back sorted and unique",
   dirtyChunks([{ offset: 3 * 256 * K, length: 4 }, { offset: 0, length: 4 }], 256 * K, 1024 * 1024),
   [0, 3]);
eq("zero-length writes are ignored", dirtyChunks([{ offset: 0, length: 0 }], 256 * K, 1024), []);
check("a write past the device end is rejected", (() => {
  try { dirtyChunks([{ offset: 1000, length: 200 }], 256, 1024); return false; }
  catch { return true; }
})());
eq("the last chunk is clamped to the device",
   chunkExtent(3, 256 * K, 3 * 256 * K + 100).length, 100);
eq("chunk count rounds up", chunkCount(16 * 1024 * K, 256 * K), 64);

// The two amplification regimes measured on real workloads: scattered
// filesystem metadata cost 2.3x its payload, sequential bulk writes 1.22x.
const scattered = alignmentCost(
  [{ offset: 0, length: 4096 }, { offset: 8 * 1024 * K, length: 4096 }],
  256 * K, 16 * 1024 * K
);
eq("scattered writes touch two chunks", scattered.chunks, 2);
check("scattered writes amplify heavily", scattered.amplification > 50,
      scattered.amplification.toFixed(1) + "x");
const sequential = alignmentCost([{ offset: 0, length: 1024 * K }], 256 * K, 16 * 1024 * K);
check("sequential writes amplify barely", sequential.amplification === 1,
      sequential.amplification.toFixed(2) + "x");

// ----------------------------------------------------------------- manifest

console.log("\nmanifest");
const m = manifest.create({
  diskSize: 16 * 1024 * K, chunkSize: 256 * K, base: "images/base.img", baseIsBlank: true
});
const idA = "a".repeat(40), idB = "b".repeat(40);
manifest.apply(m, { 0: idA, 1: idB, 32: idA });
eq("sync counter advances", m.sync, 1);
eq("indices are numeric and sorted", manifest.indices(m), [0, 1, 32]);
eq("distinct objects collapse duplicates", manifest.distinctObjects(m).size, 2);
const st = manifest.stats(m);
eq("three chunks written", st.chunksWritten, 3);
eq("dedup ratio is written over distinct", Number(st.dedupRatio.toFixed(2)), 1.5);
eq("tree entries are the distinct objects plus the manifest", st.treeEntries, 3);
const round = manifest.parse(manifest.serialize(m));
eq("serialize and parse round trip", round.chunks["32"], idA);
eq("a base without a recorded identity is unknown, not matching", m.baseId, null);
const withBase = manifest.create({
  diskSize: 16 * 1024 * K, chunkSize: 256 * K,
  base: "images/base.img", baseIsBlank: false, baseId: "sha-of-the-base"
});
eq("the base's identity is carried",
   manifest.parse(manifest.serialize(withBase)).baseId, "sha-of-the-base");
// An older client's manifest has no baseId at all; parse must distinguish that
// from a digest rather than pretending it matches.
eq("a manifest from before identity tracking reads as unknown",
   manifest.parse(enc.encode(JSON.stringify({
     version: 4, diskSize: 1, chunkSize: 1, base: "x", chunks: {}
   }))).baseId, null);
check("an object id that is not hex is refused, since it becomes a request path", (() => {
  try {
    manifest.parse(enc.encode(JSON.stringify({
      version: 4, diskSize: 1, chunkSize: 1, base: "x", chunks: { 0: "../../../repos/other" }
    })));
    return false;
  } catch (err) { return /not a git id/.test(err.message); }
})());
check("a SHA-256 object id is accepted", (() => {
  try {
    manifest.parse(enc.encode(JSON.stringify({
      version: 4, diskSize: 1, chunkSize: 1, base: "x", chunks: { 0: "c".repeat(64) }
    })));
    return true;
  } catch { return false; }
})());
check("a newer manifest version is refused", (() => {
  try {
    manifest.parse(enc.encode(JSON.stringify({
      version: 99, diskSize: 1, chunkSize: 1, base: "x", chunks: {}
    })));
    return false;
  } catch { return true; }
})());
check("a manifest missing a field is refused", (() => {
  try { manifest.parse(enc.encode(JSON.stringify({ version: 3 }))); return false; }
  catch { return true; }
})());
const refusedWith = (fields, pattern) => {
  try {
    manifest.parse(enc.encode(JSON.stringify({ version: 4, diskSize: 1024, chunkSize: 256, base: "x", chunks: {}, ...fields })));
    return false;
  } catch (err) { return pattern.test(err.message); }
};
check("a chunk size of zero is refused, since compaction would count forever",
      refusedWith({ chunkSize: 0 }, /chunkSize must be a positive integer/));
check("and so is a disk size that is not an integer", refusedWith({ diskSize: 10.5 }, /diskSize/));
check("a chunk index past the end of the disk is refused",
      refusedWith({ chunks: { 4: "a".repeat(40) } }, /chunk 4 on a disk of 4 chunks/));
check("the last chunk of the disk is not", !refusedWith({ chunks: { 3: "a".repeat(40) } }, /./));

// ---------------------------------------------------------------- encryption

console.log("\nencryption");
const salt = randomSaltHex();
const cipher = await deriveCipher("correct horse battery staple", salt);
const plain = enc.encode("machine state that should not be readable by the host");
const sealed = await cipher.encrypt(plain);
const opened = await cipher.decrypt(sealed);
eq("round trips", new TextDecoder().decode(opened),
   "machine state that should not be readable by the host");
check("ciphertext differs from plaintext", !sealed.every((b, i) => b === plain[i]));

// Nonces are random, so nothing about two ciphertexts says whether their
// plaintexts were equal. Free space is kept out of the store by the engine
// (a zeroed chunk on a blank base is absent), not by making zeros encrypt alike.
const again = await cipher.encrypt(plain);
check("the same plaintext encrypts differently every time",
      await blobId(again) !== await blobId(sealed));
eq("and both decrypt", new TextDecoder().decode(await cipher.decrypt(again)),
   new TextDecoder().decode(plain));
const zerosA = await cipher.encrypt(new Uint8Array(4096));
const zerosB = await cipher.encrypt(new Uint8Array(4096));
check("two zero chunks do not encrypt alike either", await blobId(zerosA) !== await blobId(zerosB));
check("the recorded parameters say so", describe({ saltHex: salt }).nonce === "random-96");

const wrong = await deriveCipher("wrong passphrase", salt);
let rejected = false;
try { await wrong.decrypt(sealed); } catch { rejected = true; }
check("a wrong passphrase is rejected", rejected);
const differentSalt = await deriveCipher("correct horse battery staple", randomSaltHex());
let saltMatters = false;
try { await differentSalt.decrypt(sealed); } catch { saltMatters = true; }
check("a different salt cannot decrypt", saltMatters);
check("described params never carry a key",
      JSON.stringify(describe({ saltHex: salt })).indexOf("horse") === -1);
eq("the plaintext cipher passes bytes through",
   new TextDecoder().decode(await plaintextCipher.encrypt(plain)),
   new TextDecoder().decode(plain));

// A ciphertext is bound to the chunk index it was made for, so a host that
// rearranged a machine's own objects would not produce a disk that decrypts.
{
  const record = { salt, aad: AAD_INDEX };
  const atSeven = await cipher.encrypt(plain, positionAad(record, 7));
  eq("bound ciphertext decrypts at its own index",
     new TextDecoder().decode(await cipher.decrypt(atSeven, positionAad(record, 7))),
     new TextDecoder().decode(plain));
  let moved = false;
  try { await cipher.decrypt(atSeven, positionAad(record, 8)); } catch { moved = true; }
  check("and not at another", moved);
  let unbound = false;
  try { await cipher.decrypt(atSeven); } catch { unbound = true; }
  check("nor without the binding", unbound);
  check("a manifest written before positions were bound asks for no binding",
        positionAad({ salt }, 7) === undefined && positionAad(null, 7) === undefined);
  eq("the recorded parameters name the binding", describe({ saltHex: salt }).aad, AAD_INDEX);
}

// ----------------------------------------------------------------- governor

console.log("\ngovernor");
const gov = new Governor({ ratePerMin: 60000, concurrency: 4 });
const order = [];
await gov.all([1, 2, 3, 4, 5, 6].map((n) => async () => { order.push(n); return n; }));
eq("every task runs", order.length, 6);
eq("issued count tracks writes", gov.stats.issued, 6);
eq("estimate uses the sustained rate",
   Math.round(new Governor({ ratePerMin: 150 }).estimateSeconds(945)), 378);

const slowGov = new Governor({ ratePerMin: 60000, concurrency: 8, sampleWindow: 4, backpressureRatio: 1.5 });
let tick = 0;
const originalNow = Date.now;
// First sample fast, later samples slow: the governor should shed concurrency
// before a refusal arrives, which is what the measured backpressure allows.
for (const latency of [10, 10, 10, 10, 100, 100, 100, 100]) {
  Date.now = () => (tick += latency);
  await slowGov.write(async () => true);
}
Date.now = originalNow;
check("rising latency reduces concurrency", slowGov.concurrency < 8, `now ${slowGov.concurrency}`);

const limitGov = new Governor({ ratePerMin: 60000, concurrency: 4 });
let attempts = 0;
const recovered = await limitGov.write(async () => {
  attempts++;
  if (attempts === 1) throw new RateLimited(0);
  return "ok";
});
eq("a refusal is retried after backoff", recovered, "ok");
eq("the refusal is counted", limitGov.stats.refused, 1);

// A halving must take effect inside the batch it happens in, not after it.
{
  const gov4 = new Governor({ ratePerMin: 60000, concurrency: 4 });
  let inFlight = 0, peakBefore = 0, peakAfter = 0, halved = false;
  const task = (n) => async () => {
    inFlight++;
    if (halved) peakAfter = Math.max(peakAfter, inFlight); else peakBefore = Math.max(peakBefore, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    if (n === 2 && !halved) { halved = true; gov4.concurrency = 1; }
    inFlight--;
    return n;
  };
  await gov4.all([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(task));
  check("the batch ran at width before the halving", peakBefore >= 2, `peak ${peakBefore}`);
  eq("and at width one after it, within the same batch", peakAfter, 1);
}
// And concurrency returns when latency does, rather than ratcheting down for
// the rest of the session.
{
  const g = new Governor({ ratePerMin: 60000, concurrency: 8, sampleWindow: 4, backpressureRatio: 1.5 });
  let t = 0;
  const realNow = Date.now;
  const run = async (latencies) => {
    for (const l of latencies) { Date.now = () => (t += l); await g.write(async () => true); }
  };
  await run([10, 10, 10, 10]);
  await run([100, 100, 100, 100]);
  const shed = g.concurrency;
  await run([10, 10, 10, 10]);
  await run([10, 10, 10, 10]);
  Date.now = realNow;
  check("latency shed concurrency", shed < 8, `shed to ${shed}`);
  eq("and its return restored it", g.concurrency, 8);
}

// -------------------------------------------------------------- host adapters

console.log("\nhost adapters");

function mockFetch(routes) {
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    seen.push({ method, url, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    for (const [pattern, handler] of routes) {
      if (pattern.test(url) ) {
        const result = handler(method, url, seen[seen.length - 1].body);
        if (result) return mockResponse(result.status || 200, result.json);
      }
    }
    return mockResponse(404, { message: "unmocked " + method + " " + url });
  };
  return seen;
}

function mockResponse(status, json, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const response = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => lower[String(k).toLowerCase()] ?? null },
    text: async () => JSON.stringify(json),
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(json)).buffer,
    clone: () => response
  };
  return response;
}

// GitHub: N+3
{
  const seen = mockFetch([
    [/\/git\/blobs$/, (m) => m === "POST" ? { status: 201, json: { sha: "blob1" } } : null],
    [/\/git\/trees$/, () => ({ status: 201, json: { sha: "tree1" } })],
    [/\/git\/commits$/, () => ({ status: 201, json: { sha: "commit1" } })],
    [/\/git\/ref\/heads\//, () => ({ status: 404, json: { message: "Not Found" } })],
    [/\/git\/refs$/, () => ({ status: 201, json: {} })]
  ]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  const result = await host.commit({
    branch: "machine", message: "test",
    files: [
      { path: "objects/aa/1", bytes: enc.encode("one") },
      { path: "objects/bb/2", bytes: enc.encode("two") }
    ]
  });
  eq("github returns the commit id", result.commit, "commit1");
  eq("github costs N+3 requests for 2 files", result.requests, 5);
  const posts = seen.filter((r) => r.method === "POST").map((r) => r.url.split("/git/")[1]);
  eq("github order is blobs, tree, commit, ref",
     posts, ["blobs", "blobs", "trees", "commits", "refs"]);
  check("github asks for the raw media type on reads",
        GitHubHost.prototype.readObject.toString().includes("vnd.github.raw"));
}

// GitHub: a 422 is a lost race only when the reference update gives it
{
  const { isLostRace } = await import("./core/machine.js");
  const commitWith = async (failing) => {
    mockFetch([
      [/\/git\/blobs$/, (m) => m === "POST" ? { status: 201, json: { sha: "blob1" } } : null],
      [/\/git\/trees$/, () => failing === "tree" ? { status: 422, json: { message: "Invalid tree info" } } : { status: 201, json: { sha: "tree1" } }],
      [/\/git\/commits$/, () => ({ status: 201, json: { sha: "commit1" } })],
      [/\/git\/refs\/heads\//, (m) => m === "PATCH"
        ? (failing === "ref" ? { status: 422, json: { message: "Update is not a fast forward" } } : { status: 200, json: {} })
        : null]
    ]);
    const host = createHost("github", { token: "t", owner: "o", repo: "r" });
    try {
      await host.commit({ branch: "m", message: "s", parent: "p", branchExists: true,
        files: [{ path: "objects/aa/1", bytes: enc.encode("one") }] });
      return null;
    } catch (err) { return err; }
  };
  const tree = await commitWith("tree"), ref = await commitWith("ref");
  check("github: a 422 building the tree is not a lost race", tree && tree.status === 422 && !isLostRace(tree));
  check("github: a 422 from the reference update is one", ref && ref.lostRace === true && isLostRace(ref));
  // Gitea answers a stale writer with 422 too, recognised by what it says
  // (the message as traces/cas-probe-gitea.log recorded it).
  const gitea = Object.assign(new Error("POST /repos/o/r/contents -> 422 sha does not match [given: 86a, expected: 4f2]"), { status: 422 });
  check("gitea: its 422 'sha does not match' is still a lost race", isLostRace(gitea));
}

// GitHub: a tree the endpoint will not build in one call is built in pieces
{
  // 2,300 entries: over the batch size, and the endpoint answers 502 to any
  // batch above 300, which is what a machine with thousands of live chunks
  // met. The tree must still come out, chained through base_tree, and the
  // request count must say what it cost.
  let treeCalls = 0;
  const seen = mockFetch([
    [/\/git\/blobs$/, (m) => m === "POST" ? { status: 201, json: { sha: "blob" } } : null],
    [/\/git\/trees$/, (m, u, body) => {
      treeCalls++;
      if (body.tree.length > 300) return { status: 502, json: { message: "Server Error" } };
      return { status: 201, json: { sha: "tree" + treeCalls } };
    }],
    [/\/git\/commits$/, () => ({ status: 201, json: { sha: "commit1" } })],
    [/\/git\/refs$/, () => ({ status: 201, json: {} })]
  ]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  const files = Array.from({ length: 2300 }, (_, i) => ({ path: `objects/${i}`, bytes: new Uint8Array(0), id: "blob", skipUpload: true }));
  const result = await host.commit({ branch: "machine", message: "big", files, branchExists: false });
  eq("the commit lands", result.commit, "commit1");
  const treeBodies = seen.filter((r) => r.url.endsWith("/git/trees")).map((r) => r.body);
  const landed = treeBodies.filter((b) => b.tree.length <= 300);
  eq("every entry reached a tree", landed.reduce((a, b) => a + b.tree.length, 0), 2300);
  check("later batches chain onto the earlier tree", landed.slice(1).every((b) => b.base_tree));
  check("no batch exceeded the size the endpoint accepted after the halving", landed.every((b) => b.tree.length <= 250));
  eq("and the model counts one blob-free tree per batch plus commit and reference",
     result.requests, seen.length);
}

// Forgejo: one batch request onto a branch that already exists
{
  const seen = mockFetch([
    [/\/contents$/, () => ({ status: 201, json: { commit: { sha: "fcommit" } } })]
  ]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  const result = await host.commit({
    branch: "machine", message: "test", branchExists: true,
    files: [
      { path: "objects/aa/1", bytes: enc.encode("one") },
      { path: "objects/bb/2", bytes: enc.encode("two") },
      { path: "manifest.json", bytes: enc.encode("{}"), replaces: "oldsha" }
    ]
  });
  eq("forgejo commits in one request", result.requests, 1);
  eq("forgejo returns the commit id", result.commit, "fcommit");
  const body = seen[0].body;
  eq("forgejo sends all files in one payload", body.files.length, 3);
  eq("new paths are creates", body.files[0].operation, "create");
  eq("a replaced path is an update carrying the prior sha", body.files[2].operation, "update");
  eq("the prior sha travels with the update", body.files[2].sha, "oldsha");
}

// GitLab: one batch request, different spelling
{
  const seen = mockFetch([
    [/\/repository\/commits$/, () => ({ status: 201, json: { id: "glcommit" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  const result = await host.commit({
    branch: "machine", message: "test", parent: "parentsha",
    files: [{ path: "objects/aa/1", bytes: enc.encode("one") }]
  });
  eq("gitlab commits in one request", result.requests, 1);
  eq("gitlab returns the commit id", result.commit, "glcommit");
  eq("gitlab uses base64 encoding", seen[0].body.actions[0].encoding, "base64");
  // It cannot pin the parent on the reference, and we had this backwards.
  // start_sha means "create this branch from that commit", so sending it for a
  // branch that already exists is refused with "A branch called X already
  // exists". The compare-and-swap on this host comes from last_commit_id on
  // the manifest instead, tested below.
  check("gitlab sends no parent pin, because the API has no way to accept one",
        seen[0].body.start_sha === undefined && seen[0].body.start_branch === undefined,
        JSON.stringify(Object.keys(seen[0].body)));
}

// GitLab: a sync over the body ceiling becomes several commits, manifest last
{
  const seen = mockFetch([
    [/\/repository\/commits$/, () => ({ status: 201, json: { id: "gl" + seen.length } })]
  ]);
  // A 1 MB ceiling and four 300 KB chunks plus a manifest: about 400 KB each
  // in base64, so two chunks per commit, and the manifest rides in the last.
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r", maxBodyBytes: 1024 * 1024 });
  const chunk = () => ({ path: "objects/" + Math.random().toString(36).slice(2), bytes: new Uint8Array(300 * 1024) });
  const files = [chunk(), chunk(), chunk(), chunk(), { path: "manifest.json", bytes: enc.encode("{}"), replaces: "old" }];
  const result = await host.commit({ branch: "machine", message: "big", parent: "p", branchExists: true, files });
  const commits = seen.filter((r) => r.url.endsWith("/repository/commits"));
  eq("two commits for what would have been one", [result.requests, result.commits], [2, 2]);
  check("every commit fits the ceiling", commits.every((r) => JSON.stringify(r.body).length <= 1024 * 1024));
  eq("the manifest is in the last commit only",
     commits.map((r) => r.body.actions.some((a) => a.file_path === "manifest.json")), [false, true]);
  eq("every chunk went exactly once", commits.reduce((a, r) => a + r.body.actions.length, 0), 5);
  check("commit messages are numbered", commits.every((r, i) => r.body.commit_message === `big (${i + 1}/2)`));
}

// An install's sync is a minute or more of uploads, and the page says how far
// it is: each host tells commit()'s onUpload as the files' bytes go up, at no
// cost in requests.
console.log("\nupload progress");
{
  let blobs = 0;
  const seen = mockFetch([
    [/\/git\/blobs$/, () => ({ status: 201, json: { sha: "b" + (++blobs) } })],
    [/\/git\/trees$/, () => ({ status: 201, json: { sha: "t" } })],
    [/\/git\/commits$/, () => ({ status: 201, json: { sha: "c" } })],
    [/\/git\/refs$/, () => ({ status: 201, json: {} })]
  ]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  const told = [];
  const files = [1, 2, 3].map((i) => ({ path: `objects/0${i}`, bytes: enc.encode("x" + i) }));
  files.push({ path: "project/main.tex", bytes: new Uint8Array(0), id: "kept", skipUpload: true });
  const result = await host.commit({ branch: "m", message: "s", files, branchExists: false, onUpload: (p) => told.push(p) });
  eq("github: from none of the blobs to all of them, a file carried by id not counted",
     told, [{ done: 0, total: 3 }, { done: 1, total: 3 }, { done: 2, total: 3 }, { done: 3, total: 3 }]);
  eq("and it costs no request", result.requests, seen.length);
}
{
  const seen = mockFetch([[/\/repository\/commits$/, () => ({ status: 201, json: { id: "gl" + seen.length } })]]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r", maxBodyBytes: 1024 * 1024 });
  const chunk = () => ({ path: "objects/" + Math.random().toString(36).slice(2), bytes: new Uint8Array(300 * 1024) });
  const told = [];
  await host.commit({ branch: "m", message: "big", parent: "p", branchExists: true, removed: [{ path: "objects/old", id: "o" }],
    files: [chunk(), chunk(), chunk(), chunk(), { path: "manifest.json", bytes: enc.encode("{}"), replaces: "old" }],
    onUpload: (p) => told.push(p) });
  eq("gitlab: a batch at a time, the deletion not counted", told, [{ done: 0, total: 5 }, { done: 2, total: 5 }, { done: 5, total: 5 }]);
}
{
  const seen = mockFetch([
    [/\/contents$/, () => ({ status: 201, json: { commit: { sha: "fj" + seen.length } } })],
    [/\/repos\/o\/r$/, () => ({ json: { default_branch: "main", empty: false } })]
  ]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r", maxBodyBytes: 1024 * 1024 });
  const chunk = (i) => ({ path: `objects/0${i}/x`, bytes: new Uint8Array(300 * 1024).fill(i), create: true });
  const told = [];
  await host.commit({ branch: "m", message: "big", parent: "p", branchExists: true, removed: [{ path: "objects/ee/a", id: "eea" }],
    files: [chunk(1), chunk(2), chunk(3), chunk(4), { path: "manifest.json", bytes: enc.encode("{}"), replaces: "oldsha" }],
    onUpload: (p) => told.push(p) });
  eq("forgejo: the same", told, [{ done: 0, total: 5 }, { done: 2, total: 5 }, { done: 5, total: 5 }]);
}

// A user with no repository makes one from the projects page: private, with
// a first commit, since a project's branch starts from an existing commit.
console.log("\ncreating a repository");
{
  const gh = mockFetch([[/\/user\/repos$/, () => ({ status: 201, json: { full_name: "me/latex-projects", private: true } })]]);
  eq("github: private, with a README, as the user's own",
     [await createHost("github", { token: "t", account: true }).createRepository({ name: "latex-projects" }),
      gh[0].method, gh[0].body.private, gh[0].body.auto_init],
     [{ fullName: "me/latex-projects", private: true, visibility: "private" }, "POST", true, true]);
  const fj = mockFetch([[/\/user\/repos$/, () => ({ status: 201, json: { full_name: "me/papers", private: false } })]]);
  eq("forgejo: the same, on main",
     [await createHost("forgejo", { token: "t", account: true }).createRepository({ name: "papers", private: false }),
      fj[0].body.private, fj[0].body.auto_init, fj[0].body.default_branch],
     [{ fullName: "me/papers", private: false, visibility: "public" }, false, true, "main"]);
  const gl = mockFetch([[/\/projects$/, () => ({ status: 201, json: { path_with_namespace: "me/papers", visibility: "private" } })]]);
  eq("gitlab: a private project with a README",
     [await createHost("gitlab", { token: "t", account: true }).createRepository({ name: "papers" }),
      gl[0].body.visibility, gl[0].body.initialize_with_readme],
     [{ fullName: "me/papers", private: true, visibility: "private" }, "private", true]);
  mockFetch([[/\/user\/repos$/, () => ({ status: 422, json: { message: "Repository creation failed.", errors: [{ message: "name already exists on this account" }] } })]]);
  let refusal = "";
  try { await createHost("github", { token: "t", account: true }).createRepository({ name: "papers" }); } catch (err) { refusal = err.message; }
  check("a name that is taken is said with the name", /^a repository named papers could not be created: 422/.test(refusal), refusal);
}

// Forgejo: the same split. A 46 MB sync to Codeberg was refused on every try
// ("over the 32 MB ceiling ... Split the sync into several commits").
console.log("\nforgejo splits a sync over the ceiling");
{
  const seen = mockFetch([
    [/\/contents$/, () => ({ status: 201, json: { commit: { sha: "fj" + seen.length } } })],
    [/\/repos\/o\/r$/, () => ({ json: { default_branch: "main", empty: false } })]
  ]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r", maxBodyBytes: 1024 * 1024 });
  const chunk = (i) => ({ path: `objects/0${i}/x`, bytes: new Uint8Array(300 * 1024).fill(i), create: true });
  const files = [chunk(1), chunk(2), chunk(3), chunk(4), { path: "manifest.json", bytes: enc.encode("{}"), replaces: "oldsha" }];
  const removed = [{ path: "objects/ee/a", id: "eea" }];
  const result = await host.commit({ branch: "m", message: "big", parent: "p", branchExists: true, files, removed });
  const commits = seen.filter((r) => r.url.endsWith("/contents"));
  eq("two commits for what would have been one", [result.requests, result.commits, result.commit], [2, 2, "fj2"]);
  check("every commit fits the ceiling", commits.every((r) => JSON.stringify(r.body).length <= 1024 * 1024));
  eq("the manifest, with its lock, and the deletion are in the last commit only",
     commits.map((r) => r.body.files.filter((f) => f.path === "manifest.json" && f.sha === "oldsha" || f.operation === "delete").length), [0, 2]);
  eq("every file went exactly once", commits.reduce((a, r) => a + r.body.files.length, 0), 6);
  check("commit messages are numbered", commits.every((r, i) => r.body.message === `big (${i + 1}/2)`));

  // A new branch: only the first commit makes it, from the default branch.
  seen.length = 0;
  await host.commit({ branch: "fresh", message: "first", parent: null, branchExists: false, files });
  const made = seen.filter((r) => r.url.endsWith("/contents")).map((r) => [r.body.branch, r.body.new_branch || null]);
  eq("a new branch is made by the first commit, the rest commit onto it", made, [["main", "fresh"], ["fresh", null]]);
}
{
  // The split sync failed part-way: its first commit is on the branch, and
  // the next sync sends the same files. Creates of what landed are refused,
  // so those the branch holds byte for byte are dropped and the rest sent.
  const landed = new Uint8Array(300 * 1024).fill(1);
  const landedId = await blobId(landed);
  const tries = [];
  const seen = mockFetch([
    [/\/contents$/, (m, url, body) => {
      tries.push(body.files.map((f) => f.path));
      return tries.length === 1 ? { status: 422, json: { message: "repository file already exists [path: objects/01/x]" } }
        : { status: 201, json: { commit: { sha: "fjok" } } };
    }],
    [/\/branches\/m$/, () => ({ json: { commit: { id: "headc", message: "big (1/2)" } } })],
    [/\/git\/trees\//, () => ({ json: { tree: [{ type: "blob", path: "objects/01/x", sha: landedId }], truncated: false } })]
  ]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  const files = [{ path: "objects/01/x", bytes: landed, create: true }, { path: "objects/02/x", bytes: enc.encode("new"), create: true },
    { path: "manifest.json", bytes: enc.encode("{}"), replaces: "oldsha" }];
  const result = await host.commit({ branch: "m", message: "again", parent: "p", branchExists: true, files });
  eq("the landed object is dropped and the rest committed", [tries[1], result.commit],
     [["objects/02/x", "manifest.json"], "fjok"]);

  const other = mockFetch([
    [/\/contents$/, () => ({ status: 422, json: { message: "repository file already exists" } })],
    [/\/branches\/m$/, () => ({ json: { commit: { id: "headc" } } })],
    [/\/git\/trees\//, () => ({ json: { tree: [{ type: "blob", path: "objects/01/x", sha: "someone-elses" }], truncated: false } })]
  ]);
  let refusal = "";
  try { await host.commit({ branch: "m", message: "again", parent: "p", branchExists: true, files }); }
  catch (err) { refusal = err.message; }
  check("a path the branch holds with other bytes is the refusal it was", /422/.test(refusal) &&
        other.filter((r) => r.url.endsWith("/contents")).length === 1, refusal);
}

// The batch hosts: only what the inherited tree lacks is created, and what the
// next manifest no longer names is deleted, in the same commit as the manifest
console.log("\ndeletions on the batch-commit hosts");
{
  const files = [
    { path: "objects/aa/new", bytes: enc.encode("fresh"), id: "aanew", create: true },
    { path: "objects/bb/live", bytes: new Uint8Array(0), id: "bblive", skipUpload: true, create: false },
    { path: "objects/cc/back", bytes: enc.encode("back"), id: "ccback", skipUpload: true, create: true },
    { path: "manifest.json", bytes: enc.encode("{}"), replaces: "oldsha", lastCommit: "head1" }
  ];
  const removed = [{ path: "objects/dd/gone", id: "ddgone" }];

  const gl = mockFetch([[/\/repository\/commits$/, () => ({ status: 201, json: { id: "glc" } })]]);
  const glHost = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  const glResult = await glHost.commit({ branch: "m", message: "s", parent: "head1", branchExists: true, files, removed });
  const actions = gl[0].body.actions;
  eq("gitlab: still one request", glResult.requests, 1);
  eq("gitlab: creates what the tree lacks, updates the manifest, deletes what left",
     actions.map((a) => [a.action, a.file_path]),
     [["create", "objects/aa/new"], ["create", "objects/cc/back"], ["update", "manifest.json"], ["delete", "objects/dd/gone"]]);
  check("gitlab: an object already in the tree is not sent",
        !actions.some((a) => a.file_path === "objects/bb/live"));
  eq("gitlab: the manifest still carries the per-file lock",
     actions.find((a) => a.file_path === "manifest.json").last_commit_id, "head1");

  const fj = mockFetch([[/\/contents$/, () => ({ status: 201, json: { commit: { sha: "fjc" } } })]]);
  const fjHost = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  await fjHost.commit({ branch: "m", message: "s", parent: "head1", branchExists: true, files, removed });
  eq("forgejo: the same files, and a deletion that names its blob",
     fj[0].body.files.map((f) => [f.operation, f.path, f.sha || null]),
     [["create", "objects/aa/new", null], ["create", "objects/cc/back", null],
      ["update", "manifest.json", "oldsha"], ["delete", "objects/dd/gone", "ddgone"]]);
}
{
  // Over the ceiling: the deletions ride in the last commit, with the manifest,
  // so the tree never lacks an object the branch's manifest names.
  const seen = mockFetch([
    [/\/repository\/commits$/, () => ({ status: 201, json: { id: "gl" + seen.length } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r", maxBodyBytes: 1024 * 1024 });
  const chunk = (i) => ({ path: `objects/0${i}/x`, bytes: new Uint8Array(300 * 1024), id: `0${i}x`, create: true });
  const files = [chunk(1), chunk(2), chunk(3), chunk(4), { path: "manifest.json", bytes: enc.encode("{}"), replaces: "old" }];
  const removed = [{ path: "objects/ee/a", id: "eea" }, { path: "objects/ff/b", id: "ffb" }];
  await host.commit({ branch: "m", message: "big", parent: "p", branchExists: true, files, removed });
  const commits = seen.filter((r) => r.url.endsWith("/repository/commits"));
  eq("the deletions are in the last commit only",
     commits.map((r) => r.body.actions.filter((a) => a.action === "delete").length), [0, 2]);
  eq("and the manifest is there with them",
     commits.map((r) => r.body.actions.some((a) => a.file_path === "manifest.json")), [false, true]);
}

// Forgejo's tree listing comes in pages
console.log("\nforgejo reads every page of a tree");
{
  const pageOf = (n, from) => Array.from({ length: n }, (_, i) => ({ type: "blob", path: `objects/p${from + i}`, sha: `s${from + i}` }));
  const seen = mockFetch([[/\/git\/trees\//, (m, url) => {
    const page = Number(new URL(url).searchParams.get("page") || 1);
    return page === 1 ? { json: { tree: pageOf(3, 0), truncated: true, total_count: 5 } }
      : { json: { tree: pageOf(2, 3), truncated: false, total_count: 5 } };
  }]]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  const entries = await host.readTree("tree1");
  eq("both pages are read", seen.length, 2);
  eq("and every entry returned", entries.map((e) => e.id), ["s0", "s1", "s2", "s3", "s4"]);
}
{
  // A server that ignores the page parameter answers the first page again.
  mockFetch([[/\/git\/trees\//, () => ({ json: { tree: [{ type: "blob", path: "objects/a", sha: "a" }], truncated: true } })]]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  let message = "";
  try { await host.readTree("tree1"); } catch (err) { message = err.message; }
  check("a listing that cannot be completed is refused, not taken as whole", /truncated/.test(message), message);
}
{
  mockFetch([[/\/git\/trees\//, () => ({ json: { tree: [{ type: "blob", path: "objects/a", sha: "a" }], truncated: false } })]]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  eq("a small tree is one request", (await host.readTree("tree1")).length, 1);
}

// Creating a branch, which is what a machine's first commit has to do
console.log("\nstarting a new branch on the batch-commit hosts");
{
  // GitLab rejects a commit onto a branch that does not exist unless it is told
  // which existing branch to start it from. The adapter used to name the target
  // itself, and the service answered "You can only create or edit files when you
  // are on a branch", which is true and unhelpful.
  const seen = mockFetch([
    [/\/projects\/[^/]+$/, () => ({ status: 200, json: {
      default_branch: "main", empty_repo: false, visibility: "private"
    } })],
    [/\/repository\/commits$/, () => ({ status: 201, json: { id: "glnew" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  const result = await host.commit({
    branch: "machine-abc", message: "create", branchExists: false,
    files: [{ path: "manifest.json", bytes: enc.encode("{}") }]
  });
  const body = seen.find((r) => r.method === "POST").body;
  eq("the commit targets the new branch", body.branch, "machine-abc");
  eq("and starts it from the default branch", body.start_branch, "main");
  check("which is not the branch being created",
        body.start_branch !== body.branch,
        "starting a branch from itself is the bug this pins");
  check("no parent is pinned when there is none", body.start_sha === undefined);
  eq("the commit id comes back", result.commit, "glnew");
}
{
  // An empty repository has no branch to start from, and GitLab takes the first
  // commit with the target named alone. Sending start_branch there would fail.
  const seen = mockFetch([
    [/\/projects\/[^/]+$/, () => ({ status: 200, json: {
      default_branch: null, empty_repo: true, visibility: "private"
    } })],
    [/\/repository\/commits$/, () => ({ status: 201, json: { id: "glfirst" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  await host.commit({
    branch: "machine-abc", message: "create", branchExists: false,
    files: [{ path: "manifest.json", bytes: enc.encode("{}") }]
  });
  const body = seen.find((r) => r.method === "POST").body;
  check("an empty repository is committed to with no start branch",
        body.start_branch === undefined, JSON.stringify(body.start_branch));
}
{
  // A repository with commits but no default branch cannot be branched from,
  // and saying so beats a service error the user has to decode.
  mockFetch([
    [/\/projects\/[^/]+$/, () => ({ status: 200, json: {
      default_branch: null, empty_repo: false, visibility: "private"
    } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  let message = "";
  try {
    await host.commit({
      branch: "machine-abc", message: "create", branchExists: false,
      files: [{ path: "manifest.json", bytes: enc.encode("{}") }]
    });
  } catch (err) { message = err.message; }
  check("no default branch is reported clearly",
        /no default branch/.test(message), message);
}
{
  // Forgejo commits onto `branch` and creates `new_branch` from it, so the two
  // are not interchangeable. Sending only `branch` cannot create anything.
  const seen = mockFetch([
    [/\/repos\/[^/]+\/[^/]+$/, () => ({ status: 200, json: {
      default_branch: "main", empty: false, private: true
    } })],
    [/\/contents$/, () => ({ status: 201, json: { commit: { sha: "fjnew" } } })]
  ]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  await host.commit({
    branch: "machine-abc", message: "create", branchExists: false,
    files: [{ path: "manifest.json", bytes: enc.encode("{}") }]
  });
  const body = seen.find((r) => r.method === "POST").body;
  eq("it commits onto the existing default branch", body.branch, "main");
  eq("and asks for the machine branch to be created from it",
     body.new_branch, "machine-abc");
}
{
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  mockFetch([
    [/\/repos\/[^/]+\/[^/]+$/, () => ({ status: 200, json: {
      default_branch: null, empty: true, private: true
    } })]
  ]);
  let message = "";
  try {
    await host.commit({
      branch: "machine-abc", message: "create", branchExists: false,
      files: [{ path: "manifest.json", bytes: enc.encode("{}") }]
    });
  } catch (err) { message = err.message; }
  check("an empty repository is refused with a reason",
        /no commits yet/.test(message), message);
}
{
  // Who can read the repository, as editor.html shows it beside the title:
  // each host says it in its own words, from the answer validate() reads.
  const asked = async (kind, repo) => {
    const user = kind === "gitlab" ? { username: "u" } : { login: "u" };
    const where = kind === "gitlab" ? /\/projects\/[^/]+$/ : /\/repos\/[^/]+\/[^/]+$/;
    const seen = mockFetch([[/\/user$/, () => ({ json: user })], [where, () => ({ json: repo })]]);
    const info = await createHost(kind, { token: "t", owner: "o", repo: "r" }).validate();
    return [info.visibility, info.private, seen.length];
  };
  const push = { permissions: { push: true } };
  eq("GitHub: its own visibility word, private or public, in the two requests validate() made",
     [await asked("github", { visibility: "private", private: true, ...push }), await asked("github", { visibility: "public", private: false, ...push })],
     [["private", true, 2], ["public", false, 2]]);
  eq("GitHub Enterprise's internal is internal, and an answer without the word goes by private",
     [await asked("github", { visibility: "internal", private: true, ...push }), await asked("github", { private: true, ...push }),
      await asked("github", { private: false, ...push })],
     [["internal", true, 2], ["private", true, 2], ["public", false, 2]]);
  const developer = { permissions: { project_access: { access_level: 30 } } };
  eq("GitLab: private, internal and public as it says them",
     [await asked("gitlab", { visibility: "private", ...developer }), await asked("gitlab", { visibility: "internal", ...developer }),
      await asked("gitlab", { visibility: "public", ...developer })],
     [["private", true, 2], ["internal", true, 2], ["public", false, 2]]);
  const { visibilityOf } = await import("./host/adapter.js");
  eq("visibilityOf: a host's word first, else Forgejo's flags, else public",
     [visibilityOf({ visibility: "internal", private: true }), visibilityOf({ visibility: "odd", private: true }),
      visibilityOf({ internal: true }), visibilityOf({}), visibilityOf(null)],
     ["internal", "private", "internal", "public", "public"]);
  eq("Forgejo: private, internal (signed-in users) and public",
     [await asked("forgejo", { private: true, ...push }), await asked("forgejo", { private: false, internal: true, ...push }),
      await asked("forgejo", { private: false, internal: false, ...push })],
     [["private", true, 2], ["internal", false, 2], ["public", false, 2]]);
}
{
  // validate() already fetches the project, so the commit that follows it must
  // not fetch it again. A per-sync extra request is spent from the same budget
  // the whole design is bounded by.
  const seen = mockFetch([
    [/\/user$/, () => ({ status: 200, json: { username: "u" } })],
    [/\/projects\/[^/]+$/, () => ({ status: 200, json: {
      default_branch: "main", empty_repo: false, visibility: "private",
      permissions: { project_access: { access_level: 40 } }
    } })],
    [/\/repository\/commits$/, () => ({ status: 201, json: { id: "glnew" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  await host.validate();
  const before = seen.length;
  await host.commit({
    branch: "machine-abc", message: "create", branchExists: false,
    files: [{ path: "manifest.json", bytes: enc.encode("{}") }]
  });
  eq("the commit after validate costs one request", seen.length - before, 1);
}

// What a batch commit is allowed to say about a branch that already exists.
// Both of these needed a second sync to appear, and until the batch-commit
// harness ran, nothing had ever synced to GitLab twice.
{
  const seen = mockFetch([
    [/\/projects\/[^/]+$/, () => ({ json: { default_branch: "main", empty: false } })],
    [/repository\/commits$/, () => ({ json: { id: "c2" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  await host.commit({
    branch: "machine", message: "second sync", parent: "c1", branchExists: true,
    files: [{ path: "manifest.json", bytes: enc.encode("{}"), replaces: "blob1" }]
  });
  const body = seen[seen.length - 1].body;
  // start_sha and start_branch both mean "create this branch from there", so
  // either one names a branch that already exists and the commit is refused
  // outright with "A branch called X already exists".
  check("gitlab does not try to start a branch that is already there",
        !("start_sha" in body) && !("start_branch" in body),
        JSON.stringify(Object.keys(body)));
  eq("it commits onto the branch itself", body.branch, "machine");
}
{
  const seen = mockFetch([
    [/\/projects\/[^/]+$/, () => ({ json: { default_branch: "main", empty: false } })],
    [/repository\/commits$/, () => ({ json: { id: "c2" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  await host.commit({
    branch: "machine", message: "second sync", parent: "c1", branchExists: true,
    files: [
      { path: "objects/aa/new", bytes: enc.encode("fresh") },
      // Carried so GitHub's tree can name every live object. A batch commit
      // inherits the previous tree, so asking it to create these is asking for
      // files that already exist.
      { path: "objects/bb/old", bytes: enc.encode("already there"), skipUpload: true },
      { path: "manifest.json", bytes: enc.encode("{}"), replaces: "blob1" }
    ]
  });
  const actions = seen[seen.length - 1].body.actions;
  eq("only the files that actually move are sent", actions.length, 2);
  check("the one already in the repository is not among them",
        !actions.some((a) => a.file_path === "objects/bb/old"),
        JSON.stringify(actions.map((a) => a.file_path)));
  eq("a replaced file is an update", actions.find((a) => a.file_path === "manifest.json").action,
     "update");
  eq("and a new one is a create", actions.find((a) => a.file_path === "objects/aa/new").action,
     "create");
}
{
  const seen = mockFetch([
    [/\/repos\/[^/]+\/[^/]+$/, () => ({ json: { default_branch: "main", empty: false } })],
    [/contents$/, () => ({ json: { commit: { sha: "c2" } } })]
  ]);
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  await host.commit({
    branch: "machine", message: "second sync", parent: "c1", branchExists: true,
    files: [
      { path: "objects/aa/new", bytes: enc.encode("fresh") },
      { path: "objects/bb/old", bytes: enc.encode("already there"), skipUpload: true }
    ]
  });
  const sent = seen[seen.length - 1].body.files;
  eq("forgejo sends only the files that move", sent.length, 1);
  eq("and it is the new one", sent[0].path, "objects/aa/new");
}
{
  // The body estimate is what refuses an oversized commit before spending a
  // request on it, so it has to be measured on what is actually sent. Counting
  // the skipped files inflated it and would refuse commits that would have fit.
  const seen = mockFetch([
    [/\/projects\/[^/]+$/, () => ({ json: { default_branch: "main", empty: false } })],
    [/repository\/commits$/, () => ({ json: { id: "c2" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  const big = { path: "objects/cc/big", bytes: new Uint8Array(30 * 1024 * 1024), skipUpload: true };
  let sent = true;
  try {
    await host.commit({
      branch: "machine", message: "mostly skipped", parent: "c1", branchExists: true,
      files: [big, { path: "manifest.json", bytes: enc.encode("{}"), replaces: "b" }]
    });
  } catch { sent = false; }
  check("a commit whose bulk is skipped is not refused for size", sent);
  eq("and only the small file was sent", seen[seen.length - 1].body.actions.length, 1);
}

{
  // The one field GitLab's API offers that might refuse a stale writer is only
  // sent when a caller supplies it, so an ordinary sync's payload is unchanged.
  const seen = mockFetch([
    [/\/projects\/[^/]+$/, () => ({ json: { default_branch: "main", empty: false } })],
    [/repository\/commits$/, () => ({ json: { id: "c2" } })]
  ]);
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  await host.commit({
    branch: "machine", message: "with a lock", parent: "c1", branchExists: true,
    files: [
      { path: "manifest.json", bytes: enc.encode("{}"), replaces: "b1", lastCommit: "c1" },
      { path: "objects/aa/new", bytes: enc.encode("x") }
    ]
  });
  const actions = seen[seen.length - 1].body.actions;
  eq("a file that names its last commit sends last_commit_id",
     actions.find((a) => a.file_path === "manifest.json").last_commit_id, "c1");
  check("and one that does not, does not",
        !("last_commit_id" in actions.find((a) => a.file_path === "objects/aa/new")));
}

// Branch deletion, which exists so a tool can remove the branch it created.
{
  const cases = [
    ["github",  /\/git\/refs\/heads\/cas-probe-x$/,        "DELETE /git/refs/heads/{branch}"],
    ["gitlab",  /\/repository\/branches\/cas-probe-x$/,     "DELETE /repository/branches/{branch}"],
    ["forgejo", /\/branches\/cas-probe-x$/,                 "DELETE /branches/{branch}"]
  ];
  for (const [kind, pattern, label] of cases) {
    const seen = mockFetch([[pattern, () => ({ status: 204, json: null })]]);
    const host = createHost(kind, { token: "t", owner: "o", repo: "r" });
    const got = await host.deleteBranch("cas-probe-x");
    const call = seen[seen.length - 1];
    eq(`${kind} deletes with ${label}`, call.method, "DELETE");
    check(`${kind} names the branch in the path`, pattern.test(call.url), call.url);
    eq(`${kind} returns the branch it removed`, got, "cas-probe-x");
  }
}

// Capabilities are declared honestly rather than emulated badly
// A 403 is a refusal to wait out only when the service says so. A token
// without the scope answers 403 too, and three minutes of sleeping before
// reporting it would be the wrong answer.
{
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return mockResponse(403, { message: "Resource not accessible by personal access token" });
  };
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  const started = Date.now();
  let err = null;
  try { await host.governed(() => host.request("GET", "/user")); } catch (e) { err = e; }
  check("a 403 that is not a rate limit is an ordinary error", err && err.status === 403 && !(err instanceof RateLimited),
        err && err.message);
  eq("made once, with no backoff", calls, 1);
  check("and immediately", Date.now() - started < 500);

  globalThis.fetch = async () => mockResponse(403, { message: "You have exceeded a secondary rate limit" }, { "retry-after": "1" });
  let limited = null;
  try { await host.request("GET", "/user"); } catch (e) { limited = e; }
  check("a 403 carrying retry-after is a rate limit", limited instanceof RateLimited && limited.retryAfterSeconds === 1,
        limited && limited.message);
  globalThis.fetch = async () => mockResponse(403, { message: "API rate limit exceeded for user" }, { "x-ratelimit-remaining": "0" });
  limited = null;
  try { await host.request("GET", "/user"); } catch (e) { limited = e; }
  check("so is one with the budget exhausted", limited instanceof RateLimited);
}

// A request that gets no response at all -- the browser's TypeError, "Failed
// to fetch" -- is asked again when that is safe (a read, a content-addressed
// write), and is reported naming the request when it is not or keeps failing.
// The first request of an idle sync is a read, and one dropped connection
// used to fail the sync with the browser's bare words.
{
  const dropped = () => { throw new TypeError("Failed to fetch"); };
  for (const kind of ["github", "gitlab", "forgejo"]) {
    let calls = 0;
    globalThis.fetch = async () => (++calls <= 2 ? dropped() : mockResponse(200, { ok: true }));
    const host = createHost(kind, { token: "secret-token", owner: "o", repo: "r" });
    host.retryDelayMs = 1;
    eq(`${kind}: a read with no response is asked again until one comes`, await host.request("GET", "/x"), { ok: true });
    eq(`${kind}: three asks for two drops`, calls, 3);
  }
  let calls = 0;
  globalThis.fetch = async () => { calls++; dropped(); };
  const host = createHost("github", { token: "secret-token", owner: "o", repo: "r" });
  host.retryDelayMs = 1;
  let err = null;
  try { await host.request("GET", "/repos/o/r/git/ref/heads/main"); } catch (e) { err = e; }
  eq("a read that never gets an answer stops after four tries", calls, 4);
  check("and says which request it was, and to which host",
        err && /^GET api\.github\.com\/repos\/o\/r\/git\/ref\/heads\/main got no response \(Failed to fetch\)/.test(err.message), err && err.message);
  check("marked as a network failure, the browser's error kept as its cause",
        err && err.network === true && err.cause instanceof TypeError);
  check("with no token in the words", err && !err.message.includes("secret-token"));

  calls = 0;
  err = null;
  try { await host.request("POST", "/repos/o/r/git/commits", { body: {} }); } catch (e) { err = e; }
  eq("a commit with no response is not asked again: it may have landed", calls, 1);
  check("but is reported the same way", err && err.network === true && /^POST api\.github\.com\/repos\/o\/r\/git\/commits got no response/.test(err.message), err && err.message);

  calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? dropped() : mockResponse(201, { sha: "abc" }));
  eq("a content-addressed write is still asked again",
     await host.request("POST", "/repos/o/r/git/blobs", { body: {}, retryOn5xx: true }), { sha: "abc" });
  eq("once, here", calls, 2);
}

// No read may come from a browser's HTTP cache. GitHub lets a reference be
// cached for 60 s and updates it at another URL; in Chrome that restored a
// state six syncs old. Writes keep the default mode, since skipping the cache
// also skips Chrome's preflight cache and costs a preflight per write.
{
  for (const kind of ["github", "gitlab", "forgejo"]) {
    const modes = [];
    globalThis.fetch = async (url, init = {}) => { modes.push([init.method, init.cache]); return mockResponse(200, {}); };
    const host = createHost(kind, { token: "t", owner: "o", repo: "r" });
    await host.request("GET", "/x");
    await host.request("POST", "/x", { body: {} });
    await host.request("PATCH", "/x", { body: {} });
    eq(`${kind}: a read skips the browser's cache`, modes[0], ["GET", "no-store"]);
    eq(`${kind}: writes keep the default`, modes.slice(1), [["POST", "default"], ["PATCH", "default"]]);
  }
  const modes = [];
  globalThis.fetch = async (url, init = {}) => { modes.push(init.cache); return mockResponse(200, {}); };
  await createHost("github", { token: "t", owner: "o", repo: "r", bypassCache: "all" }).request("POST", "/x", { body: {} });
  await createHost("github", { token: "t", owner: "o", repo: "r", bypassCache: "none" }).request("GET", "/x");
  eq("the measured variants: every request uncached, or none", modes, ["no-store", "default"]);
  let refused = null;
  try { createHost("github", { token: "t", owner: "o", repo: "r", bypassCache: "sometimes" }); } catch (e) { refused = e; }
  check("an unknown mode is refused, not read as none", refused && /bypassCache/.test(refused.message));
}

// The tree endpoint says when it has cut a listing short; a listing missing
// entries would read as a machine missing chunks.
{
  mockFetch([
    [/\/git\/trees\/t1/, () => ({ json: { sha: "t1", truncated: true, tree: [{ path: "manifest.json", type: "blob", sha: "m" }] } })]
  ]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  let err = null;
  try { await host.readTree("t1"); } catch (e) { err = e; }
  check("a truncated tree listing is refused rather than used", err && /truncated/.test(err.message), err && err.message);
}
// History pages at 100; a bisect over a longer history needs the pages.
{
  const seen = mockFetch([
    [/\/commits\?sha=machine&per_page=100&page=1/, () => ({ json: Array.from({ length: 100 }, (_, i) => ({ sha: `c${i}`, commit: { message: "m" } })) })],
    // Page 2 at the same per_page: the service offsets pages by it, so asking
    // for page 2 at 50 would return commits 51 to 100 again.
    [/\/commits\?sha=machine&per_page=100&page=2/, () => ({ json: Array.from({ length: 20 }, (_, i) => ({ sha: `d${i}`, commit: { message: "m" } })) })]
  ]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  const log = await host.history("machine", { limit: 150 });
  eq("two pages were fetched", seen.length, 2);
  eq("and joined, stopping at the short page", log.length, 120);
}
// A branch name with a slash is a nested ref, and one with a space must be
// encoded without losing the slash.
{
  const seen = mockFetch([[/./, () => ({ status: 404, json: {} })]]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  await host.resolveRef("feature/a b");
  check("ref paths keep slashes and encode the rest", seen[0].url.endsWith("/git/ref/heads/feature/a%20b"), seen[0].url);
}
// Forking starts a branch at a commit on every host.
{
  const gh = mockFetch([[/\/git\/refs$/, (m, u, body) => ({ status: 201, json: body })]]);
  const host = createHost("github", { token: "t", owner: "o", repo: "r" });
  eq("github: a branch from a commit", await host.createBranch("fork-1", "abc"), "fork-1");
  eq("as a heads ref", gh[0].body, { ref: "refs/heads/fork-1", sha: "abc" });

  const gl = mockFetch([[/\/repository\/branches$/, (m, u, body) => ({ status: 201, json: { name: body.branch } })]]);
  const lab = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  eq("gitlab: a branch from a commit", await lab.createBranch("fork-1", "abc"), "fork-1");
  eq("naming the commit as ref", gl[0].body, { branch: "fork-1", ref: "abc" });

  const fj = mockFetch([[/\/branches$/, (m, u, body) => ({ status: 201, json: { name: body.new_branch_name } })]]);
  const forge = createHost("forgejo", { token: "t", owner: "o", repo: "r", endpoint: "https://codeberg.org/api/v1" });
  eq("forgejo: a branch from a commit", await forge.createBranch("fork-1", "abc"), "fork-1");
  eq("naming the commit as old_ref_name", fj[0].body, { new_branch_name: "fork-1", old_ref_name: "abc" });
}

console.log("\ncapabilities");
check("only github offers parentless commits",
      GitHubHost.capabilities.orphanCommit &&
      !ForgejoHost.capabilities.orphanCommit &&
      !GitLabHost.capabilities.orphanCommit);
// GitHub's is on the reference. GitLab's and Forgejo's are per-file locks on
// the manifest, which every sync updates, so each amounts to the same
// guarantee. All three measured by cas-probe; Forgejo's is the strongest, since
// its API requires the lock on every update and no unlocked path exists.
check("all three hosts offer a compare-and-swap, each by a measured mechanism",
      GitHubHost.capabilities.casRef &&
      GitLabHost.capabilities.casRef &&
      ForgejoHost.capabilities.casRef);
{
  let refused = false;
  const host = createHost("gitlab", { token: "t", owner: "o", repo: "r" });
  try {
    await host.commit({ branch: "m", message: "x", files: [], orphan: true });
  } catch (err) { refused = /parentless/.test(err.message); }
  check("gitlab refuses an orphan commit rather than faking it", refused);
}
{
  // Refused before sending, and before anything else either. Resolving the
  // branch takes a request, and spending one on a body that can never be sent
  // draws from the same budget the whole design is bounded by.
  const seen = mockFetch([]);
  let refused = false;
  const host = createHost("forgejo", { token: "t", owner: "o", repo: "r" });
  const huge = { path: "objects/aa/1", bytes: new Uint8Array(40 * 1024 * 1024) };
  try {
    await host.commit({ branch: "m", message: "x", files: [huge] });
  } catch (err) { refused = /ceiling/.test(err.message); }
  check("a batch body over the ceiling is refused before sending", refused);
  eq("and costs no requests at all", seen.length, 0);
}

// The portability result, executable
const comparison = compareHosts(941, 256 * 1024);
const gh = comparison.find((c) => c.host === "github");
const fj = comparison.find((c) => c.host === "forgejo");
eq("compaction is 944 requests on github", gh.requests, 944);
eq("compaction is 1 request on forgejo", fj.requests, 1);
check("but forgejo's single body blows the size ceiling", fj.exceedsBodyLimit);
check("github's per-object body stays small", !gh.exceedsBodyLimit);

console.log("\nhistory pages the way the service does");
{
  // 250 commits, newest first, paged by offset = (page - 1) * per_page as the
  // REST API documents. Shrinking per_page for the last page re-read commits
  // already returned: a limit of 150 came back as 100 distinct commits.
  const commits = Array.from({ length: 250 }, (_, i) => ({ sha: `c${249 - i}`,
    commit: { message: "", committer: { date: "2026-01-01" } } }));
  const gh = new GitHubHost({ token: "t", owner: "o", repo: "r" });
  gh.request = async (method, url) => {
    const q = new URL(url, "https://api.github.com").searchParams;
    const per = Number(q.get("per_page")), page = Number(q.get("page") || 1);
    return commits.slice((page - 1) * per, page * per);
  };
  for (const limit of [50, 150, 250, 400]) {
    const got = (await gh.history("main", { limit })).map((c) => c.commit);
    const want = commits.slice(0, limit).map((c) => c.sha);
    check(`a limit of ${limit} returns the newest ${want.length}, each once, in order`,
          got.length === want.length && got.every((x, i) => x === want[i]),
          `${got.length} returned, ${new Set(got).size} distinct`);
  }
}

{
  // The same on GitLab and Forgejo, each with the service's own cap. Forgejo's
  // cap here is 30, below the 50 the adapter asks for, as an instance may set:
  // every page is short and only an empty one ends the history.
  const make = (n, id) => Array.from({ length: n }, (_, i) => ({ [id]: `c${n - 1 - i}`,
    id: `c${n - 1 - i}`, sha: `c${n - 1 - i}`, message: "", commit: { message: "" } }));
  const gitlabCommits = make(250, "id");
  const gl = new GitLabHost({ token: "t", owner: "o", repo: "r" });
  gl.request = async (method, url) => {
    const q = new URL(url, "https://gitlab.com").searchParams;
    const per = Math.min(100, Number(q.get("per_page"))), page = Number(q.get("page") || 1);
    return gitlabCommits.slice((page - 1) * per, page * per);
  };
  const forgejoCommits = make(130, "sha");
  const fj = new ForgejoHost({ token: "t", owner: "o", repo: "r", endpoint: "https://codeberg.org" });
  fj.request = async (method, url) => {
    const q = new URL(url, "https://codeberg.org").searchParams;
    const per = Math.min(30, Number(q.get("limit"))), page = Number(q.get("page") || 1);
    return forgejoCommits.slice((page - 1) * per, page * per);
  };
  for (const [name, host, all] of [["gitlab", gl, gitlabCommits], ["forgejo", fj, forgejoCommits]]) {
    for (const limit of [200]) {
      const got = (await host.history("main", { limit })).map((c) => c.commit);
      const want = all.slice(0, limit).map((c) => c.id);
      check(`${name}: bisect's limit of ${limit} returns all ${want.length} commits, each once`,
            got.length === want.length && got.every((x, i) => x === want[i]),
            `${got.length} returned, ${new Set(got).size} distinct`);
    }
  }
}

{
  // Each kind goes to its own service unless told otherwise; a Gitea token
  // must not reach Codeberg because gitea shares Forgejo's adapter.
  const endpointOf = (kind, extra = {}) => createHost(kind, { token: "t", owner: "o", repo: "r", ...extra }).endpoint;
  check("gitea defaults to gitea.com", endpointOf("gitea") === "https://gitea.com/api/v1", endpointOf("gitea"));
  check("forgejo and codeberg still default to Codeberg",
        endpointOf("forgejo") === "https://codeberg.org/api/v1" && endpointOf("codeberg") === "https://codeberg.org/api/v1");
  check("and an endpoint given explicitly wins",
        endpointOf("gitea", { endpoint: "https://git.example.org/api/v1" }) === "https://git.example.org/api/v1");
}

{
  // Compaction's forced move looks at the branch first and does not move it
  // if another writer has.
  const files = [{ path: "manifest.json", bytes: new Uint8Array([1]), id: "a".repeat(40) }];
  const routes = (head) => [
    [/\/git\/blobs$/, () => ({ status: 201, json: { sha: "a".repeat(40) } })],
    [/\/git\/trees$/, () => ({ status: 201, json: { sha: "t".repeat(40) } })],
    [/\/git\/commits$/, () => ({ status: 201, json: { sha: "c".repeat(40) } })],
    [/\/git\/ref\/heads\/m$/, (m) => (m === "GET" ? { json: { object: { sha: head } } } : null)],
    [/\/git\/commits\//, () => ({ json: { tree: { sha: "t".repeat(40) } } })],
    [/\/git\/refs\/heads\/m$/, (m, u, body) => (m === "PATCH" ? { json: { object: { sha: body.sha } } } : null)]
  ];
  let seen = mockFetch(routes("b".repeat(40)));
  let gh = createHost("github", { token: "t", owner: "o", repo: "r" });
  let err = null;
  try {
    await gh.commit({ branch: "m", message: "compaction", files, parent: null, orphan: true,
      branchExists: true, expectedHead: "e".repeat(40) });
  } catch (e) { err = e; }
  check("a forced move over a moved branch is refused", err && err.moved === true && err.status === 409,
        err && err.message);
  check("and no PATCH is sent", !seen.some((r) => r.method === "PATCH"));
  seen = mockFetch(routes("e".repeat(40)));
  gh = createHost("github", { token: "t", owner: "o", repo: "r" });
  await gh.commit({ branch: "m", message: "compaction", files, parent: null, orphan: true,
    branchExists: true, expectedHead: "e".repeat(40) });
  const patch = seen.find((r) => r.method === "PATCH");
  check("a branch where it was expected is forced", patch && patch.body.force === true, JSON.stringify(patch));
}

console.log("\na token the browser can put in a header");
{
  // Connect failed in a real tab with "Failed to execute 'fetch' on 'Window':
  // ... String contains non ISO-8859-1 code point": the pasted token carried
  // a character no header may hold. Every host sends the token in a header.
  const token = "github_pat_11ABCDEFG0abcdefghij_KLMNOPqrstuvwxyz0123456789";
  for (const [kind, Host] of [["github", GitHubHost], ["gitlab", GitLabHost], ["forgejo", ForgejoHost]]) {
    const host = new Host({ token: `﻿ ${token}​ `, owner: "o", repo: "r" });
    eq(`${kind}: clipboard debris at the edges and zero-width characters are dropped`, host.token, token);
    const header = Object.values(host.authHeaders()).join(" ");
    check(`${kind}: and the header is plain ISO-8859-1`, /^[\x20-\xFF]*$/.test(header));
  }
  let message = "";
  try { new GitHubHost({ token: "github_pat_11ABC…", owner: "o", repo: "r" }); } catch (err) { message = err.message; }
  check("a token cut short with an ellipsis is refused, naming the character",
        /U\+2026/.test(message) && /position 17 of 17/.test(message), message);
  check("and the message never repeats the token", !message.includes("github_pat_11ABC"));
  let empty = "";
  try { new GitHubHost({ token: "​  ", owner: "o", repo: "r" }); } catch (err) { empty = err.message; }
  check("a token that is only debris is no token", /token is required/.test(empty), empty);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
