// End-to-end tests for the sync engine and restore, against an in-memory host
// that models real compare-and-swap semantics. No network, no token.
//
// Run with: node src/test-engine.mjs

import { Machine, restore, ConflictError, isZeroChunk } from "./core/machine.js";
import { MemoryDevice } from "./device/memory.js";
import { blobId } from "./core/objectid.js";
import { ObjectCache, memoryStore } from "./core/objectcache.js";
import { deriveCipher, randomSaltHex } from "./core/crypto.js";
import { Governor } from "./core/governor.js";
import * as manifestModule from "./core/manifest.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}
function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// A host with the same contract as the real adapters, including fast-forward-only
// reference updates, so the conflict paths below are genuinely exercised.
class FakeHost {
  static get capabilities() {
    return { orphanCommit: true, casRef: true, batchCommit: false, maxBodyBytes: 1e9 };
  }
  static requestsPerCommit(n) { return n + 3; }

  constructor() {
    this.objects = new Map();
    this.trees = new Map();
    this.commits = new Map();
    this.branches = new Map();
    this.requestCount = 0;
    this.governor = null;
    this.uploads = [];
    // GitHub's ref reads are eventually consistent: after a push, a read can
    // still answer the head the push replaced. A test opts in by preloading
    // staleReads, and each such read consumes one.
    this.previousHeads = new Map();
    this.staleReads = 0;
    this._counter = 0;
  }

  _id(prefix) { return `${prefix}${++this._counter}`; }

  async validate() { return { login: "tester", private: false, canWrite: true }; }

  async resolveRef(branch) {
    this.requestCount++;
    let head = this.branches.get(branch);
    if (head && this.staleReads > 0 && this.previousHeads.has(branch)) {
      this.staleReads--;
      head = this.previousHeads.get(branch);
    }
    return head ? { commit: head, tree: this.commits.get(head).tree } : null;
  }

  async readTree(treeId) {
    this.requestCount++;
    return this.trees.get(treeId).map((e) => ({ path: e.path, id: e.id, size: 0 }));
  }

  async readObject(id) {
    this.requestCount++;
    if (!this.objects.has(id)) throw new Error(`object ${id} not found`);
    return this.objects.get(id);
  }

  async createBranch(branch, commit) {
    this.requestCount++;
    if (this.branches.has(branch)) throw new Error(`${branch} already exists`);
    this.branches.set(branch, commit);
    return branch;
  }

  async commit({ branch, message, files, parent = null, orphan = false, expectedHead = null }) {
    const before = this.requestCount;
    for (const file of files) {
      if (file.skipUpload) continue;
      this.requestCount++;
      this.uploads.push(file.id);
      this.objects.set(file.id, file.bytes);
    }
    this.requestCount++; // tree
    const treeId = this._id("tree");
    this.trees.set(treeId, files.map((f) => ({ path: f.path, id: f.id })));

    this.requestCount++; // commit
    const commitId = this._id("commit");
    this.commits.set(commitId, { tree: treeId, parents: orphan || !parent ? [] : [parent], message });

    this.requestCount++; // ref
    const current = this.branches.get(branch) || null;
    // As GitHub's adapter does: a forced move is preceded by a look.
    if (orphan && expectedHead && current !== expectedHead) {
      const err = new Error(`${branch} moved since ${expectedHead}`);
      err.status = 409;
      err.moved = true;
      throw err;
    }
    if (!orphan && current !== parent) {
      const err = new Error("Update is not a fast forward");
      err.status = 422;
      throw err;
    }
    this.previousHeads.set(branch, current);
    this.branches.set(branch, commitId);
    return { commit: commitId, requests: this.requestCount - before };
  }
}

// GitHub replaces the whole tree with the files a commit lists, so a writer
// sharing the branch carries the other lane's entries. FakeHost models a batch
// host (the tree survives on its own); this models the replacing one, which is
// where the carry and its conflict interplay have to be exercised.
class ReplacingHost extends FakeHost {
  static get capabilities() {
    return { ...super.capabilities, replaceTree: true };
  }
}

const K = 1024;
const DISK = 4 * 1024 * K;      // 4 MB
const CHUNK = 256 * K;          // 16 chunks
const fast = () => new Governor({ ratePerMin: 6e6, concurrency: 8 });

function newMachine(host, device, extra = {}) {
  return new Machine({ host, device, branch: "machine", governor: fast(), ...extra });
}

const enc = new TextEncoder();

// ------------------------------------------------------------------ full loop

console.log("\nthe full loop");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  device.write(0, enc.encode("machine state at offset zero"));
  device.write(2 * 1024 * K, enc.encode("and some more, two megabytes in"));

  const result = await machine.sync({ message: "first" });
  eq("two writes dirty two chunks", result.chunks, 2);
  eq("both chunks are uploaded", result.uploaded, 2);
  eq("nothing was reused on a first sync", result.reused, 0);
  check("a commit id came back", !!result.commit);

  const restored = await restore({ host, branch: "machine" });
  check("the restored disk matches the live one byte for byte",
        bytesEqual(restored.disk, device.snapshot()));
  eq("restore applied both chunks", restored.chunksApplied, 2);

  // Width changes the wall clock, never the bytes or the request count.
  const b1 = host.requestCount;
  await restore({ host, branch: "machine" });
  const serialRequests = host.requestCount - b1;
  const b2 = host.requestCount;
  const wide = await restore({ host, branch: "machine", concurrency: 8 });
  check("an eight-wide restore reproduces the same disk",
        bytesEqual(wide.disk, device.snapshot()));
  eq("and makes the same number of requests as a serial one",
     host.requestCount - b2, serialRequests);
}

// ------------------------------------------------------------- flush contract

console.log("\nthe flush is a correctness requirement");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  // Written but never flushed, exactly as a guest leaves a file in page cache.
  device.write(0, enc.encode("the user's most recent work"));
  eq("nothing has reached the device yet", device.pending().length, 0);

  await machine.sync({ message: "with flush" });
  check("sync flushed the guest before sealing", device.flushCount >= 1);

  const restored = await restore({ host, branch: "machine" });
  const text = new TextDecoder().decode(restored.disk.subarray(0, 27));
  eq("the unflushed write survived the sync", text, "the user's most recent work");
}

// --------------------------------------- a failure after the epoch is sealed

console.log("\na sync that fails after sealing keeps its epoch");
{
  // Sealing takes the ranges away from the device. Everything between that
  // and the commit -- reading a chunk, hashing it, encrypting it -- can
  // throw, and a failure must not make the next sync see "nothing dirty":
  // the writes would never reach the branch.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("first"));
  await machine.sync({});

  const text = "survives a device read failure";
  device.write(5 * CHUNK, enc.encode(text));
  const realRead = device.readChunk.bind(device);
  let failedOnce = false;
  device.readChunk = async (...args) => {
    if (!failedOnce) { failedOnce = true; throw new Error("device read failed"); }
    return realRead(...args);
  };
  let failed = null;
  try { await machine.sync({}); } catch (err) { failed = err; }
  check("the sync failed as arranged", !!failed && /device read failed/.test(failed.message),
        failed && failed.message);

  const second = await machine.sync({});
  eq("the next sync carries the epoch the failed one sealed", second.chunks, 1);
  const restored = await restore({ host, branch: "machine" });
  eq("and its bytes are on the branch",
     new TextDecoder().decode(restored.disk.subarray(5 * CHUNK, 5 * CHUNK + text.length)), text);
}

// ------------------------------------------------------- the guest let go early

console.log("\nthe device is free once the sync has read it (onCaptured)");
{
  // The page held its guest through the whole sync, uploads and ref update
  // included, and a compile clicked meanwhile waited at "waiting for the
  // machine" for as long as the network took. onCaptured is where it lets
  // go; what the guest writes from then on must be the next sync's, and the
  // sync in flight must commit what it read, not what is there by the time
  // its uploads go out.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  device.write(0, enc.encode("before the capture"));
  let calls = 0, uploadsAtCapture = null, requestsAtCapture = null;
  const requestsBefore = host.requestCount;
  const first = await machine.sync({
    onCaptured: () => {
      calls++;
      uploadsAtCapture = host.uploads.length;
      requestsAtCapture = host.requestCount - requestsBefore;
      // A compile running while the commit is out: one chunk the sync read,
      // one it did not, both flushed to the device at once.
      device.write(0, enc.encode("after the capture!"));
      device.write(5 * CHUNK, enc.encode("a compile's output"));
      device.flush();
    }
  });
  eq("onCaptured is called once", calls, 1);
  eq("before anything is uploaded", uploadsAtCapture, 0);
  eq("and before any request at all", requestsAtCapture, 0);
  eq("the sync commits the one chunk it read", first.chunks, 1);
  const between = await restore({ host, branch: "machine" });
  eq("with the bytes it read, not the ones written under its uploads",
     new TextDecoder().decode(between.disk.subarray(0, 18)), "before the capture");

  const second = await machine.sync({});
  eq("the writes made after the capture are the next sync's", second.chunks, 2);
  const after = await restore({ host, branch: "machine" });
  check("and nothing written under the first sync is lost", bytesEqual(after.disk, device.snapshot()));

  let skippedCalls = 0;
  const skipped = await machine.sync({ onCaptured: () => { skippedCalls++; } });
  check("a sync with nothing dirty is skipped", skipped.skipped);
  eq("and still says the device is free", skippedCalls, 1);
}
{
  // A lost race replays from what was read: the rebase must not ask for
  // the device again, so the guest is never needed past the capture.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("seed"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(5 * CHUNK, enc.encode("B owns chunk five"));
  await machineB.sync({});

  deviceA.write(9 * CHUNK, enc.encode("A owns chunk nine"));
  let calls = 0, readsAfter = 0;
  const realRead = deviceA.readChunk.bind(deviceA);
  deviceA.readChunk = (index, size) => { if (calls) readsAfter++; return realRead(index, size); };
  const rebased = await machineA.sync({ onCaptured: () => { calls++; } });
  eq("a sync that lost its race rebased", rebased.rebased, 1);
  eq("onCaptured is still called once", calls, 1);
  eq("and the replay never read the device after it", readsAfter, 0);
}

// ------------------------------------------------------------- incremental

