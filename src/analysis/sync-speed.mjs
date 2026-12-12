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
//   graphql   the same sync as the adapter's chain of GraphQL
//             createCommitOnBranch commits of BATCH_MB each (default 4,
//             PART_BYTES): one request for many chunks instead of one a
//             chunk. The machine's whole sync is timed, as REST's is.
//
// The rounds alternate the variants (ROUNDS, default 2), with a pause
// between trials (COOL_S, default 75) so one trial's writes are out of the
// minute the next is counted in.
//
// Measured on rrd-sandbox, 2026-12-10, and kept at 150 for it: 160 chunks
// took 65-66 s at 150, 37-38 s at 300 and 37-62 s at 450, none refused, and
// 48 s as GraphQL commits of the upload alone (a second round's failed,
// 499); 480 chunks took 202 s at 150 and 514 s at 300, where GitHub refused
// seven writes. The figures are in the governor's header. The chain the
// adapter now makes of a large sync was measured with RATES=150 against
// REST at 150; the figures are in src/host/github.js (PARTS_FROM_BYTES).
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
// GraphQL requests the trials made: commitOnBranch, counted where it is
// called, and each one that failed, by what it answered (a part asked again
// after a lost answer is one of these).
let graphqlCount = 0;
const graphqlFailures = [];
{
  const commitOnBranch = host.commitOnBranch.bind(host);
  host.commitOnBranch = async (...args) => {
    graphqlCount++;
    try { return await commitOnBranch(...args); }
    catch (err) {
      graphqlFailures.push(err.lostRace ? "stale" : err.network ? "no answer" : String(err.status || (err.types || []).join("+") || err.name));
      throw err;
    }
  };
}

/** A trial of the machine lane's own sync, at a governor rate, as blobs. */
async function restTrial(machine, device, rate) {
  const g = governor(rate);
  host.governor = g;
  machine.governor = g;
  host.partsFromBytes = Infinity;
  for (let i = 0; i < CHUNKS; i++) device.write(i * CHUNK, randomChunk());
  const result = await machine.sync({ message: `syncspeed: rest at ${rate}/min` });
  return { variant: `REST, ${rate}/min`, seconds: result.seconds, requests: result.requests,
    bytes: result.bytesUploaded, refused: g.stats.refused, waitedS: g.stats.waitedMs / 1000,
    halvings: g.stats.halvings };
}

/**
 * The machine lane's own sync as GitHubHost's chain of GraphQL commits
 * (_commitInParts()), BATCH bytes a commit, at the governor's 150 a minute:
 * the whole sync, its reads, the manifest and the removals included.
 */
async function chainTrial(machine, device, round) {
  const g = governor(150);
  host.governor = g;
  machine.governor = g;
  host.partsFromBytes = undefined;
  host.partBytes = BATCH;
  delete host.graphqlCommits;
  for (let i = 0; i < CHUNKS; i++) device.write(i * CHUNK, randomChunk());
  const graphqlBefore = graphqlCount;
  const failuresBefore = graphqlFailures.length;
  const result = await machine.sync({ message: `syncspeed: chain ${round}` });
  return { variant: `GraphQL chain, ${BATCH / 1048576} MB a commit`, seconds: result.seconds, requests: result.requests,
    bytes: result.bytesUploaded, refused: g.stats.refused, waitedS: g.stats.waitedMs / 1000,
    halvings: g.stats.halvings, perCommit: `${graphqlCount - graphqlBefore} GraphQL requests` +
      (graphqlFailures.length > failuresBefore ? `, failed: ${graphqlFailures.slice(failuresBefore).join(", ")}` : "") +
      (host.graphqlCommits === false ? ", then REST: GraphQL refused" : "") };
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
        row = v.graphql ? await chainTrial(machine, device, round) : await restTrial(machine, device, v.rate);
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
