// How fast can a large machine sync be on GitHub, and what limits it?
//
// The case that asked: `apk add python3` leaves some 30-40 MB of new disk,
// 120-160 chunks of 256 KiB, and the machine lane uploads each as one blob
// request, 8 in flight, under the governor's 150 writes a minute
// (src/core/governor.js), which was set well under the lowest rate GitHub
// was seen to refuse (662 a minute). Two ways to make such a sync faster,
// each measured here before anything changes:
//
//   rate      the same sync, the governor's rate raised (RATES, default
//             150,300,450): whether GitHub refuses, and what it saves.
//   graphql   the same bytes as GraphQL createCommitOnBranch commits of
//             BATCH_MB each (default 4, GRAPHQL_COMMIT_BYTES): one request
//             for many chunks instead of one a chunk, if GitHub counts it as
//             one write. Only the upload is timed: the machine lane would
//             still need its manifest, which this does not write.
//
// The rounds alternate the variants (ROUNDS, default 2), with a pause
// between trials (COOL_S, default 75) so one trial's writes are out of the
// minute the next is counted in.
//
// Measured on rrd-sandbox, 2026-12-10, and kept at 150 for it: 160 chunks
// took 65-66 s at 150, 37-38 s at 300 and 37-62 s at 450, none refused, and
// 48 s as GraphQL (a second round's failed, 499); 480 chunks took 202 s at
// 150 and 514 s at 300, where GitHub refused seven writes. The figures are
// in the governor's header.
//
//   GITHUB_TOKEN="$(gh auth token)" node src/analysis/sync-speed.mjs owner/repo
//
// CHUNKS (default 160) sets the sync's size; GRAPHQL=0 times REST alone.
// The token is read from the environment, never printed. It writes to a throwaway branch named
// opencode-syncspeed-*, deleted at the end. Use a repository kept for tests.

import { webcrypto } from "node:crypto";
import { Machine } from "../core/machine.js";
import { MemoryDevice } from "../device/memory.js";
import { Governor } from "../core/governor.js";
import { createHost } from "../host/index.js";

const slug = process.argv[2];
if (!slug || !slug.includes("/")) {
  console.error("usage: GITHUB_TOKEN=... node src/analysis/sync-speed.mjs <owner/repo>");
  process.exit(2);
}
const token = process.env.GITHUB_TOKEN;
if (!token) { console.error("set GITHUB_TOKEN in the environment; it is never printed"); process.exit(2); }

const num = (name, fallback) => Number(process.env[name] || fallback);
const CHUNK = 256 * 1024;
const CHUNKS = num("CHUNKS", 160);
const ROUNDS = num("ROUNDS", 2);
const COOL = num("COOL_S", 75) * 1000;
const BATCH = num("BATCH_MB", 4) * 1024 * 1024;
const RATES = (process.env.RATES || "150,300,450").split(",").map(Number);
const GRAPHQL = process.env.GRAPHQL !== "0";   // GRAPHQL=0 leaves that variant out
const DISK = Math.ceil((CHUNKS + 8) * CHUNK / (1024 * 1024)) * 1024 * 1024;
const [owner, repo] = slug.split("/");
const branch = `opencode-syncspeed-${Date.now().toString(36)}`;