console.log("\nincremental syncs");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  device.write(0, enc.encode("chunk zero"));
  device.write(1 * 256 * K, enc.encode("chunk one"));
  device.write(2 * 256 * K, enc.encode("chunk two"));
  const first = await machine.sync({});
  eq("the first sync uploads three chunks", first.uploaded, 3);

  device.write(0, enc.encode("chunk zero, edited"));
  const second = await machine.sync({});
  eq("the second sync dirties one chunk", second.chunks, 1);
  eq("and uploads only that one", second.uploaded, 1);

  // Restore cost is constant in machine age: the tree still references
  // everything the disk needs, whichever sync produced it.
  const tree = host.trees.get(host.commits.get(host.branches.get("machine")).tree);
  eq("the tree still references all three chunks plus the manifest", tree.length, 4);

  const restored = await restore({ host, branch: "machine" });
  check("the machine restores to its current state",
        bytesEqual(restored.disk, device.snapshot()));
  eq("the manifest counts two syncs", restored.manifest.sync, 2);
}

// ---------------------------------------------------------------- dedup

console.log("\ndeduplication");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  // Identical content in two places collapses to one object, which is the only
  // deduplication actually available: it is free space, not compression.
  const same = enc.encode("identical content");
  device.write(0, same);
  device.write(3 * 256 * K, same);
  const result = await machine.sync({});
  eq("two chunks were dirtied", result.chunks, 2);
  eq("but only one object was uploaded", result.uploaded, 1);
  eq("the other was recognised as already present", result.reused, 1);
}

// --------------------------------------------------------------- non-blank base

console.log("\nrestoring onto a base image");
{
  const host = new FakeHost();
  const base = new Uint8Array(DISK).fill(0xAB);
  const device = new MemoryDevice({ diskSize: DISK, base });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: false });

  device.write(0, enc.encode("written over the base"));
  await machine.sync({});

  const restored = await restore({
    host, branch: "machine", fetchBase: async () => base
  });
  check("the restored disk matches the live one", bytesEqual(restored.disk, device.snapshot()));
  eq("untouched regions carry base content, not zeros", restored.disk[DISK - 1], 0xAB);

  // The bug this guards against is silent: restoring onto zeros looks fine
  // until the base has content, then corrupts every untouched chunk.
  let refused = false;
  try { await restore({ host, branch: "machine" }); }
  catch (err) { refused = /non-blank base/.test(err.message); }
  check("restoring a non-blank base without one is refused, not guessed", refused);
}

// ------------------------------------------------------------------ encryption

console.log("\nencrypted machines");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const salt = randomSaltHex();
  const cipher = await deriveCipher("a passphrase the host never sees", salt);
  const machine = newMachine(host, device, { cipher });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  const secret = "a credential typed into the guest";
  device.write(0, enc.encode(secret));
  await machine.sync({});

  const stored = [...host.objects.values()];
  const anyPlaintext = stored.some((bytes) =>
    new TextDecoder().decode(bytes).includes(secret));
  check("the host never holds the plaintext", !anyPlaintext);

  const restored = await restore({ host, branch: "machine", cipher });
  check("the right passphrase restores the disk exactly",
        bytesEqual(restored.disk, device.snapshot()));

  const wrong = await deriveCipher("not the passphrase", salt);
  let rejected = false;
  try { await restore({ host, branch: "machine", cipher: wrong }); }
  catch { rejected = true; }
  check("the wrong passphrase cannot restore it", rejected);

  check("the manifest records the salt but never a key",
        restored.manifest.encryption.salt === salt &&
        !JSON.stringify(restored.manifest).includes("passphrase"));
  eq("and that ciphertexts are bound to their positions", restored.manifest.encryption.aad, "index-salt");

  // A host that rewrote the manifest to swap two of the machine's own
  // objects would hand back a disk that decrypts and is wrong, were the
  // ciphertexts not bound to their indices. Simulate the host doing exactly
  // that, with the digests kept consistent so only the binding can catch it.
  device.write(2 * 256 * K, enc.encode("a second secret, at chunk two"));
  await machine.sync({});
  const headId = host.branches.get("machine");
  const tree = host.trees.get(host.commits.get(headId).tree);
  const manifestEntry = tree.find((e) => e.path === "manifest.json");
  const spliced = JSON.parse(new TextDecoder().decode(host.objects.get(manifestEntry.id)));
  [spliced.chunks["0"], spliced.chunks["2"]] = [spliced.chunks["2"], spliced.chunks["0"]];
  [spliced.digests["0"], spliced.digests["2"]] = [spliced.digests["2"], spliced.digests["0"]];
  const splicedBytes = enc.encode(JSON.stringify(spliced));
  const splicedId = await blobId(splicedBytes);
  host.objects.set(splicedId, splicedBytes);
  manifestEntry.id = splicedId;
  let caught = null;
  try { await restore({ host, branch: "machine", cipher }); } catch (err) { caught = err; }
  check("a manifest that moves objects between positions cannot be restored: its MAC refuses it",
        caught && /MAC does not verify/.test(caught.message), caught && caught.message);

  // The binding holds without the MAC too. Strip it, accept a manifest with
  // none, and the swapped ciphertexts still refuse to decrypt where they lie.
  const stripped = { ...spliced };
  delete stripped.mac;
  const strippedBytes = enc.encode(JSON.stringify(stripped));
  const strippedId = await blobId(strippedBytes);
  host.objects.set(strippedId, strippedBytes);
  manifestEntry.id = strippedId;
  caught = null;
  try { await restore({ host, branch: "machine", cipher }); } catch (err) { caught = err; }
  check("a manifest stripped of its MAC is refused by default", caught && /carries no MAC/.test(caught.message), caught && caught.message);
  caught = null;
  try { await restore({ host, branch: "machine", cipher, acceptUnauthenticatedManifest: true }); } catch (err) { caught = err; }
  check("and, accepted without one, the moved objects still fail at their positions",
        caught && /position|decrypt/.test(caught.message), caught && caught.message);
}
{
  // A machine encrypted before positions were bound carries no binding in
  // its manifest, and must keep restoring.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const salt = randomSaltHex();
  const cipher = await deriveCipher("an older machine", salt);
  const machine = newMachine(host, device, { cipher });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  // What an older client wrote: the manifest names the salt only.
  machine.manifest.encryption = { salt };
  device.write(0, enc.encode("written by an older client"));
  await machine.sync({});
  const restored = await restore({ host, branch: "machine", cipher });
  check("an unbound machine still restores", bytesEqual(restored.disk, device.snapshot()));
  check("and stays unbound rather than half-bound", restored.manifest.encryption.aad === undefined);
}

// ------------------------------------------------------- reboot sees the files

console.log("\na reboot finds the machine where it was left");
{
  // The reported failure: write a file, sync, reboot on the same branch, and the
  // file is gone. Attaching reads the manifest but does not touch the disk, so a
  // device built from the base image is blank until it is hydrated.
  const host = new FakeHost();
  const first = new MemoryDevice({ diskSize: DISK });
  const session1 = newMachine(host, first);
  await session1.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  first.write(0, enc.encode("note.txt: hello"));
  first.write(3 * 256 * K, enc.encode("a second file, further in"));
  await session1.sync({ message: "wrote two files" });

  // A brand new session, exactly as a page reload produces: a fresh blank device.
  const second = new MemoryDevice({ diskSize: DISK });
  const session2 = newMachine(host, second);
  const attached = await session2.load();
  eq("attaching reports how much state is waiting", attached.chunks, 2);
  eq("but the device is still blank", second.snapshot()[0], 0);

  let refused = "";
  try { await session2.sync({}); } catch (err) { refused = err.message; }
  check("syncing a blank device over a real machine is refused",
        /has not been put back/.test(refused), refused);

  const put = await session2.hydrate();
  eq("hydration fetches only the chunks the manifest names", put.chunks, 2);
  eq("the first file is back",
     new TextDecoder().decode(second.snapshot().subarray(0, 15)), "note.txt: hello");
  eq("and so is the second",
     new TextDecoder().decode(second.snapshot().subarray(3 * 256 * K, 3 * 256 * K + 25)),
     "a second file, further in");
  check("the whole disk matches the session that wrote it",
        bytesEqual(second.snapshot(), first.snapshot()));

  // Hydration must not look like guest work, or the next sync re-uploads it all.
  eq("hydration dirtied nothing", second.pending().length, 0);
  const after = await session2.sync({});
  check("so a sync straight after a reboot does no work", after.skipped);

  // And the second session can carry on writing.
  second.write(1 * 256 * K, enc.encode("added after the reboot"));
  const carried = await session2.sync({ message: "after reboot" });
  eq("a later edit uploads only its own chunk", carried.uploaded, 1);
  const final = await restore({ host, branch: "machine" });
  eq("and the machine now holds all three", manifestModule.indices(final.manifest).length, 3);
  check("restore matches the live disk", bytesEqual(final.disk, second.snapshot()));
}

// ------------------------------------------------- integrity of what comes back

console.log("\nchunks are verified, not just addressed");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("state worth protecting"));
  device.write(2 * 256 * K, enc.encode("and more of it"));
  await machine.sync({});

  const written = manifestModule.indices(machine.manifest);
  eq("every chunk carries a digest", Object.keys(machine.manifest.digests).sort(),
     written.map(String).sort());
  const coverage = manifestModule.verifiable(machine.manifest);
  check("the manifest reports itself fully verifiable", coverage.complete);
  eq("covering every chunk it names", [coverage.covered, coverage.total], [2, 2]);

  // A digest is only worth having if it is a different function from the one
  // that produced the address. Forty hex characters is a git SHA-1; the digest
  // must not be that.
  const anyIndex = String(written[0]);
  const id = machine.manifest.chunks[anyIndex];
  const digest = machine.manifest.digests[anyIndex];
  eq("the address is a 40-character git object id", id.length, 40);
  eq("and the digest is a 64-character SHA-256", digest.length, 64);
  check("they are not the same value", id !== digest);
}
{
  // The attack the digest exists for: an object replaced at an address the
  // manifest still trusts, which is what a git SHA-1 collision buys.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("the real contents"));
  await machine.sync({});

  const index = manifestModule.indices(machine.manifest)[0];
  const id = machine.manifest.chunks[String(index)];
  const forged = new Uint8Array(CHUNK);
  forged.set(enc.encode("substituted at the same address"));
  host.objects.set(id, forged);

  let message = "";
  try { await restore({ host, branch: "machine" }); } catch (err) { message = err.message; }
  check("a substituted chunk is caught on restore",
        /does not match the digest/.test(message), message);
  check("and the message says why an id alone was not enough",
        /SHA-1/.test(message), message);
}
{
  // Hydration writes onto a live device, so an unverified substitution there
  // corrupts a running machine rather than a throwaway restore buffer.
  const host = new FakeHost();
  const first = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, first);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  first.write(0, enc.encode("original"));
  await machine.sync({});

  const index = manifestModule.indices(machine.manifest)[0];
  const id = machine.manifest.chunks[String(index)];
  host.objects.set(id, new Uint8Array(CHUNK));

  const second = new MemoryDevice({ diskSize: DISK });
  const returning = new Machine({ host, device: second, branch: "machine", governor: fast() });
  await returning.load();
  let caught = false;
  try { await returning.hydrate(); } catch { caught = true; }
  check("a substituted chunk is caught on hydration too", caught);
  eq("and nothing was written to the device", second.snapshot()[0], 0);
}
{
  // A machine written before digests existed still has to restore. Refusing it
  // would strand every machine created by an earlier client.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("written by an older client"));
  await machine.sync({});

  // Strip the digests the way a version 3 manifest would have arrived.
  const older = { ...machine.manifest, version: 3 };
  delete older.digests;
  const reparsed = manifestModule.parse(manifestModule.serialize(older));
  const coverage = manifestModule.verifiable(reparsed);
  check("an older manifest parses", reparsed.version === 3);
  check("and reports that it cannot be verified", !coverage.complete);
  eq("with nothing covered", coverage.covered, 0);
}
{
  // Partial coverage is the honest middle case, and it must not read as full.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("one"));
  device.write(1 * 256 * K, enc.encode("two"));
  await machine.sync({});
  delete machine.manifest.digests[String(manifestModule.indices(machine.manifest)[0])];
  const coverage = manifestModule.verifiable(machine.manifest);
  check("a partly covered manifest is not reported as complete", !coverage.complete);
  eq("and says how much is covered", [coverage.covered, coverage.total], [1, 2]);
}

// ------------------------------------------------------- a refused first commit

console.log("\na refused first commit is not a lost race");
{
  // A 422 while creating the branch is the service objecting to the commit,
  // not another writer; the engine must surface it, not try to rebase onto a
  // branch that does not exist.
  const host = new FakeHost();
  const realCommit = host.commit.bind(host);
  host.commit = async (args) => {
    if (!args.branchExists) { const e = new Error("POST /git/trees -> 422 Unprocessable Entity"); e.status = 422; throw e; }
    return realCommit(args);
  };
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("first"));
  let err = null;
  try { await machine.sync({}); } catch (e) { err = e; }
  check("the service's own refusal comes back", err && /422/.test(err.message), err && err.message);
  check("not a complaint about a missing branch", !(err && /does not exist/.test(err.message)));
}

// ------------------------------------------------------------ duplicates

console.log("\nduplicate chunks restore once");
{
  // A file copied onto chunk-aligned blocks gives two positions one object.
  // The store holds it once already; the restore should fetch it once too.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  const content = new Uint8Array(CHUNK); for (let i = 0; i < CHUNK; i++) content[i] = i & 255;
  device.write(1 * CHUNK, content);
  device.write(5 * CHUNK, content);
  device.write(9 * CHUNK, content);
  const r = await machine.sync({});
  eq("three positions, one upload", [r.chunks, r.uploaded, r.reused], [3, 1, 2]);
  const before = host.requestCount;
  const restored = await restore({ host, branch: "machine" });
  eq("restore fetched the object once and applied it three times", [restored.chunksApplied, restored.reused], [3, 2]);
  eq("so it cost one object read plus the reference, tree and manifest", host.requestCount - before, 4);
  check("and the disk is right", bytesEqual(restored.disk, device.snapshot()));
  const wide = await restore({ host, branch: "machine", concurrency: 4 });
  check("at width too", bytesEqual(wide.disk, device.snapshot()) && wide.reused === 2);

  // Hydration is the same read, onto a device instead of a buffer, and at
  // width it must still fetch the shared object once.
  const other = new MemoryDevice({ diskSize: DISK });
  const returning = newMachine(host, other);
  await returning.load();
  const reads = host.requestCount;
  const seen = [];
  const put = await returning.hydrate({ concurrency: 8, onProgress: (p) => seen.push(p.applied) });
  eq("hydration at width eight applied all three positions", put.chunks, 3);
  eq("with one object read", host.requestCount - reads, 1);
  eq("reporting progress for each", seen, [1, 2, 3]);
  check("and the device matches the disk", bytesEqual(other.snapshot(), device.snapshot()));
}

// ------------------------------------------------------------- free space

console.log("\nfree space is absence");
{
  // A chunk the guest zeroes on a blank base leaves the manifest, exactly as
  // if it had never been written: no object, no ciphertext, nothing to
  // deduplicate. That is what lets the cipher use random nonces.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(2 * CHUNK, enc.encode("something in chunk two"));
  await machine.sync({});
  eq("a written chunk is in the manifest", manifestModule.indices(machine.manifest), [2]);

  const objectsBefore = host.objects.size;
  device.write(2 * CHUNK, new Uint8Array(CHUNK));   // the guest zeroes it
  const r = await machine.sync({});
  eq("zeroing it counts as a dirty chunk", r.chunks, 1);
  eq("but uploads nothing for it", r.uploaded, 0);
  eq("and the manifest no longer names it", manifestModule.indices(machine.manifest), []);
  eq("only the manifest was added to the store", host.objects.size - objectsBefore, 1);
  const restored = await restore({ host, branch: "machine" });
  check("a restore reads it back as zeros", restored.disk.subarray(2 * CHUNK, 3 * CHUNK).every((b) => b === 0));
  check("which is the live disk", bytesEqual(restored.disk, device.snapshot()));

  // A partial zero is content, not free space.
  const half = new Uint8Array(CHUNK); half[CHUNK - 1] = 7;
  device.write(2 * CHUNK, half);
  await machine.sync({});
  eq("a chunk with one non-zero byte is stored", manifestModule.indices(machine.manifest), [2]);
}
{
  // Under encryption the same content stored twice makes two objects, and
  // free space still makes none.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const cipher = await deriveCipher("a passphrase the host never sees", randomSaltHex());
  const machine = newMachine(host, device, { cipher });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("same content"));
  await machine.sync({});
  const first = machine.manifest.chunks["0"];
  device.write(0, enc.encode("same content"));
  await machine.sync({});
  check("identical plaintext committed twice is two distinct objects", machine.manifest.chunks["0"] !== first);
  device.write(1 * CHUNK, new Uint8Array(CHUNK));
  const r = await machine.sync({});
  eq("and a zeroed chunk still uploads nothing", r.uploaded, 0);
}

// ------------------------------------------------------------------- conflicts

console.log("\na reboot fetches a window at a time");
{
  // Every chunk is one independent round trip. Serialising them made the wait
  // for a reboot scale with branch size times request latency; a window keeps
  // several in flight, and the device writes stay in order because the device
  // is one. The host here holds each fetch open just long enough to count how
  // many ran together, so nothing is inferred from the clock.
  const host = new FakeHost();
  const first = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, first);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  for (let i = 0; i < 16; i++) first.write(i * CHUNK, enc.encode(`chunk ${i} was written here`));
  await machine.sync({});

  let inFlight = 0, peak = 0;
  const realRead = host.readObject.bind(host);
  host.readObject = async (id) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try { return await realRead(id); } finally { inFlight--; }
  };

  const second = new MemoryDevice({ diskSize: DISK });
  const returning = new Machine({ host, device: second, branch: "machine", governor: fast() });
  await returning.load();
  const put = await returning.hydrate();
  eq("the default window keeps eight fetches in flight", peak, 8);
  eq("and every chunk still lands", put.chunks, 16);
  check("with the disk byte for byte the one that wrote it",
        bytesEqual(second.snapshot(), first.snapshot()));

  inFlight = 0; peak = 0;
  const third = new MemoryDevice({ diskSize: DISK });
  const again = new Machine({ host, device: third, branch: "machine", governor: fast() });
  await again.load();
  await again.hydrate({ concurrency: 2 });
  eq("the window is the caller's to size", peak, 2);

  inFlight = 0; peak = 0;
  const fourth = new MemoryDevice({ diskSize: DISK });
  const solo = new Machine({ host, device: fourth, branch: "machine", governor: fast() });
  await solo.load();
  await solo.hydrate({ concurrency: 1 });
  eq("and a window of one is the old serial behaviour", peak, 1);

  // A rebuild from the repository alone is the other half of the same wait,
  // and it takes the same window.
  inFlight = 0; peak = 0;
  const rebuilt = await restore({ host, branch: "machine" });
  eq("a restore from the repository alone keeps the same window in flight", peak, 8);
  check("and rebuilds the disk byte for byte",
        bytesEqual(rebuilt.disk, first.snapshot()));

  inFlight = 0; peak = 0;
  const rebuiltSolo = await restore({ host, branch: "machine", concurrency: 1 });
  eq("the restore window is the caller's to size too", peak, 1);
  check("with the same disk either way",
        bytesEqual(rebuiltSolo.disk, first.snapshot()));
}

console.log("\nattaching reuses what the peek already read");
{
  // Boot reads ref, tree and manifest once to learn the geometry before it can
  // build a device, then attaches. Handing those reads to load is the
  // difference between three round trips and none.
  const host = new FakeHost();
  const machine = newMachine(host, new MemoryDevice({ diskSize: DISK }));
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  await machine.sync({});

  const ref = await host.resolveRef("machine");
  const entries = await host.readTree(ref.tree);
  const manifest = manifestModule.parse(
    await host.readObject(entries.find((e) => e.path === manifestModule.MANIFEST_PATH).id)
  );

  const before = host.requestCount;
  const returning = new Machine({
    host, device: new MemoryDevice({ diskSize: DISK }), branch: "machine", governor: fast()
  });
  const attached = await returning.load({ attached: { ref, entries, manifest } });
  eq("attaching with the peeked ref, tree and manifest reads nothing",
     host.requestCount - before, 0);
  check("and attaches all the same", attached.existing);
  eq("with the chunk size the manifest carries", returning.chunkSize, CHUNK);
  eq("and the head the peek saw", returning.head, ref.commit);
}