const say = (label, value) => console.log(`  ${label.padEnd(30)} ${value}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes) => (bytes / 1e6).toFixed(1);

/** Chunks that cannot deduplicate or compress: what installed programs mostly are. */
function randomChunk() {
  const bytes = new Uint8Array(CHUNK);
  for (let at = 0; at < CHUNK; at += 65536) webcrypto.getRandomValues(bytes.subarray(at, at + 65536));
  return bytes;
}

const governor = (rate) => new Governor({ ratePerMin: rate, concurrency: 8 });
const host = createHost("github", { token, owner, repo, governor: governor(150) });

/** A trial of the machine lane's own sync, at a governor rate. */
async function restTrial(machine, device, rate) {
  const g = governor(rate);
  host.governor = g;
  machine.governor = g;
  for (let i = 0; i < CHUNKS; i++) device.write(i * CHUNK, randomChunk());
  const result = await machine.sync({ message: `syncspeed: rest at ${rate}/min` });
  return { variant: `REST, ${rate}/min`, seconds: result.seconds, requests: result.requests,
    bytes: result.bytesUploaded, refused: g.stats.refused, waitedS: g.stats.waitedMs / 1000,
    halvings: g.stats.halvings };
}

/** The same bytes as GraphQL commits of BATCH bytes, one after another. */
async function graphqlTrial(round) {
  const g = governor(150);
  host.governor = g;
  const perCommit = Math.max(1, Math.floor(BATCH / CHUNK));
  const started = Date.now();
  let head = (await host.resolveRef(branch)).commit;
  let requests = 0, bytes = 0, commits = 0;
  const times = [];
  for (let first = 0; first < CHUNKS; first += perCommit) {
    const files = [];
    for (let i = first; i < Math.min(CHUNKS, first + perCommit); i++) {
      files.push({ path: `probe/r${round}/c${String(i).padStart(4, "0")}`, bytes: randomChunk() });
    }
    const t0 = Date.now();
    const made = await host.commitOnBranch({ branch, expectedHead: head, message: `syncspeed: graphql ${round}.${commits}`, files });
    times.push((Date.now() - t0) / 1000);
    head = made.commit;
    requests += made.requests;
    bytes += files.length * CHUNK;
    commits++;
  }
  // Out of the tree again, so later trials' commits do not carry it.
  const removed = [];
  for (let i = 0; i < CHUNKS; i++) removed.push(`probe/r${round}/c${String(i).padStart(4, "0")}`);
  // The sync is over before the cleanup, which no real sync makes.
  const seconds = (Date.now() - started) / 1000;
  await host.commitOnBranch({ branch, expectedHead: head, message: `syncspeed: graphql ${round} removed`, removed });
  times.sort((a, b) => a - b);
  // A machine sync's reads before its commits, as a REST sync counts them:
  // two resolveRef and a tree read (the trial made one of the resolves).
  return { variant: `GraphQL, ${perCommit} chunks a commit`, seconds,
    requests: requests + 3, bytes, refused: g.stats.refused, waitedS: g.stats.waitedMs / 1000,
    halvings: g.stats.halvings, perCommit: `median ${times[times.length >> 1].toFixed(2)} s, max ${times[times.length - 1].toFixed(2)} s, ${commits} commits` };
}

const rows = [];
let made = false;
try {
  const who = await host.validate();
  say("repository", `${slug} (${who.private ? "private" : "public"})`);
  if (!who.canWrite) throw new Error("the token cannot write to this repository");
  say("branch", branch);
  say("sync size", `${CHUNKS} chunks of 256 KiB (${mb(CHUNKS * CHUNK)} MB), random`);
  say("variants", `REST at ${RATES.join(", ")} a minute; GraphQL in ${BATCH / 1048576} MB commits; ${ROUNDS} rounds`);

  const device = new MemoryDevice({ diskSize: DISK });
  const machine = new Machine({ host, device, branch, governor: host.governor });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "blank", baseIsBlank: true });
  machine.markHydrated();
  const established = await machine.sync({ message: "syncspeed: establish" });
  made = true;
  say("established", `${established.requests} requests, ${established.seconds.toFixed(1)} s`);
  console.log();

  for (let round = 1; round <= ROUNDS; round++) {
    // Alternate the order each round, so a slow minute does not land on one variant.
    const variants = [...RATES.map((rate) => ({ rate })), ...(GRAPHQL ? [{ graphql: true }] : [])];
    if (round % 2 === 0) variants.reverse();
    for (const v of variants) {
      await sleep(COOL);
      let row;
      try {
        row = v.graphql ? await graphqlTrial(round) : await restTrial(machine, device, v.rate);
      } catch (err) {
        row = { variant: v.graphql ? "GraphQL" : `REST, ${v.rate}/min`, failed: err.message, status: err.status };
      }
      row.round = round;
      rows.push(row);
      console.log(`  round ${round}  ${row.variant.padEnd(26)} ` + (row.failed
        ? `FAILED ${row.status || ""} ${row.failed}`
        : `${row.seconds.toFixed(1).padStart(6)} s  ${String(row.requests).padStart(4)} requests  ` +
          `${mb(row.bytes)} MB  refused ${row.refused}, waited ${row.waitedS.toFixed(1)} s, halvings ${row.halvings}` +
          (row.perCommit ? `  (${row.perCommit})` : "")));
    }
  }
} catch (err) {
  console.error(`\n  stopped: ${err.message}`);
  process.exitCode = 1;
} finally {
  if (made) {
    try { await host.deleteBranch(branch); say("\ndeleted", branch); }
    catch (err) { console.error(`  could not delete ${branch}: ${err.message}`); }
  }
  console.log("\n" + JSON.stringify(rows));
}