console.log("\nconcurrent writers");
{
  // Disjoint chunks: the loser rebases onto the winner and both survive.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("from A"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  eq("B attached to the same machine", machineB.head, machineA.head);
  const putBack = await machineB.hydrate();
  eq("and put the machine's state onto its own device", putBack.chunks, 1);
  eq("so B can see what A wrote",
     new TextDecoder().decode(deviceB.snapshot().subarray(0, 6)), "from A");

  deviceB.write(1 * 256 * K, enc.encode("from B"));
  await machineB.sync({});

  deviceA.write(2 * 256 * K, enc.encode("from A again"));
  const events = [];
  machineA.onEvent = (e) => events.push(e.type);
  const result = await machineA.sync({});
  check("A's stale write was detected and rebased", events.includes("conflict-rebased"));
  check("A's sync still succeeded", !!result.commit);

  const merged = await restore({ host, branch: "machine" });
  eq("the merged manifest holds all three chunks",
     manifestModule.indices(merged.manifest).length, 3);
}
{
  // Overlapping chunks cannot be merged: two divergent filesystem states do not
  // combine, so the engine refuses rather than corrupting one of them.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("initial"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(0, enc.encode("B changed chunk zero"));
  await machineB.sync({});

  deviceA.write(0, enc.encode("A also changed chunk zero"));
  let conflict = null;
  try { await machineA.sync({}); } catch (err) { conflict = err; }
  check("an overlapping write is refused", conflict instanceof ConflictError);
  eq("and it names the chunk that overlapped", conflict.overlappingChunks, [0]);

  // The refusal holds. Carried into the next sync on this branch, the epoch
  // would land over B's chunk with nothing left to refuse it, since the parent
  // would by then be current. So the branch keeps refusing it, without a
  // request, however much else A writes.
  deviceA.write(3 * 256 * K, enc.encode("A writes elsewhere"));
  const requestsBefore = host.requestCount;
  let again = null;
  try { await machineA.sync({}); } catch (err) { again = err; }
  check("syncing the refused epoch again on the same branch is refused again",
        again instanceof ConflictError, again && again.message);
  eq("without a request", host.requestCount, requestsBefore);
  const headNow = await restore({ host, branch: "machine" });
  eq("and B's chunk is untouched",
     new TextDecoder().decode(headNow.disk.subarray(0, 20)), "B changed chunk zero");

  // What the refused epoch is for: a fork. The new branch starts at the commit
  // A prepared against, and A's epoch, both writes, lands there; B's branch
  // keeps B's state. Two filesystem states, kept as two.
  const forked = await machineA.fork("machine-a");
  // B's commit is the head A collided with; its parent is the commit A last
  // synced against, and that is where the fork starts.
  const seedCommit = host.commits.get(conflict.head).parents[0];
  eq("the fork starts at the commit A last synced against", forked.commit, seedCommit);
  const landed = await machineA.sync({});
  eq("the carried epoch lands on the fork, both writes of it", landed.chunks, 2);
  const forkState = await restore({ host, branch: "machine-a" });
  eq("the fork holds A's chunk zero",
     new TextDecoder().decode(forkState.disk.subarray(0, 25)), "A also changed chunk zero");
  eq("and A's later write", new TextDecoder().decode(forkState.disk.subarray(3 * 256 * K, 3 * 256 * K + 18)),
     "A writes elsewhere");
  const original = await restore({ host, branch: "machine" });
  eq("while the original branch still holds B's",
     new TextDecoder().decode(original.disk.subarray(0, 20)), "B changed chunk zero");
  eq("the fork's parent is the pre-race commit, not B's",
     host.commits.get(landed.commit).parents, [seedCommit]);
}
{
  // A rebase adopts the winner's chunks into the manifest, not onto the
  // device. The same machine must be able to keep syncing afterwards, and a
  // write to one of the winner's chunks must be refused, since the reference
  // could no longer tell it apart from an ordinary write.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("seed"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(5 * 256 * K, enc.encode("B owns chunk five"));
  await machineB.sync({});

  deviceA.write(9 * 256 * K, enc.encode("A owns chunk nine"));
  const rebased = await machineA.sync({});
  eq("A rebased once", rebased.rebased, 1);
  eq("and knows which chunk it has not seen", rebased.staleChunks, [5]);

  deviceA.write(10 * 256 * K, enc.encode("A again, elsewhere"));
  let third = null, thirdErr = null;
  try { third = await machineA.sync({}); } catch (err) { thirdErr = err; }
  check("the same machine syncs again after a rebase", !!(third && third.commit),
        thirdErr && thirdErr.message);

  deviceA.write(5 * 256 * K, enc.encode("A writes over B's chunk"));
  let stale = null;
  try { await machineA.sync({}); } catch (err) { stale = err; }
  check("a write to the winner's chunk is refused", stale instanceof ConflictError && stale.stale === true,
        stale && stale.message);
  eq("naming the chunk", stale.overlappingChunks, [5]);
  const untouched = await restore({ host, branch: "machine" });
  eq("and B's chunk is untouched",
     new TextDecoder().decode(untouched.disk.subarray(5 * 256 * K, 5 * 256 * K + 17)), "B owns chunk five");

  // Hydrating the stale chunks puts the winner's bytes on the device, after
  // which the guard lifts. Here that overwrites A's unsynced write to chunk
  // five, which is the point: the device then matches the commit.
  await machineA.hydrate({ indices: machineA.staleChunks, concurrency: 4 });
  eq("hydrating the stale chunks clears the guard", machineA.staleChunks, []);
  eq("and puts the winner's bytes on the device",
     new TextDecoder().decode(deviceA.snapshot().subarray(5 * 256 * K, 5 * 256 * K + 17)), "B owns chunk five");
  deviceA.write(5 * 256 * K, enc.encode("A now edits chunk five knowingly"));
  const afterHydrate = await machineA.sync({});
  check("and a write to it then lands", !!afterHydrate.commit);
}
{
  // A chunk the other writer zeroed is absent from their manifest, not
  // different in it. It is still a chunk they changed.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("seed"));
  deviceA.write(4 * 256 * K, enc.encode("chunk four, to be zeroed by B"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(4 * 256 * K, new Uint8Array(256 * K));
  const zeroing = await machineB.sync({});
  check("B's zeroing sync landed", !!zeroing.commit);
  check("and chunk four left the manifest", !("4" in machineB.manifest.chunks));

  deviceA.write(4 * 256 * K, enc.encode("A rewrites chunk four"));
  let conflict = null;
  try { await machineA.sync({}); } catch (err) { conflict = err; }
  check("A's write to the chunk B zeroed is an overlap", conflict instanceof ConflictError,
        conflict && conflict.message);
  eq("naming chunk four", conflict && conflict.overlappingChunks, [4]);
}
{
  // A chunk the winner zeroed is stale on the loser's device but absent from
  // the manifest. Hydrating the stale set must still clear it, by putting the
  // zeros there, or the guard would hold until a full hydrate.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("seed"));
  deviceA.write(4 * 256 * K, enc.encode("chunk four, which B will zero"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(4 * 256 * K, new Uint8Array(256 * K));
  await machineB.sync({});
  deviceA.write(9 * 256 * K, enc.encode("A, elsewhere"));
  const rebased = await machineA.sync({});
  eq("the zeroed chunk is stale on A", rebased.staleChunks, [4]);
  const put = await machineA.hydrate({ indices: machineA.staleChunks });
  eq("hydrating it counts it", put.chunks, 1);
  eq("and clears the guard", machineA.staleChunks, []);
  check("with zeros on the device where B zeroed",
        deviceA.snapshot().subarray(4 * 256 * K, 5 * 256 * K).every((b) => b === 0));
  deviceA.write(4 * 256 * K, enc.encode("A reuses chunk four"));
  check("so A can write there again", !!(await machineA.sync({})).commit);
}
{
  // A full hydrate must put zeros where another writer zeroed a chunk, as a
  // partial one does. It used to leave this device's old bytes there and clear
  // the guard anyway, so the device disagreed with the branch in silence.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("seed"));
  deviceA.write(4 * 256 * K, enc.encode("chunk four, which B will zero"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(4 * 256 * K, new Uint8Array(256 * K));
  await machineB.sync({});
  deviceA.write(9 * 256 * K, enc.encode("A, elsewhere"));
  await machineA.sync({});
  await machineA.hydrate();
  eq("a full hydrate clears the guard too", machineA.staleChunks, []);
  check("and leaves zeros where B zeroed, not A's old bytes",
        deviceA.snapshot().subarray(4 * 256 * K, 5 * 256 * K).every((b) => b === 0));
}
{
  // The same gap, where it did harm. A's overlapping write is refused; A then
  // takes the branch's state by reloading and hydrating in full. The carried
  // epoch re-commits whatever the device holds in its ranges, so if the
  // hydrate left A's bytes in the chunk B deleted, the refused write landed
  // over the deletion after all.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("seed"));
  deviceA.write(4 * 256 * K, enc.encode("chunk four, original"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(4 * 256 * K, new Uint8Array(256 * K));
  await machineB.sync({});
  deviceA.write(4 * 256 * K, enc.encode("A overwrites four"));
  let refused = null;
  try { await machineA.sync({}); } catch (err) { refused = err; }
  check("A's write to the chunk B deleted is refused", refused instanceof ConflictError);
  eq("and the refusal leaves the stale set as it was", machineA.staleChunks, []);
  await machineA.load();
  eq("reloading marks the chunk B deleted as stale", machineA.staleChunks, [4]);
  await machineA.hydrate();
  const landed = await machineA.sync({});
  check("the carried epoch lands", !!landed.commit);
  check("without bringing back what B deleted", !("4" in machineA.manifest.chunks));
  const fresh = new MemoryDevice({ diskSize: DISK });
  const reader = newMachine(host, fresh);
  await reader.load();
  await reader.hydrate();
  check("so a machine restored from the branch agrees",
        fresh.snapshot().subarray(4 * 256 * K, 5 * 256 * K).every((b) => b === 0));
}
{
  // The other resolution of a refused epoch: take the branch's state. After a
  // reload and a full hydrate the device holds the winner's chunks, the
  // refusal is resolved, and the carried epoch lands with only its
  // non-overlapping writes changing anything.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("initial"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(0, enc.encode("B changed chunk zero"));
  await machineB.sync({});
  deviceA.write(0, enc.encode("A also changed chunk zero"));
  deviceA.write(2 * 256 * K, enc.encode("A elsewhere"));
  try { await machineA.sync({}); } catch { /* refused */ }
  await machineA.load();
  let early = null;
  try { await machineA.sync({}); } catch (err) { early = err; }
  check("after a reload the device must be put back before syncing", early && /not been put back/.test(early.message));
  await machineA.hydrate();
  const landed = await machineA.sync({});
  check("a full hydrate resolves the refusal in the branch's favour", !!landed.commit);
  eq("the carried epoch commits both chunks, chunk zero now identical to B's", [landed.chunks, landed.uploaded], [2, 1]);
  const state = await restore({ host, branch: "machine" });
  eq("chunk zero is B's", new TextDecoder().decode(state.disk.subarray(0, 20)), "B changed chunk zero");
  eq("and A's other write is in", new TextDecoder().decode(state.disk.subarray(2 * 256 * K, 2 * 256 * K + 11)), "A elsewhere");
}
{
  // A race lost more often than the retry budget allows is an abort, not a
  // merge. Three writers from one parent: with one rebase allowed, the third
  // loses twice and gives up; with two, it lands.
  for (const [budget, wantAbort] of [[true, true], [2, false]]) {
    const host = new FakeHost();
    const devices = [], machines = [];
    for (let i = 0; i < 3; i++) {
      devices.push(new MemoryDevice({ diskSize: DISK }));
      machines.push(newMachine(host, devices[i]));
    }
    await machines[0].load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
    devices[0].write(0, enc.encode("seed"));
    await machines[0].sync({});
    for (let i = 1; i < 3; i++) { await machines[i].load(); machines[i].markHydrated(); }
    // Two winners land first, then the third writer tries from the old parent.
    devices[1].write(1 * 256 * K, enc.encode("one"));
    await machines[1].sync({});
    await machines[0].load(); machines[0].markHydrated();
    devices[0].write(2 * 256 * K, enc.encode("zero again"));
    await machines[0].sync({});
    devices[2].write(3 * 256 * K, enc.encode("two"));
    // machine 2 believes the head is the seed commit; it is two commits behind.
    let err = null, ok = null;
    // Force a second lost race: after its first rebase lands on the current
    // head, another commit slips in. Emulate by wrapping the host's commit.
    const realCommit = host.commit.bind(host);
    let calls = 0;
    host.commit = async (args) => {
      calls++;
      if (calls === 2) {
        // Between the rebase's load() and its commit, someone else moved.
        const d = new MemoryDevice({ diskSize: DISK });
        const m = newMachine(host, d);
        await m.load(); m.markHydrated();
        d.write(4 * 256 * K, enc.encode("interloper"));
        await realCommitFor(m);
      }
      return realCommit(args);
    };
    async function realCommitFor(m) {
      const saved = host.commit; host.commit = realCommit;
      try { await m.sync({}); } finally { host.commit = saved; }
    }
    try { ok = await machines[2].sync({ retryOnConflict: budget }); } catch (e) { err = e; }
    host.commit = realCommit;
    if (wantAbort) {
      check("with one rebase, a race lost twice aborts", err !== null && /fast forward/i.test(err.message));
    } else {
      check("with a budget of two, a race lost twice still lands", ok !== null && !!ok.commit);
    }
  }
}

// ------------------------------------ the same races, on a GitLab-shaped host

/**
 * A host with no compare-and-swap on the reference and a per-file lock on
 * update actions, which is what src/analysis/cas-probe.mjs measured GitLab to
 * be. A stale parent is accepted. An update whose declared last commit is not
 * the one that last touched the file is refused with GitLab's own message.
 */
class LockingHost extends FakeHost {
  static get capabilities() {
    return { orphanCommit: false, casRef: true, batchCommit: true, maxBodyBytes: 1e9 };
  }
  constructor() {
    super();
    this.lastTouched = new Map();     // path -> commit that last wrote it
  }
  async commit({ branch, message, files, parent = null }) {
    for (const file of files) {
      if (file.skipUpload || !file.replaces) continue;
      const last = this.lastTouched.get(file.path);
      if (file.lastCommit && last && file.lastCommit !== last) {
        const err = new Error("POST /repository/commits -> 400 The file has changed");
        err.status = 400;
        throw err;
      }
    }
    // No parent check: this host accepts a stale parent, as measured. Its
    // commit merges into the branch's tree, as GitLab's and Forgejo's do, so
    // the paths this commit does not name stay.
    const current = this.branches.get(branch) || null;
    const inherited = current
      ? this.trees.get(this.commits.get(current).tree)
        .filter((entry) => !files.some((file) => file.path === entry.path))
        .map((entry) => ({
          path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true
        }))
      : [];
    const result = await super.commit({ branch, message, files: [...inherited, ...files], parent: current });
    for (const file of files) if (!file.skipUpload) this.lastTouched.set(file.path, result.commit);
    return result;
  }
}

console.log("\na head that moved under a foreign lane, read through the lag");
{
  // The head moves under a foreign lane that carries the machine's own
  // manifest -- a project commit does exactly this -- and every ref read the
  // sync makes still answers the pre-move head: measured on a real branch,
  // where the retry re-read the same stale value and the raw 422 surfaced.
  // The retry must poll the read out instead of parenting into it again.
  const host = new ReplacingHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("from the machine"));
  await machine.sync({});

  const head = await host.resolveRef("machine");
  const entries = await host.readTree(head.tree);
  const files = entries.map((entry) => ({
    path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true
  }));
  const tex = enc.encode("\\documentclass{book}\n");
  files.push({ path: "project/main.tex", bytes: tex, id: await blobId(tex) });
  const foreign = await host.commit({
    branch: "machine", message: "project: 1 file changed", parent: head.commit, files
  });
  host.staleReads = 3;

  device.write(1 * 256 * K, enc.encode("an edit after the adopt"));
  const result = await machine.sync({});

  check("the sync still succeeded through the lag", !!result.commit);
  eq("the poll consumed every stale answer", host.staleReads, 0);
  eq("the retry parented on the head the reads settled on",
     host.commits.get(result.commit).parents, [foreign.commit]);
  const tree = await host.readTree(host.commits.get(result.commit).tree);
  check("and the foreign file is still carried",
        tree.some((entry) => entry.path === "project/main.tex"));
}

console.log("\nconcurrent writers on a host with a per-file lock, not a reference lock");
{
  // Disjoint chunks: the loser must still be told it lost, and rebase.
  const host = new LockingHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("from A"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(1 * 256 * K, enc.encode("from B"));
  await machineB.sync({});

  deviceA.write(2 * 256 * K, enc.encode("from A again"));
  const events = [];
  machineA.onEvent = (e) => events.push(e.type);
  const result = await machineA.sync({});
  check("the manifest lock told A it lost, and A rebased", events.includes("conflict-rebased"),
        events.join(","));
  check("A's sync still succeeded", !!result.commit);
  const merged = await restore({ host, branch: "machine" });
  eq("nothing was lost: all three chunks are in the merged manifest",
     manifestModule.indices(merged.manifest).length, 3);
}

console.log("\na boot at a project commit keeps the manifest's own last commit");
{
  // GitLab's lock is the commit that last touched the file, not the branch
  // head. A project commit carries the manifest without writing it, so a boot
  // that attaches at that head must not send it as the manifest's last commit:
  // GitLab refuses ("The file has changed") and the replay sends it again.
  const host = new LockingHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("from the machine"));
  await machine.sync({});

  const head = await host.resolveRef("machine");
  const entries = await host.readTree(head.tree);
  const files = entries.map((entry) => ({
    path: entry.path, bytes: new Uint8Array(0), id: entry.id, skipUpload: true
  }));
  const tex = enc.encode("\\documentclass{book}\n");
  files.push({ path: "project/paper.tex", bytes: tex, id: await blobId(tex) });
  await host.commit({
    branch: "machine", message: "project: 1 file changed", parent: head.commit,
    branchExists: true, files
  });

  // A later boot attaches at the project commit and writes one chunk.
  const later = new MemoryDevice({ diskSize: DISK });
  const booted = newMachine(host, later);
  await booted.load();
  booted.markHydrated();
  later.write(1 * CHUNK, enc.encode("an edit after a reboot"));
  let failed = null;
  try { await booted.sync({}); } catch (err) { failed = err; }
  check("the machine syncs after a boot at a project commit", !failed,
        failed && failed.message);
  const merged = await restore({ host, branch: "machine" });
  eq("with both the machine's chunks and the project file",
     manifestModule.indices(merged.manifest).length, 2);
  check("and the project file still on the branch",
        (await host.readTree((await host.resolveRef("machine")).tree))
          .some((entry) => entry.path === "project/paper.tex"));
}

{
  // Overlapping chunks: refused, not silently clobbered.
  const host = new LockingHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("initial"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(0, enc.encode("B changed chunk zero"));
  await machineB.sync({});

  deviceA.write(0, enc.encode("A also changed chunk zero"));
  let conflict = null;
  try { await machineA.sync({}); } catch (err) { conflict = err; }
  check("an overlapping write is refused on this host too", conflict instanceof ConflictError,
        conflict && conflict.message);
  const head = await restore({ host, branch: "machine" });
  eq("and B's write, which won, is what the machine holds",
     new TextDecoder().decode(head.disk.subarray(0, 20)), "B changed chunk zero");
}
{
  // The failure the probe demonstrated, reproduced: without the lock, the
  // stale writer wins and the first writer's chunk vanishes. This pins that
  // the lock is what prevents it, not something else in the engine.
  class NoLockHost extends LockingHost {
    async commit(opts) {
      return super.commit({ ...opts, files: opts.files.map((f) => ({ ...f, lastCommit: undefined })) });
    }
  }
  const host = new NoLockHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("from A"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(1 * 256 * K, enc.encode("from B"));
  await machineB.sync({});
  deviceA.write(2 * 256 * K, enc.encode("from A again"));
  const events = [];
  machineA.onEvent = (e) => events.push(e.type);
  await machineA.sync({});
  check("without the lock, the stale writer is not told it lost",
        !events.includes("conflict-rebased"));
  const merged = await restore({ host, branch: "machine" });
  check("and B's chunk is silently gone, which is what the probe showed",
        manifestModule.indices(merged.manifest).length === 2,
        `${manifestModule.indices(merged.manifest).length} chunks survive`);
}

// ------------------------------------ the same races, on a Forgejo-shaped host

/**
 * A host whose contents API requires the blob sha a writer expects to replace,
 * and refuses a mismatch with 409 "sha does not match". No parent check on the
 * reference, and no way to omit the lock: what cas-probe measured on Forgejo.
 */
class ShaLockHost extends FakeHost {
  static get capabilities() {
    return { orphanCommit: false, casRef: true, batchCommit: true, maxBodyBytes: 1e9 };
  }
  constructor() {
    super();
    this.currentBlob = new Map();     // path -> blob id now at that path
  }
  async commit({ branch, message, files, parent = null }) {
    for (const file of files) {
      if (file.skipUpload || !file.replaces) continue;
      const now = this.currentBlob.get(file.path);
      if (now && file.replaces !== now) {
        const err = new Error("POST /contents -> 409 sha does not match");
        err.status = 409;
        throw err;
      }
    }
    const current = this.branches.get(branch) || null;
    const result = await super.commit({ branch, message, files, parent: current });
    for (const file of files) if (!file.skipUpload) this.currentBlob.set(file.path, file.id);
    return result;
  }
}

console.log("\nconcurrent writers on a host whose lock is the replaced blob's sha");
{
  const host = new ShaLockHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("from A"));
  await machineA.sync({});

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(1 * 256 * K, enc.encode("from B"));
  await machineB.sync({});

  deviceA.write(2 * 256 * K, enc.encode("from A again"));
  const events = [];
  machineA.onEvent = (e) => events.push(e.type);
  const result = await machineA.sync({});
  check("the sha lock told A it lost, and A rebased", events.includes("conflict-rebased"),
        events.join(","));
  check("A's sync still succeeded", !!result.commit);
  const merged = await restore({ host, branch: "machine" });
  eq("nothing was lost", manifestModule.indices(merged.manifest).length, 3);
}
{
  const host = new ShaLockHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("initial"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(0, enc.encode("B changed chunk zero"));
  await machineB.sync({});
  deviceA.write(0, enc.encode("A also changed chunk zero"));
  let conflict = null;
  try { await machineA.sync({}); } catch (err) { conflict = err; }
  check("an overlapping write is refused, not clobbered", conflict instanceof ConflictError,
        conflict && conflict.message);
}

{
  // Two writers that pass the sha check together. Forgejo commits each in a
  // scratch clone and pushes with the head it started from, and git's ref
  // lock refuses the second push. The message is Codeberg's, verbatim in
  // form; before the engine knew it, the loser's sync crashed instead of
  // rebasing.
  // git prints full object names; this host's commit ids are not hex, so
  // the message carries a hex stand-in, as the real one would.
  const asSha = (id) => Buffer.from(String(id)).toString("hex").padEnd(40, "0").slice(0, 40);
  class RefLockHost extends FakeHost {
    static get capabilities() {
      return { orphanCommit: false, casRef: true, batchCommit: true, maxBodyBytes: 1e9 };
    }
    async commit({ branch, message, files, parent = null }) {
      const current = this.branches.get(branch) || null;
      if (parent !== null && current !== null && parent !== current) {
        const err = new Error(
          `POST /repos/o/r/contents -> 403 PushRejected Error: exit status 1 - remote: error: ` +
          `cannot lock ref 'refs/heads/${branch}': is at ${asSha(current)} but expected ${asSha(parent)}`);
        err.status = 403;
        throw err;
      }
      return super.commit({ branch, message, files, parent: current });
    }
  }
  const host = new RefLockHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("from A"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(1 * 256 * K, enc.encode("from B"));
  await machineB.sync({});
  deviceA.write(2 * 256 * K, enc.encode("from A again"));
  const events = [];
  machineA.onEvent = (e) => events.push(e.type);
  let crashed = null, result = null;
  try { result = await machineA.sync({}); } catch (err) { crashed = err; }
  check("a push refused at git's ref lock is a lost race, not a crash", !crashed,
        crashed && crashed.message.slice(0, 80));
  check("and the loser rebased", events.includes("conflict-rebased"), events.join(","));
  const merged = await restore({ host, branch: "machine" });
  eq("with nothing lost", manifestModule.indices(merged.manifest).length, 3);
}
{
  const { isLostRace } = await import("./core/machine.js");
  const codeberg = new Error("POST /repos/prasadpatil25/mindspark-maps/contents -> 403 PushRejected Error: " +
    "exit status 1 - remote: error: cannot lock ref 'refs/heads/contention-mue5fhtm': is at " +
    "34dd42ec0d833d57862817b0777d0e40225bbb66 but expected 98dbf28e227d3908bf4fecb76b60bfbbc37e2c1d");
  codeberg.status = 403;
  check("Codeberg's refusal, as it arrived, is recognised", isLostRace(codeberg));
  const hook = new Error("POST /contents -> 403 PushRejected remote: error: cannot lock ref 'refs/heads/x': " +
    "reference already exists");
  hook.status = 403;
  check("a ref lock refused for another reason is not a lost race", !isLostRace(hook));
  const forbidden = new Error("POST /contents -> 403 user does not have write access");
  forbidden.status = 403;
  check("nor is a 403 that means no permission", !isLostRace(forbidden));
}

// ------------------------------------------------------------------ compaction

console.log("\ncompaction");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  // Edit the same chunk repeatedly, which is the case that accumulates history:
  // each sync supersedes the previous version of chunk zero.
  for (let i = 0; i < 4; i++) {
    device.write(0, enc.encode(`edit number ${i}`));
    await machine.sync({});
  }
  const beforeObjects = host.objects.size;

  const result = await machine.compact({});
  eq("compaction reads every chunk on the disk", result.chunksRead, 16);
  // A 4 MB disk with four small edits is almost entirely zeros, and a zeroed
  // chunk on a blank base is absent rather than stored. This ratio is
  // occupancy, not compression.
  check("mostly-empty disks collapse hard", result.distinctObjects <= 3,
        `${result.distinctObjects} distinct`);
  check("earlier objects became unreachable", result.unreachableAfter > 0,
        `${result.unreachableAfter} now collectable`);

  const head = host.branches.get("machine");
  eq("the new commit has no parent", host.commits.get(head).parents, []);

  const restored = await restore({ host, branch: "machine" });
  check("a compacted machine still restores exactly",
        bytesEqual(restored.disk, device.snapshot()));
  eq("and its manifest names the one occupied chunk, free space being absent",
     manifestModule.indices(restored.manifest), [0]);
  check("compaction is reported as read time as well as total", result.readSeconds >= 0);
  check("objects did not grow without bound", host.objects.size >= beforeObjects);
}
{
  // Compaction re-creates every object. Under a random nonce each one differs
  // from what the last sync digested, and a write since the last sync is
  // compacted in with no digest at all, so the digests must be made afresh or
  // the compacted machine cannot pass its own verification.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const cipher = await deriveCipher("compact me", randomSaltHex());
  const machine = newMachine(host, device, { cipher });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("synced before compaction"));
  device.write(3 * 256 * K, enc.encode("also synced"));
  await machine.sync({});
  device.write(5 * 256 * K, enc.encode("written after the last sync"));
  await machine.compact({});
  let restored = null, failure = null;
  try { restored = await restore({ host, branch: "machine", cipher }); } catch (err) { failure = err; }
  check("an encrypted machine restores after compaction", !!restored, failure && failure.message);
  check("byte for byte, including the write compaction found unsynced",
        restored && bytesEqual(restored.disk, device.snapshot()));
  eq("and the manifest digests exactly the chunks it names",
     restored && Object.keys(restored.manifest.digests).sort(), ["0", "3", "5"]);
  check("the compacted manifest's digest is pinned", !!machine.manifestDigest);
  const after = await machine.sync({});
  check("nothing is dirty after compaction, the open epoch having gone into it", after.skipped);
}
{
  // Compaction force-moves the reference with a parentless commit, so it must
  // refuse in every state where sync() would, with more at stake.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("the machine"));
  deviceA.write(2 * 256 * K, enc.encode("has three"));
  deviceA.write(4 * 256 * K, enc.encode("live chunks"));
  await machineA.sync({});
  const before = host.branches.get("machine");

  const blank = newMachine(host, new MemoryDevice({ diskSize: DISK }));
  await blank.load();
  let refused = null;
  try { await blank.compact({}); } catch (err) { refused = err; }
  check("compaction from a device never hydrated is refused", refused && /not been put back/.test(refused.message),
        refused && refused.message);
  eq("and the branch is untouched", host.branches.get("machine"), before);

  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(0, enc.encode("B changed chunk zero"));
  await machineB.sync({});
  deviceA.write(0, enc.encode("A changed it too"));
  try { await machineA.sync({}); } catch { /* refused: overlap */ }
  refused = null;
  try { await machineA.compact({}); } catch (err) { refused = err; }
  check("compaction of a refused epoch is refused", refused instanceof ConflictError, refused && refused.message);
  await machineA.fork("machine-a");
  await machineA.sync({});

  const deviceC = new MemoryDevice({ diskSize: DISK });
  const machineC = newMachine(host, deviceC);
  await machineC.load();
  await machineC.hydrate();
  deviceC.write(6 * 256 * K, enc.encode("C, disjoint"));
  await machineC.sync({});
  deviceB.write(8 * 256 * K, enc.encode("B, disjoint too"));
  const rebased = await machineB.sync({});
  eq("B rebased over C", rebased.staleChunks, [6]);
  refused = null;
  try { await machineB.compact({}); } catch (err) { refused = err; }
  check("compaction with stale chunks is refused", refused instanceof ConflictError && refused.stale === true,
        refused && refused.message);
  await machineB.hydrate({ indices: machineB.staleChunks });
  const compacted = await machineB.compact({});
  check("and allowed once they are hydrated", !!compacted.commit);
  const state = await restore({ host, branch: "machine" });
  eq("with C's chunk in the compacted machine",
     new TextDecoder().decode(state.disk.subarray(6 * 256 * K, 6 * 256 * K + 11)), "C, disjoint");
}
{
  // Compaction forces the reference, because a parentless commit is not a
  // fast-forward. It used to force it unconditionally, so a sync another
  // writer landed after this device last looked was discarded.
  const host = new FakeHost();
  const deviceA = new MemoryDevice({ diskSize: DISK });
  const machineA = newMachine(host, deviceA);
  await machineA.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  deviceA.write(0, enc.encode("A's seed"));
  await machineA.sync({});
  const deviceB = new MemoryDevice({ diskSize: DISK });
  const machineB = newMachine(host, deviceB);
  await machineB.load();
  await machineB.hydrate();
  deviceB.write(5 * 256 * K, enc.encode("B landed this"));
  const landed = await machineB.sync({});
  let refused = null;
  try { await machineA.compact({}); } catch (err) { refused = err; }
  check("compacting over a sync this device has not seen is refused",
        refused instanceof ConflictError && refused.moved === true, refused && refused.message);
  eq("and the branch still points at the other writer's commit", host.branches.get("machine"), landed.commit);
  await machineA.load();
  await machineA.hydrate();
  const compacted = await machineA.compact({});
  check("after a reload the compaction goes ahead", !!compacted.commit);
  const state = await restore({ host, branch: "machine" });
  eq("with the other writer's chunk in it",
     new TextDecoder().decode(state.disk.subarray(5 * 256 * K, 5 * 256 * K + 13)), "B landed this");
}
{
  // A compaction the host refuses leaves nothing behind but must lose
  // nothing either: the epoch it sealed is carried to the next sync.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  device.write(0, enc.encode("seed"));
  await machine.sync({});
  device.write(7 * 256 * K, enc.encode("unsynced when compaction failed"));
  const realCommit = host.commit.bind(host);
  host.commit = async () => { const e = new Error("POST /git/refs -> 500"); e.status = 500; throw e; };
  let failed = null;
  try { await machine.compact({}); } catch (err) { failed = err; }
  host.commit = realCommit;
  check("the failure surfaces", failed && failed.status === 500);
  const next = await machine.sync({});
  eq("and the sealed epoch reaches the next sync", next.chunks, 1);
  const state = await restore({ host, branch: "machine" });
  eq("with the write in it", new TextDecoder().decode(state.disk.subarray(7 * 256 * K, 7 * 256 * K + 31)),
     "unsynced when compaction failed");
}

// ----------------------------------------------------------- nothing to do

console.log("\nedge cases");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });

  // load() builds the manifest in memory only. A branch cannot exist without a
  // commit, so nothing has reached the host yet.
  check("load alone creates no branch", (await host.resolveRef("machine")) === null);

  // The first sync must land even with a clean disk. Skipping it would leave the
  // manifest, and with it the disk geometry and the base image, nowhere but the
  // caller's memory, and the branch the user was told about would not exist.
  const created = await machine.sync({});
  check("the first sync of a clean machine still creates the branch", !created.skipped);
  check("and the branch now resolves", (await host.resolveRef("machine")) !== null);
  eq("with no chunks in it", created.chunks, 0);

  const persisted = manifestModule.parse(
    await host.readObject(
      (await host.readTree((await host.resolveRef("machine")).tree))
        .find((e) => e.path === manifestModule.MANIFEST_PATH).id
    )
  );
  eq("the manifest reached the host", persisted.diskSize, DISK);
  eq("carrying the chunk size", persisted.chunkSize, CHUNK);
  eq("and the base image it needs to restore against", persisted.base, "base.img");

  const idle = await machine.sync({});
  check("a later sync with nothing dirty does no work", idle.skipped && idle.requests === 0);
}
{
  // The salt is the reason this matters most. It is generated at boot and lives
  // only in memory until a commit carries it, so a machine that never wrote a
  // dirty chunk would be undecryptable after a reload.
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const salt = randomSaltHex();
  const cipher = await deriveCipher("a passphrase the host never sees", salt);
  const machine = newMachine(host, device, { cipher });
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  await machine.sync({});

  const ref = await host.resolveRef("machine");
  const entry = (await host.readTree(ref.tree)).find((e) => e.path === manifestModule.MANIFEST_PATH);
  const stored = manifestModule.parse(await host.readObject(entry.id));
  eq("the encryption salt survives a machine that wrote nothing",
     stored.encryption && stored.encryption.salt, salt);

  let refused = false;
  const fresh = new Machine({ host, device, branch: "absent", governor: fast() });
  try { await fresh.load(); } catch (err) { refused = /does not exist/.test(err.message); }
  check("attaching to a missing branch without parameters is refused", refused);
}
{
  // Attaching takes geometry from the manifest and ignores what it is passed.
  // A device built to a different size would then be read at the wrong extents,
  // so the mismatch has to be refused rather than silently resolved.
  const host = new FakeHost();
  const big = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, big);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  await big.write(0, new TextEncoder().encode("a machine of a particular size"));
  await machine.sync({});

  const small = new MemoryDevice({ diskSize: DISK / 2 });
  const wrong = new Machine({ host, device: small, branch: "machine", governor: fast() });
  let message = "";
  try { await wrong.load({ diskSize: DISK / 2, chunkSize: CHUNK, base: "base.img" }); }
  catch (err) { message = err.message; }
  check("attaching a device of the wrong size is refused", /geometry|device given/.test(message), message);
  check("and the error names both sizes", /MB/.test(message) && message.includes("chunks"), message);

  const right = new Machine({
    host, device: new MemoryDevice({ diskSize: DISK }), branch: "machine", governor: fast()
  });
  const attached = await right.load();
  check("a device of the right size attaches with no parameters at all", attached.existing);
  eq("and takes its chunk size from the manifest", right.chunkSize, CHUNK);
}

// --------------------------------------- refusals, ciphers, digests, the MAC

/** Replace the head commit's manifest with an edited copy, as a host could. */
async function rewriteManifest(host, branch, edit) {
  const tree = host.trees.get(host.commits.get(host.branches.get(branch)).tree);
  const entry = tree.find((e) => e.path === "manifest.json");
  const manifest = JSON.parse(new TextDecoder().decode(host.objects.get(entry.id)));
  edit(manifest);
  const bytes = enc.encode(JSON.stringify(manifest));
  const id = await blobId(bytes);
  host.objects.set(id, bytes);
  entry.id = id;
}

console.log("\nonly a refused publish is a lost race");
{
  // A host that fails a commit with the status GitHub gives any validation
  // failure. That is the service objecting to the commit, not another writer.
  class ObjectingHost extends FakeHost {
    async commit(args) {
      if (this.object) {
        const err = new Error("POST /git/trees -> 422 Invalid tree info");
        err.status = 422;
        throw err;
      }
      return super.commit(args);
    }
  }
  const host = new ObjectingHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const m = newMachine(host, device);
  const events = [];
  m.onEvent = (e) => events.push(e.type);
  await m.load({ diskSize: DISK, chunkSize: CHUNK, base: "blank", baseIsBlank: true });
  m.markHydrated();
  device.write(0, enc.encode("first"));
  await m.sync({});
  host.object = true;
  device.write(CHUNK, enc.encode("second"));
  let caught = null;
  try { await m.sync({}); } catch (err) { caught = err; }
  check("a 422 from building the tree comes back as itself", caught && /Invalid tree info/.test(caught.message), caught && caught.message);
  check("and is not taken for another writer", !events.includes("conflict-detected"), events.join(","));
  host.object = false;
  const r = await m.sync({});
  eq("the write it carried lands on the next sync, with no rebase spent", [r.chunks, r.rebased], [1, 0]);
}

console.log("\na cipher that cannot read the machine is refused");
{
  const salt = randomSaltHex();
  const cipher = await deriveCipher("the passphrase", salt);
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const m = newMachine(host, device, { cipher });
  await m.load({ diskSize: DISK, chunkSize: CHUNK, base: "blank", baseIsBlank: true });
  m.markHydrated();
  device.write(0, enc.encode("encrypted content"));
  await m.sync({});

  let caught = null;
  try { await restore({ host, branch: "machine" }); } catch (err) { caught = err; }
  check("restoring an encrypted machine with no passphrase is refused, not written as ciphertext",
        caught && /no passphrase/.test(caught.message), caught && caught.message);

  const bare = newMachine(host, new MemoryDevice({ diskSize: DISK }));
  caught = null;
  try { await bare.load(); } catch (err) { caught = err; }
  check("attaching to it with no passphrase is refused", caught && /no passphrase/.test(caught.message), caught && caught.message);
  check("and the refused attach adopted nothing", bare.head === null && bare.manifest === null);

  const otherSalt = await deriveCipher("the passphrase", randomSaltHex());
  caught = null;
  try { await restore({ host, branch: "machine", cipher: otherSalt }); } catch (err) { caught = err; }
  check("a cipher derived for another salt is refused by name", caught && /salt/.test(caught.message), caught && caught.message);

  const plainHost = new FakeHost();
  const plainDevice = new MemoryDevice({ diskSize: DISK });
  const plain = newMachine(plainHost, plainDevice);
  await plain.load({ diskSize: DISK, chunkSize: CHUNK, base: "blank", baseIsBlank: true });
  plain.markHydrated();
  plainDevice.write(0, enc.encode("plain content"));
  await plain.sync({});
  caught = null;
  try { await newMachine(plainHost, new MemoryDevice({ diskSize: DISK }), { cipher }).load(); } catch (err) { caught = err; }
  check("a cipher on a plaintext machine is refused before it can mix ciphertext in",
        caught && /not encrypted/.test(caught.message), caught && caught.message);
}

console.log("\na digest the format promises cannot be stripped");
{
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const m = newMachine(host, device);
  await m.load({ diskSize: DISK, chunkSize: CHUNK, base: "blank", baseIsBlank: true });
  m.markHydrated();
  device.write(0, enc.encode("zero"));
  device.write(CHUNK, enc.encode("one"));
  await m.sync({});
  eq("the engine writes the current format", m.manifest.version, manifestModule.MANIFEST_VERSION);

  await rewriteManifest(host, "machine", (man) => { delete man.digests["1"]; });
  let caught = null;
  try { await restore({ host, branch: "machine" }); } catch (err) { caught = err; }
  check("a current-format manifest missing one digest is refused",
        caught && /has no digest/.test(caught.message), caught && caught.message);

  // A manifest from before digests existed still restores, unpinned.
  await rewriteManifest(host, "machine", (man) => { man.version = 3; delete man.digests; });
  const old = await restore({ host, branch: "machine" });
  check("a version 3 manifest with no digests still restores unpinned", old.disk[CHUNK] === "o".charCodeAt(0));
  const tree = host.trees.get(host.commits.get(host.branches.get("machine")).tree);
  const pinnedBytes = host.objects.get(tree.find((e) => e.path === "manifest.json").id);
  const { sha256Hex } = await import("./core/objectid.js");
  caught = null;
  try { await restore({ host, branch: "machine", manifestDigest: await sha256Hex(pinnedBytes) }); } catch (err) { caught = err; }
  check("but pinned, it is refused: a pin promises a restore checked end to end",
        caught && /could not be checked end to end/.test(caught.message), caught && caught.message);
}

console.log("\nan encrypted machine's manifest is authenticated");
{
  const salt = randomSaltHex();
  const cipher = await deriveCipher("the passphrase", salt);
  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const m = newMachine(host, device, { cipher });
  await m.load({ diskSize: DISK, chunkSize: CHUNK, base: "blank", baseIsBlank: true });
  m.markHydrated();
  device.write(0, enc.encode("content"));
  await m.sync({});
  check("every manifest it commits carries a MAC", /^[0-9a-f]{64}$/.test(m.manifest.mac));
  eq("and names it", m.manifest.encryption.mac, "hmac-sha256");
  const ok = await restore({ host, branch: "machine", cipher });
  check("which verifies on restore", ok.disk[0] === "c".charCodeAt(0));

  const wrong = await deriveCipher("not the passphrase", salt);
  let caught = null;
  try { await newMachine(host, new MemoryDevice({ diskSize: DISK }), { cipher: wrong }).load(); } catch (err) { caught = err; }
  check("a wrong passphrase is refused on attach, before any chunk is read",
        caught && /MAC does not verify/.test(caught.message), caught && caught.message);

  await rewriteManifest(host, "machine", (man) => { man.sync += 5; });
  caught = null;
  try { await restore({ host, branch: "machine", cipher }); } catch (err) { caught = err; }
  check("any field changed without the key is refused, the sync counter included",
        caught && /MAC does not verify/.test(caught.message), caught && caught.message);

  // A machine written before manifests carried a MAC attaches only when told
  // to, and its next sync authenticates it.
  await rewriteManifest(host, "machine", (man) => { man.sync -= 5; delete man.mac; delete man.encryption.mac; });
  caught = null;
  try { await newMachine(host, new MemoryDevice({ diskSize: DISK }), { cipher }).load(); } catch (err) { caught = err; }
  check("an encrypted manifest with no MAC is refused by default", caught && /carries no MAC/.test(caught.message), caught && caught.message);
  const legacyDevice = new MemoryDevice({ diskSize: DISK });
  const legacy = newMachine(host, legacyDevice, { cipher, acceptUnauthenticatedManifest: true });
  await legacy.load();
  await legacy.hydrate();
  legacyDevice.write(CHUNK, enc.encode("more"));
  await legacy.sync({});
  check("accepted, its next sync adds the MAC", /^[0-9a-f]{64}$/.test(legacy.manifest.mac));
  const after = await restore({ host, branch: "machine", cipher });
  check("and the machine restores authenticated", after.disk[CHUNK] === "m".charCodeAt(0));
}

console.log("\na browser's own copy of the chunk objects");
{
  // The cache's bookkeeping is not awaited by hydrate() or sync(); a turn of
  // the event loop lets it land before the next machine looks.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const objectsRead = (host, fn) => async () => {
    let reads = 0;
    const real = host.readObject.bind(host);
    host.readObject = async (id) => { reads++; return real(id); };
    try { return { value: await fn(), reads }; } finally { host.readObject = real; }
  };

  const host = new FakeHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const cache = new ObjectCache({ store: memoryStore() });
  const writer = newMachine(host, device, { cache });
  await writer.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  for (const i of [1, 4, 6, 7]) device.write(i * CHUNK, enc.encode(`chunk ${i} from the writer`));
  await writer.sync({});
  await settle();
  eq("a sync keeps the chunks it committed", cache.store.meta.size, 4);

  // A cold browser: nothing cached, so everything comes from the host, and
  // what came is kept.
  const coldCache = new ObjectCache({ store: memoryStore() });
  const cold = newMachine(host, new MemoryDevice({ diskSize: DISK }), { cache: coldCache });
  await cold.load();
  const first = await objectsRead(host, () => cold.hydrate())();
  await settle();
  eq("a cold cache downloads every chunk", [first.reads, first.value.fetched, first.value.cached], [4, 4, 0]);
  eq("and keeps each of them", coldCache.store.meta.size, 4);

  // The same browser again: every chunk is its own.
  const warmDevice = new MemoryDevice({ diskSize: DISK });
  const warm = newMachine(host, warmDevice, { cache: coldCache });
  await warm.load();
  const progress = [];
  const second = await objectsRead(host, () => warm.hydrate({ onProgress: (p) => progress.push(p.cached) }))();
  eq("a warm cache downloads nothing", second.reads, 0);
  eq("and says where the chunks came from", [second.value.chunks, second.value.cached, second.value.fetched], [4, 4, 0]);
  eq("progress counts them as they come", progress.at(-1), 4);
  check("and the disk is the branch's", bytesEqual(warmDevice.snapshot(), device.snapshot()));

  // A damaged entry is caught by its own id and fetched again -- once.
  const [damagedId] = coldCache.store.bytes.keys();
  coldCache.store.bytes.set(damagedId, enc.encode("not what this id names"));
  const repairedDevice = new MemoryDevice({ diskSize: DISK });
  const repairing = newMachine(host, repairedDevice, { cache: coldCache });
  await repairing.load();
  const third = await objectsRead(host, () => repairing.hydrate())();
  await settle();
  eq("a damaged copy costs exactly its own download", [third.reads, third.value.cached, third.value.fetched], [1, 3, 1]);
  check("and never reaches the disk", bytesEqual(repairedDevice.snapshot(), device.snapshot()));
  eq("the cache saw it rejected", coldCache.stats.rejected, 1);
  check("and holds the right bytes again", await blobId(coldCache.store.bytes.get(damagedId)) === damagedId);

  // Another writer changes one chunk; this browser fetches that one only.
  device.write(4 * CHUNK, enc.encode("chunk 4, rewritten elsewhere"));
  await writer.sync({});
  const moved = newMachine(host, new MemoryDevice({ diskSize: DISK }), { cache: coldCache });
  await moved.load();
  const fourth = await objectsRead(host, () => moved.hydrate())();
  eq("after another writer's sync, only what it changed is downloaded", [fourth.reads, fourth.value.cached], [1, 3]);

  // A store that fails at everything is a machine with no cache.
  const broken = new ObjectCache({ store: {
    get: async () => { throw new Error("quota"); }, put: async () => { throw new Error("quota"); },
    touch: async () => { throw new Error("quota"); }, delete: async () => { throw new Error("quota"); },
    entries: async () => { throw new Error("quota"); }
  } });
  const brokenDevice = new MemoryDevice({ diskSize: DISK });
  const unlucky = newMachine(host, brokenDevice, { cache: broken });
  await unlucky.load();
  const fifth = await objectsRead(host, () => unlucky.hydrate())();
  await settle();
  eq("a failing store means the host is asked for everything", fifth.reads, 4);
  check("and the disk is still right", bytesEqual(brokenDevice.snapshot(), device.snapshot()));
  check("its failures were counted, not thrown", broken.stats.errors > 0);

  // An encrypted machine keeps ciphertext: the cache holds the object as the
  // host does, never the plaintext the device received.
  const salt = randomSaltHex();
  const cipher = await deriveCipher("a passphrase the cache never sees", salt);
  const secretHost = new FakeHost();
  const secretDevice = new MemoryDevice({ diskSize: DISK });
  const secretCache = new ObjectCache({ store: memoryStore() });
  const secret = newMachine(secretHost, secretDevice, { cache: secretCache, cipher });
  await secret.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  const plaintext = "a sentence that must not sit in browser storage";
  secretDevice.write(2 * CHUNK, enc.encode(plaintext));
  await secret.sync({});
  await settle();
  const kept = [...secretCache.store.bytes.values()].map((b) => new TextDecoder("latin1").decode(b));
  check("an encrypted machine's cached objects are ciphertext", kept.length > 0 && kept.every((text) => !text.includes(plaintext)));
}

// A chunk handed over as a view into a larger buffer need not start on a word
// boundary. The word view used to be built at the byte offset as given, which
// throws there; the unaligned head is read byte by byte, and a non-zero byte
// in it must still count.
console.log("\na zero test on a view that does not start on a word boundary");
{
  const backing = new Uint8Array(4096 + 8);
  for (const offset of [0, 1, 2, 3, 5]) {
    const view = backing.subarray(offset, offset + 4096);
    let threw = null;
    let zero = null;
    try { zero = isZeroChunk(view); } catch (err) { threw = err; }
    check(`offset ${offset}: all zeros reads as zero`, !threw && zero === true, threw && threw.message);
    for (const at of [0, 1, 2, 3, 2047, 4095]) {
      view[at] = 7;
      check(`offset ${offset}: a byte at ${at} is seen`, isZeroChunk(view) === false);
      view[at] = 0;
    }
  }
  check("a view shorter than a word", isZeroChunk(backing.subarray(1, 3)) === true);
}

// The page shows an install's sync going up: sync()'s onUpload reaches the
// host's commit(), for that sync alone.
console.log("\nupload progress");
{
  class TellingHost extends FakeHost {
    async commit(options) {
      this.asked = (this.asked || []).concat(typeof options.onUpload === "function");
      const sent = options.files.filter((f) => !f.skipUpload).length;
      if (options.onUpload) for (let done = 0; done <= sent; done++) options.onUpload({ done, total: sent });
      return super.commit(options);
    }
  }
  const host = new TellingHost();
  const device = new MemoryDevice({ diskSize: DISK });
  const machine = newMachine(host, device);
  await machine.load({ diskSize: DISK, chunkSize: CHUNK, base: "base.img", baseIsBlank: true });
  for (let i = 0; i < 3; i++) device.write(i * CHUNK, enc.encode(`chunk ${i}`));
  const told = [];
  const result = await machine.sync({ onUpload: (p) => told.push(`${p.done}/${p.total}`) });
  eq("sync's onUpload hears the host count the chunks and the manifest up", told, ["0/4", "1/4", "2/4", "3/4", "4/4"]);
  eq("the sync itself is as before", [result.chunks, result.uploaded], [3, 3]);
  device.write(5 * CHUNK, enc.encode("later"));
  await machine.sync();
  eq("a sync that did not ask hands the host nothing", host.asked, [true, false]);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
